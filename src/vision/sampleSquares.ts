import type { Cell, Corners, GridObservation, Mode, ObservedCell } from '../types';
import type { Frame } from './frame';
import { getCv, matFromFrame } from './cv';
import { homographyFromCorners } from './homography';

/** Lado de cada casilla en la imagen rectificada (tablero de 256×256). */
export const SQUARE_PX = 32;
/** Ocupada si la densidad de bordes propia de la franja supera este valor (se ajusta en la Tarea 8). */
export const OCCUPIED_DENSITY = 0.08;
/** Fracción inferior de la casilla rectificada que se muestrea (base de la pieza). */
export const BASE_STRIP = 0.4;
/** Umbrales de Canny sobre la imagen rectificada en gris. */
export const CANNY_LOW = 40;
export const CANNY_HIGH = 100;
/** Diferencia mínima de gris con el fondo para contar un píxel como "pieza". */
const FOREGROUND_DIFF = 12;
/** Diferencia de gris pieza–fondo con la que el color se da por seguro. */
const COLOR_FULL_CONF = 20;
/**
 * Confianza máxima de "vacía" cuando se descartaron muchos bordes por invasión: la pieza de
 * delante puede estar tapando una base. Queda por debajo del 0.6 que exige la detección de
 * la posición inicial, para que estas casillas nunca cuenten como seguras.
 */
const SPILL_EMPTY_CONF = 0.5;
/** Píxeles de pieza mínimos en la franja para fiarse de su color. */
const MIN_PIECE_PIXELS = 8;

/** Márgenes de la franja (px rectificados) para no contar las líneas entre casillas. */
const SIDE_MARGIN = 3;
const BOTTOM_MARGIN = 3;
/** Inclinación máxima (px por fila) de una línea de invasión en la imagen rectificada. */
const SPILL_SLOPE = 0.3;

/**
 * Observa las 64 casillas en el orden de la imagen (idx = fila·8 + columna, fila 0 arriba).
 *
 * - Se rectifica el tablero a 8·32 px y se pasa a gris; en modo `screen` se aplica un
 *   desenfoque gaussiano 5×5 antes de Canny (moiré), en `physical` uno de 3×3 (ruido).
 * - Ocupación: densidad de bordes Canny en la franja inferior 40 % de cada casilla (la
 *   base de la pieza). No se usa el color medio de la casilla: el resaltado amarillo de
 *   chess.com cambia el color pero no crea bordes dentro de la franja.
 * - Invasión desde la casilla de delante: los bordes de la franja que continúan sin
 *   cortarse a través del borde inferior de la casilla pertenecen a una pieza de la
 *   casilla de abajo (su cuerpo sube en la imagen) y no cuentan como propios.
 * - Color: mediana de (gris − fondo) en los píxeles de pieza de la franja; el fondo es la
 *   mediana de los laterales de la franja (la propia casilla, aunque esté resaltada).
 * - Confianza baja cerca de los umbrales, alta cuando la decisión es clara.
 */
export function sampleSquares(frame: Frame, c: Corners, mode: Mode): GridObservation {
  return measureSquares(frame, c, mode).map(classify);
}

/** Medidas crudas de cada casilla (para depurar y ajustar umbrales en la Tarea 8). */
export interface SquareMetrics {
  /** Densidad de bordes propios en la franja de la base (0..1). */
  density: number;
  /** Densidad de bordes descartados por venir de la pieza de delante. */
  spillDensity: number;
  /** Gris del fondo de la casilla (mediana de los laterales de la franja). */
  bg: number;
  /** Mediana de (gris − fondo) de los píxeles de pieza; NaN si casi no hay. */
  pieceDiff: number;
  /** Media de (gris − fondo) de toda la franja (respaldo del color). */
  meanDiff: number;
}

export function measureSquares(frame: Frame, c: Corners, mode: Mode): SquareMetrics[] {
  const cv = getCv();
  const S = SQUARE_PX;
  const N = 8 * S;

  const h = homographyFromCorners(c);
  // Mapa inverso: píxel rectificado (u, v) → coordenada de tablero ((u+0.5)/S, (v+0.5)/S) → imagen.
  const k = 1 / S;
  const inv = [
    h[0] * k, h[1] * k, (h[0] + h[1]) * 0.5 * k + h[2],
    h[3] * k, h[4] * k, (h[3] + h[4]) * 0.5 * k + h[5],
    h[6] * k, h[7] * k, (h[6] + h[7]) * 0.5 * k + h[8],
  ];

  const rgba = matFromFrame(cv, frame);
  const gray = new cv.Mat();
  const rect = new cv.Mat();
  const blurred = new cv.Mat();
  const edges = new cv.Mat();
  const m = cv.matFromArray(3, 3, cv.CV_64F, inv);
  let grayData: Uint8Array;
  let edgeData: Uint8Array;
  try {
    cv.cvtColor(rgba, gray, cv.COLOR_RGBA2GRAY);
    cv.warpPerspective(gray, rect, m, new cv.Size(N, N), cv.INTER_LINEAR | cv.WARP_INVERSE_MAP, cv.BORDER_REPLICATE);
    const ksize = mode === 'screen' ? 5 : 3;
    cv.GaussianBlur(rect, blurred, new cv.Size(ksize, ksize), 0);
    cv.Canny(blurred, edges, CANNY_LOW, CANNY_HIGH);
    grayData = new Uint8Array(rect.data);
    edgeData = new Uint8Array(edges.data);
  } finally {
    for (const mat of [rgba, gray, rect, blurred, edges, m]) mat.delete();
  }

  const out: SquareMetrics[] = [];
  for (let row = 0; row < 8; row++) {
    for (let col = 0; col < 8; col++) {
      out.push(measureSquare(grayData, edgeData, N, S, row, col));
    }
  }
  return out;
}

