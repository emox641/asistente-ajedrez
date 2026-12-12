import type { Corners, Point } from '../types';
import type { Frame } from './frame';
import { MatScope, getCv, matFromFrame, type CV } from './cv';
import { homographyFromCorners } from './homography';

/** Sin `prev`, el cuadrilátero debe cubrir más de este fragmento de la imagen. */
export const MIN_AREA_FRACTION = 0.15;
/** Con `prev`, cada esquina debe quedar a menos de esta fracción de la diagonal de la imagen. */
export const TRACK_MAX_SHIFT = 0.08;
/** Puntuación mínima de "parece un tablero de ajedrez" (alternancia claro/oscuro). */
export const MIN_CHECKER_SCORE = 0.5;

/** Cuadrilátero candidato con su puntuación de tablero (para depurar y ajustar). */
export interface BoardCandidate {
  corners: Corners;
  area: number;
  score: number;
}

/**
 * Busca las 4 esquinas de la zona de juego (8×8) del tablero.
 *
 * Gris → desenfoque 5×5 → Canny → dilatación 3×3 → contornos. Cada contorno grande se
 * reduce a un cuadrilátero convexo (envolvente convexa + approxPolyDP) y cada lado se
 * reajusta con una recta por mínimos cuadrados sobre los puntos del contorno pegados a él
 * (así lo que sobresale, como piezas que invaden el borde, no desplaza las esquinas).
 * Se descartan los cuadriláteros cuyo interior no alterna claro/oscuro como un tablero
 * (un libro, una hoja, el marco exterior desalineado…).
 *
 * - Sin `prev`: el cuadrilátero convexo más grande con área > 15 % de la imagen entre los
 *   que mejor parecen tablero.
 * - Con `prev`: solo se aceptan cuadriláteros con las 4 esquinas cerca de las previas (el
 *   más cercano); si no hay ninguno devuelve null en vez de saltar a otro sitio, para que
 *   unas esquinas corregidas a mano no se pierdan.
 */
export function detectBoard(frame: Frame, prev: Corners | null): Corners | null {
  const valid = boardCandidates(frame, prev).filter((c) => c.score >= MIN_CHECKER_SCORE);
  if (valid.length === 0) return null;
  if (prev) {
    valid.sort((a, b) => sumCornerShift(a.corners, prev) - sumCornerShift(b.corners, prev));
    return valid[0].corners;
  }
  const best = Math.max(...valid.map((c) => c.score));
  const top = valid.filter((c) => c.score >= best - 0.1);
  top.sort((a, b) => b.area - a.area);
  return top[0].corners;
}

/** Todos los cuadriláteros candidatos (ya filtrados por área y, con `prev`, por cercanía). */
export function boardCandidates(frame: Frame, prev: Corners | null): BoardCandidate[] {
  const cv = getCv();
  const imgArea = frame.width * frame.height;
  const diag = Math.hypot(frame.width, frame.height);
  const minArea = prev ? 0.5 * polygonArea(prev) : MIN_AREA_FRACTION * imgArea;

  const candidates: BoardCandidate[] = [];
  const scope = new MatScope();
  try {
    const rgba = matFromFrame(cv, frame, scope);
    const gray = scope.add(new cv.Mat());
    const blurred = scope.add(new cv.Mat());
    const edges = scope.add(new cv.Mat());
    const kernel = scope.add(cv.Mat.ones(3, 3, cv.CV_8U));
    const contours = scope.add(new cv.MatVector());
    const hierarchy = scope.add(new cv.Mat());
    cv.cvtColor(rgba, gray, cv.COLOR_RGBA2GRAY);
    cv.GaussianBlur(gray, blurred, new cv.Size(5, 5), 0);
    cv.Canny(blurred, edges, 50, 150);
    cv.dilate(edges, edges, kernel);
    cv.findContours(edges, contours, hierarchy, cv.RETR_LIST, cv.CHAIN_APPROX_NONE);

    for (let i = 0; i < contours.size(); i++) {
      const each = new MatScope();
      try {
        const cnt = each.add(contours.get(i));
        const box = cv.boundingRect(cnt);
        if (box.width * box.height < minArea) continue;
        const quad = quadFromContour(cv, cnt);
        if (!quad) continue;
        const area = polygonArea(quad);
        if (area < minArea) continue;
        const pts = contourPoints(cnt);
        const refined = refineCorners(refineCorners(quad, pts), pts);
        if (!isConvex(refined) || polygonArea(refined) < minArea) continue;
        if (prev && maxCornerShift(refined, prev) > TRACK_MAX_SHIFT * diag) continue;
        candidates.push({ corners: refined, area: polygonArea(refined), score: 0 });
      } finally {
        each.release();
      }
    }
    for (const c of candidates) c.score = checkerScore(cv, gray, c.corners);
  } finally {
    scope.release();
  }
  return candidates;
}