function measureSquare(
  gray: Uint8Array, edges: Uint8Array, N: number, S: number, row: number, col: number,
): SquareMetrics {
  const x0 = col * S + SIDE_MARGIN;
  const x1 = (col + 1) * S - SIDE_MARGIN; // exclusivo
  const y0 = row * S + Math.round((1 - BASE_STRIP) * S);
  const y1 = (row + 1) * S - BOTTOM_MARGIN; // exclusivo
  const area = (x1 - x0) * (y1 - y0);

  // Bordes casi verticales que atraviesan sin cortarse el borde inferior de la casilla:
  // son el cuerpo de una pieza de la casilla de delante que sube en la imagen. Se siguen
  // hacia arriba fila a fila (±1 px) y solo esos píxeles se descartan.
  const spillMask = new Uint8Array((y1 - y0) * (x1 - x0));
  if (row < 7) {
    const yb = (row + 1) * S;
    for (let x = x0; x < x1; x++) {
      if (!edges[(yb - BOTTOM_MARGIN - 1) * N + x] || !crossesBoundary(edges, N, x, yb)) continue;
      let xc = x;
      for (let y = y1 - 1; y >= y0; y--) {
        let next = -1;
        for (let xx = Math.max(x0, xc - 1); xx <= Math.min(x1 - 1, xc + 1); xx++) {
          if (!edges[y * N + xx]) continue;
          spillMask[(y - y0) * (x1 - x0) + (xx - x0)] = 1;
          if (next < 0 || Math.abs(xx - xc) < Math.abs(next - xc)) next = xx;
        }
        if (next < 0) break;
        xc = next;
      }
    }
  }

  let own = 0;
  let spill = 0;
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      if (!edges[y * N + x]) continue;
      if (spillMask[(y - y0) * (x1 - x0) + (x - x0)]) spill++;
      else own++;
    }
  }
  // Fondo: mediana de los laterales de la franja (fuera de la base de la pieza).
  const sideW = Math.round(0.18 * S);
  const bgVals: number[] = [];
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      const lx = x - col * S;
      if (lx < sideW || lx >= S - sideW) bgVals.push(gray[y * N + x]);
    }
  }
  const bg = median(bgVals);
  const fgVals: number[] = [];
  let sum = 0;
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      const d = gray[y * N + x] - bg;
      sum += d;
      const lx = x - col * S;
      if (lx >= sideW && lx < S - sideW && Math.abs(d) > FOREGROUND_DIFF) fgVals.push(d);
    }
  }
  return {
    density: own / area,
    spillDensity: spill / area,
    bg,
    pieceDiff: fgVals.length >= MIN_PIECE_PIXELS ? median(fgVals) : NaN,
    meanDiff: sum / area,
  };
}

/** Decisión y confianza a partir de las medidas de una casilla. */
export function classify(m: SquareMetrics): ObservedCell {
  const th = OCCUPIED_DENSITY;
  let occConf = clamp01(Math.abs(m.density - th) / (0.25 * th));
  if (m.density <= th) {
    // Vacía; si se descartaron muchos bordes por invasión, la decisión es menos segura.
    if (m.spillDensity > th / 2) occConf = Math.min(occConf, SPILL_EMPTY_CONF);
    return { cell: 'empty', confidence: occConf };
  }
  let cell: Cell;
  let colConf: number;
  if (Number.isNaN(m.pieceDiff)) {
    // Hay bordes pero casi ningún píxel distinto del fondo: color dudoso.
    cell = m.meanDiff >= 0 ? 'light' : 'dark';
    colConf = 0.3;
  } else {
    cell = m.pieceDiff >= 0 ? 'light' : 'dark';
    colConf = clamp01(Math.abs(m.pieceDiff) / COLOR_FULL_CONF);
  }
  return { cell, confidence: Math.min(occConf, colConf) };
}

/**
 * ¿Hay una línea de bordes continua y casi vertical que pasa por la columna `x` y cruza la
 * frontera horizontal `yb`? Se exige borde en cada fila de [yb−7, yb−3] y [yb+2, yb+6]
 * (las filas pegadas a la frontera tienen la línea entre casillas y se saltan), con una
 * tolerancia lateral que crece con la distancia para admitir líneas algo inclinadas.
 */
function crossesBoundary(edges: Uint8Array, N: number, x: number, yb: number): boolean {
  for (let y = yb - 7; y <= yb + 6; y++) {
    if (y > yb - 3 && y < yb + 2) continue;
    if (y < 0 || y >= N) return false;
    const r = 1 + Math.floor(SPILL_SLOPE * Math.abs(y - yb));
    let found = false;
    for (let xx = Math.max(0, x - r); xx <= Math.min(N - 1, x + r) && !found; xx++) {
      if (edges[y * N + xx]) found = true;
    }
    if (!found) return false;
  }
  return true;
}

function clamp01(v: number): number {
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

function median(vals: number[]): number {
  if (vals.length === 0) return 0;
  const s = [...vals].sort((a, b) => a - b);
  const mid = s.length >> 1;
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}