/** Envolvente convexa del contorno reducida a 4 vértices (o null si no se deja). */
function quadFromContour(cv: CV, cnt: any): Corners | null {
  const scope = new MatScope();
  try {
    const hull = scope.add(new cv.Mat());
    const approx = scope.add(new cv.Mat());
    cv.convexHull(cnt, hull, false, true);
    const peri = cv.arcLength(hull, true);
    for (let eps = 0.02; eps <= 0.1; eps += 0.01) {
      cv.approxPolyDP(hull, approx, eps * peri, true);
      if (approx.rows < 4) return null;
      if (approx.rows === 4) {
        const d = approx.data32S;
        const pts: Point[] = [0, 1, 2, 3].map((k) => ({ x: d[2 * k], y: d[2 * k + 1] }));
        return isConvex(pts as Corners) ? orderCorners(pts) : null;
      }
    }
    return null;
  } finally {
    scope.release();
  }
}

function contourPoints(cnt: any): Point[] {
  const d: Int32Array = cnt.data32S;
  const pts: Point[] = [];
  for (let i = 0; i < d.length; i += 2) pts.push({ x: d[i], y: d[i + 1] });
  return pts;
}

/** Ordena 4 puntos como TL, TR, BR, BL (sentido horario en la imagen, empezando arriba-izquierda). */
export function orderCorners(pts: Point[]): Corners {
  const cx = pts.reduce((s, p) => s + p.x, 0) / pts.length;
  const cy = pts.reduce((s, p) => s + p.y, 0) / pts.length;
  const sorted = [...pts].sort((a, b) => Math.atan2(a.y - cy, a.x - cx) - Math.atan2(b.y - cy, b.x - cx));
  let first = 0;
  for (let i = 1; i < 4; i++) if (sorted[i].x + sorted[i].y < sorted[first].x + sorted[first].y) first = i;
  return [0, 1, 2, 3].map((k) => sorted[(first + k) % 4]) as Corners;
}

interface Line {
  p: Point; // punto de la recta
  d: Point; // dirección unitaria
}

/**
 * Reajusta cada lado con una recta (mínimos cuadrados totales) sobre los puntos del
 * contorno a poca distancia del lado, lejos de las esquinas, y corta las rectas vecinas.
 */
function refineCorners(c: Corners, pts: Point[]): Corners {
  const lines: Line[] = [];
  for (let k = 0; k < 4; k++) {
    const a = c[k];
    const b = c[(k + 1) % 4];
    const len = Math.hypot(b.x - a.x, b.y - a.y);
    const d = { x: (b.x - a.x) / len, y: (b.y - a.y) / len };
    const tol = Math.max(3, 0.02 * len);
    const near: Point[] = [];
    for (const p of pts) {
      const rx = p.x - a.x;
      const ry = p.y - a.y;
      const t = rx * d.x + ry * d.y;
      const dist = Math.abs(rx * d.y - ry * d.x);
      if (dist <= tol && t >= 0.08 * len && t <= 0.92 * len) near.push(p);
    }
    lines.push(near.length >= Math.max(10, 0.2 * len) ? fitLine(near) : { p: a, d });
  }
  const out: Point[] = [];
  for (let k = 0; k < 4; k++) {
    const q = intersect(lines[(k + 3) % 4], lines[k]);
    out.push(q ?? c[k]);
  }
  return out as Corners;
}

function fitLine(pts: Point[]): Line {
  const n = pts.length;
  const mx = pts.reduce((s, p) => s + p.x, 0) / n;
  const my = pts.reduce((s, p) => s + p.y, 0) / n;
  let sxx = 0;
  let sxy = 0;
  let syy = 0;
  for (const p of pts) {
    const dx = p.x - mx;
    const dy = p.y - my;
    sxx += dx * dx;
    sxy += dx * dy;
    syy += dy * dy;
  }
  const angle = 0.5 * Math.atan2(2 * sxy, sxx - syy);
  return { p: { x: mx, y: my }, d: { x: Math.cos(angle), y: Math.sin(angle) } };
}

function intersect(l1: Line, l2: Line): Point | null {
  const den = l1.d.x * l2.d.y - l1.d.y * l2.d.x;
  if (Math.abs(den) < 1e-6) return null;
  const t = ((l2.p.x - l1.p.x) * l2.d.y - (l2.p.y - l1.p.y) * l2.d.x) / den;
  return { x: l1.p.x + t * l1.d.x, y: l1.p.y + t * l1.d.y };
}

/**
 * ¿Alterna el interior claro/oscuro como un tablero? Se rectifica a 8×8 casillas de 16 px
 * y se toma la mediana de gris de las 4 esquinas de cada casilla (las piezas suelen ocupar
 * el centro). Para cada par de casillas vecinas se mira si el signo de su diferencia sigue
 * el patrón de tablero; la puntuación es |aciertos − fallos| / 112 (1 = tablero perfecto).
 */
function checkerScore(cv: CV, gray: any, c: Corners): number {
  const S = 16;
  const N = 8 * S;
  const h = homographyFromCorners(c);
  const k = 1 / S;
  const inv = [
    h[0] * k, h[1] * k, (h[0] + h[1]) * 0.5 * k + h[2],
    h[3] * k, h[4] * k, (h[3] + h[4]) * 0.5 * k + h[5],
    h[6] * k, h[7] * k, (h[6] + h[7]) * 0.5 * k + h[8],
  ];
  const scope = new MatScope();
  let data: Uint8Array;
  try {
    const m = scope.add(cv.matFromArray(3, 3, cv.CV_64F, inv));
    const rect = scope.add(new cv.Mat());
    cv.warpPerspective(gray, rect, m, new cv.Size(N, N), cv.INTER_LINEAR | cv.WARP_INVERSE_MAP, cv.BORDER_REPLICATE);
    data = new Uint8Array(rect.data);
  } finally {
    scope.release();
  }
  const lum: number[] = [];
  for (let row = 0; row < 8; row++) {
    for (let col = 0; col < 8; col++) {
      const vals: number[] = [];
      for (const oy of [2, S - 5]) {
        for (const ox of [2, S - 5]) {
          for (let y = 0; y < 3; y++) {
            for (let x = 0; x < 3; x++) vals.push(data[(row * S + oy + y) * N + col * S + ox + x]);
          }
        }
      }
      vals.sort((a, b) => a - b);
      lum.push(vals[vals.length >> 1]);
    }
  }
  let sum = 0;
  const pair = (a: number, b: number, parity: number) => {
    const d = lum[a] - lum[b];
    if (Math.abs(d) < 10) return;
    sum += Math.sign(d) * parity;
  };
  for (let row = 0; row < 8; row++) {
    for (let col = 0; col < 8; col++) {
      const parity = (row + col) % 2 === 0 ? 1 : -1;
      const i = row * 8 + col;
      if (col < 7) pair(i, i + 1, parity);
      if (row < 7) pair(i, i + 8, parity);
    }
  }
  return Math.abs(sum) / 112;
}

function polygonArea(c: Point[]): number {
  let a = 0;
  for (let i = 0; i < c.length; i++) {
    const p = c[i];
    const q = c[(i + 1) % c.length];
    a += p.x * q.y - q.x * p.y;
  }
  return Math.abs(a) / 2;
}

function isConvex(c: Point[]): boolean {
  let sign = 0;
  for (let i = 0; i < c.length; i++) {
    const a = c[i];
    const b = c[(i + 1) % c.length];
    const d = c[(i + 2) % c.length];
    const cross = (b.x - a.x) * (d.y - b.y) - (b.y - a.y) * (d.x - b.x);
    if (Math.abs(cross) < 1e-9) return false;
    const s = Math.sign(cross);
    if (sign === 0) sign = s;
    else if (s !== sign) return false;
  }
  return true;
}

function maxCornerShift(a: Corners, b: Corners): number {
  return Math.max(...a.map((p, i) => Math.hypot(p.x - b[i].x, p.y - b[i].y)));
}

function sumCornerShift(a: Corners, b: Corners): number {
  return a.reduce((s, p, i) => s + Math.hypot(p.x - b[i].x, p.y - b[i].y), 0);
}
