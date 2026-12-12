/**
 * Generador de imágenes sintéticas para las pruebas de visión (resolución R3: sin PNG,
 * sin librería de canvas). Todo se dibuja en memoria con OpenCV y se devuelve como un
 * objeto con forma de ImageData ({ data, width, height }, RGBA) más las esquinas reales.
 *
 * Convención de la rejilla: idx = row * 8 + col, fila 0 = arriba de la imagen.
 * Con blancas abajo: e2 = fila 6, col 4 (idx 52); e3 = 44; e4 = 36; g1 = 62; f3 = 45.
 */
import type { Cell, Corners, Point } from '../../src/types';
import type { Frame } from '../../src/vision/frame';
import { MatScope, getCv } from '../../src/vision/cv';
import { homographyFromCorners, project } from '../../src/vision/homography';

export type Rgb = [number, number, number];

export interface Scene {
  frame: Frame;
  /** Esquinas reales de la zona de juego (8×8) en píxeles de la imagen: TL, TR, BR, BL. */
  corners: Corners;
}

export interface Palette {
  bg: Rgb;
  frame: Rgb | null;
  light: Rgb;
  dark: Rgb;
  whitePiece: Rgb;
  blackPiece: Rgb;
  /** Contorno fino (estilo chess.com); null = sin contorno (pieza física). */
  whiteOutline: Rgb | null;
  blackOutline: Rgb | null;
}

/** Tablero de madera sobre una mesa gris. */
export const PHYSICAL: Palette = {
  bg: [92, 96, 104],
  frame: [72, 46, 28],
  light: [232, 200, 150],
  dark: [168, 112, 70],
  whitePiece: [252, 250, 244],
  blackPiece: [38, 34, 32],
  whiteOutline: null,
  blackOutline: null,
};

/** Colores de chess.com (tema verde) sobre la interfaz oscura. */
export const SCREEN: Palette = {
  bg: [49, 46, 43],
  frame: null,
  light: [235, 236, 208],
  dark: [119, 149, 86],
  whitePiece: [255, 255, 255],
  blackPiece: [86, 83, 82],
  whiteOutline: [60, 60, 60],
  blackOutline: [30, 30, 30],
};

/** Resaltado de última jugada de chess.com sobre casilla clara y oscura. */
export const HIGHLIGHT_ON_LIGHT: Rgb = [245, 246, 130];
export const HIGHLIGHT_ON_DARK: Rgb = [185, 202, 67];

export const W = 640;
export const H = 480;

export const IDX = { e2: 52, e3: 44, e4: 36, g1: 62, f3: 45, b1: 57, c3: 42, d2: 51 } as const;

/** Posición inicial con blancas abajo, en orden de rejilla. */
export function startCells(): Cell[] {
  const cells: Cell[] = [];
  for (let row = 0; row < 8; row++) {
    for (let col = 0; col < 8; col++) {
      cells.push(row <= 1 ? 'dark' : row >= 6 ? 'light' : 'empty');
    }
  }
  return cells;
}

export function emptyCells(): Cell[] {
  return new Array<Cell>(64).fill('empty');
}

export interface BoardSpec {
  corners: Corners;
  palette: Palette;
  cells: Cell[];
  /** flat = sprite visto desde arriba (pantalla); standing = pieza de pie en perspectiva. */
  style: 'flat' | 'standing';
  highlights?: Array<{ idx: number; color: Rgb }>;
  /** Altura del cuerpo (en casillas rectificadas) por índice; por defecto según fila. */
  heights?: Record<number, number>;
  /** Ancho del marco en casillas (solo si palette.frame). */
  frameWidth?: number;
  /**
   * Coordenadas como las dibuja chess.com: letras a–h abajo a la derecha de la fila
   * inferior y números 1–8 arriba a la izquierda de la columna izquierda (blancas abajo).
   */
  coordinates?: boolean;
  /** Piezas planas en posiciones fraccionarias del tablero (p. ej. un peón deslizándose). */
  floating?: Array<{ col: number; row: number; cell: Cell }>;
}

const SQ = 60; // píxeles por casilla en la imagen cenital intermedia

function rgba(c: Rgb): number[] {
  return [c[0], c[1], c[2], 255];
}

function polyFromPoints(cv: any, pts: Point[]): any {
  const flat: number[] = [];
  for (const p of pts) flat.push(Math.round(p.x), Math.round(p.y));
  return cv.matFromArray(pts.length, 1, cv.CV_32SC2, flat);
}

function fillPolygon(cv: any, img: any, pts: Point[], fill: Rgb, outline: Rgb | null): void {
  const scope = new MatScope();
  try {
    const m = scope.add(polyFromPoints(cv, pts));
    const vec = scope.add(new cv.MatVector());
    vec.push_back(m);
    cv.fillPoly(img, vec, rgba(fill), cv.LINE_AA);
    if (outline) cv.polylines(img, vec, true, rgba(outline), 1, cv.LINE_AA);
  } finally {
    scope.release();
  }
}

function circlePoints(cx: number, cy: number, rx: number, ry: number, n = 48): Point[] {
  const pts: Point[] = [];
  for (let i = 0; i < n; i++) {
    const a = (i / n) * Math.PI * 2;
    pts.push({ x: cx + rx * Math.cos(a), y: cy + ry * Math.sin(a) });
  }
  return pts;
}

function rectPoints(x0: number, y0: number, x1: number, y1: number): Point[] {
  return [{ x: x0, y: y0 }, { x: x1, y: y0 }, { x: x1, y: y1 }, { x: x0, y: y1 }];
}

function pieceColors(p: Palette, cell: Cell): { fill: Rgb; outline: Rgb | null } {
  return cell === 'light'
    ? { fill: p.whitePiece, outline: p.whiteOutline }
    : { fill: p.blackPiece, outline: p.blackOutline };
}

/** Pieza vista desde arriba (sprite de pantalla) dentro de la casilla (x0, y0). */
function drawFlatPiece(cv: any, img: any, x0: number, y0: number, s: number, p: Palette, cell: Cell): void {
  const { fill, outline } = pieceColors(p, cell);
  fillPolygon(cv, img, rectPoints(x0 + 0.36 * s, y0 + 0.32 * s, x0 + 0.64 * s, y0 + 0.76 * s), fill, outline);
  fillPolygon(cv, img, circlePoints(x0 + 0.5 * s, y0 + 0.3 * s, 0.15 * s, 0.15 * s), fill, outline);
  fillPolygon(cv, img, circlePoints(x0 + 0.5 * s, y0 + 0.76 * s, 0.33 * s, 0.12 * s), fill, outline);
}

/**
 * Altura por defecto del cuerpo, en casillas de profundidad de la imagen (la cabeza añade
 * ≈ 0.25 más). Con el ángulo alto de la guía (tan θ ≈ 0.4) un peón de 1 casilla de alto se
 * proyecta ≈ 0.4 y una figura de 1.5 ≈ 0.6.
 */
function defaultHeight(row: number): number {
  return row === 1 || row === 6 ? 0.2 : 0.35;
}

/**
 * Pieza de pie en perspectiva, dibujada directamente en la imagen final: la base es el
 * círculo de la casilla proyectado por la homografía; el cuerpo y la cabeza suben en
 * vertical (en píxeles de la imagen) y por eso invaden la casilla de atrás.
 */
function drawStandingPiece(
  cv: any, img: any, h: number[], row: number, col: number, height: number, p: Palette, cell: Cell,
): void {
  const { fill, outline } = pieceColors(p, cell);
  const cx = col + 0.5;
  const cy = row + 0.5;
  const c = project(h, { x: cx, y: cy });
  const left = project(h, { x: col, y: cy });
  const right = project(h, { x: col + 1, y: cy });
  const w = Math.hypot(right.x - left.x, right.y - left.y);
  const up = project(h, { x: cx, y: cy - 0.5 });
  const down = project(h, { x: cx, y: cy + 0.5 });
  const v = Math.hypot(down.x - up.x, down.y - up.y); // alto de una casilla en la imagen
  const radius = row === 1 || row === 6 ? 0.3 : 0.34;
  const base = circlePoints(cx, cy, radius, radius).map((q) => project(h, q));
  fillPolygon(cv, img, base, fill, outline);
  const topY = c.y - height * v;
  fillPolygon(cv, img, rectPoints(c.x - 0.15 * w, topY, c.x + 0.15 * w, c.y), fill, outline);
  fillPolygon(cv, img, circlePoints(c.x, topY, 0.2 * w, 0.2 * w), fill, outline);
}

/** Renderiza un tablero completo en una imagen de 640×480. */
export function renderBoard(spec: BoardSpec): Scene {
  const cv = getCv();
  const p = spec.palette;
  const frameSq = p.frame ? (spec.frameWidth ?? 0.4) : 0;
  const f = Math.round(frameSq * SQ);
  const size = 8 * SQ + 2 * f;

  const scope = new MatScope();
  try {
    const board = scope.add(new cv.Mat(size, size, cv.CV_8UC4, rgba(p.frame ?? p.light)));
    for (let row = 0; row < 8; row++) {
      for (let col = 0; col < 8; col++) {
        const idx = row * 8 + col;
        const isLight = (row + col) % 2 === 0;
        const hl = spec.highlights?.find((x) => x.idx === idx);
        const color = hl ? hl.color : isLight ? p.light : p.dark;
        const x0 = f + col * SQ;
        const y0 = f + row * SQ;
        cv.rectangle(board, new cv.Point(x0, y0), new cv.Point(x0 + SQ - 1, y0 + SQ - 1), rgba(color), -1);
        if (spec.coordinates) {
          // Glifo en el color de la otra casilla, como chess.com.
          const glyph = rgba(isLight ? p.dark : p.light);
          const font = cv.FONT_HERSHEY_SIMPLEX;
          if (row === 7) {
            const letter = 'abcdefgh'[col];
            cv.putText(board, letter, new cv.Point(x0 + Math.round(0.72 * SQ), y0 + Math.round(0.9 * SQ)), font, 0.65, glyph, 2, cv.LINE_AA);
          }
          if (col === 0) {
            cv.putText(board, String(8 - row), new cv.Point(x0 + Math.round(0.05 * SQ), y0 + Math.round(0.27 * SQ)), font, 0.65, glyph, 2, cv.LINE_AA);
          }
        }
        if (spec.style === 'flat' && spec.cells[idx] !== 'empty') {
          drawFlatPiece(cv, board, x0, y0, SQ, p, spec.cells[idx]);
        }
      }
    }
    for (const fp of spec.floating ?? []) {
      drawFlatPiece(cv, board, f + fp.col * SQ, f + fp.row * SQ, SQ, p, fp.cell);
    }

    // Esquinas de la zona de juego en la imagen cenital (bordes de píxel: -0.5).
    const e0 = f - 0.5;
    const e1 = f + 8 * SQ - 0.5;
    const src = scope.add(cv.matFromArray(4, 1, cv.CV_32FC2, [e0, e0, e1, e0, e1, e1, e0, e1]));
    const c = spec.corners;
    const dst = scope.add(cv.matFromArray(4, 1, cv.CV_32FC2, [c[0].x, c[0].y, c[1].x, c[1].y, c[2].x, c[2].y, c[3].x, c[3].y]));
    const m = scope.add(cv.getPerspectiveTransform(src, dst));
    const out = scope.add(new cv.Mat(H, W, cv.CV_8UC4, rgba(p.bg)));
    cv.warpPerspective(board, out, m, new cv.Size(W, H), cv.INTER_LINEAR, cv.BORDER_TRANSPARENT, new cv.Scalar());

    if (spec.style === 'standing') {
      const hm = homographyFromCorners(spec.corners);
      for (let row = 0; row < 8; row++) {
        for (let col = 0; col < 8; col++) {
          const idx = row * 8 + col;
          const cell = spec.cells[idx];
          if (cell === 'empty') continue;
          drawStandingPiece(cv, out, hm, row, col, spec.heights?.[idx] ?? defaultHeight(row), p, cell);
        }
      }
    }

    const frame: Frame = { data: new Uint8ClampedArray(out.data), width: W, height: H };
    return { frame, corners: spec.corners };
  } finally {
    scope.release();
  }
}

/** Tablero estilo chess.com casi cenital (girado 2°), posición inicial. */
export const TOPDOWN_CORNERS: Corners = rotateSquare({ x: 320, y: 240 }, 200, (2 * Math.PI) / 180);

/**
 * Tablero físico en perspectiva con marco: lado lejano = 75 % del cercano, el ángulo alto
 * ("casi desde arriba") que pide la guía de la app.
 */
export const PERSPECTIVE_CORNERS: Corners = [
  { x: 130, y: 70 }, { x: 510, y: 70 }, { x: 573, y: 420 }, { x: 67, y: 420 },
];

function rotateSquare(center: Point, half: number, angle: number): Corners {
  const pts = [[-1, -1], [1, -1], [1, 1], [-1, 1]].map(([dx, dy]) => {
    const x = dx * half;
    const y = dy * half;
    return {
      x: center.x + x * Math.cos(angle) - y * Math.sin(angle),
      y: center.y + x * Math.sin(angle) + y * Math.cos(angle),
    };
  });
  return pts as Corners;
}

/** chess.com casi cenital, con las coordenadas a–h / 1–8 dibujadas como en el sitio. */
export function boardTopdown(
  cells: Cell[] = startCells(),
  highlights?: BoardSpec['highlights'],
  extra: Partial<BoardSpec> = {},
): Scene {
  return renderBoard({
    corners: TOPDOWN_CORNERS, palette: SCREEN, cells, style: 'flat', highlights, coordinates: true, ...extra,
  });
}

export function boardPerspective(
  cells: Cell[] = startCells(),
  heights?: Record<number, number>,
  extra: Partial<BoardSpec> = {},
): Scene {
  return renderBoard({ corners: PERSPECTIVE_CORNERS, palette: PHYSICAL, cells, style: 'standing', heights, ...extra });
}

/** Desenfoque gaussiano fuerte de todo el fotograma (cámara desenfocada). */
export function defocus(frame: Frame, ksize = 15): Frame {
  const cv = getCv();
  const scope = new MatScope();
  try {
    const src = scope.add(new cv.Mat(frame.height, frame.width, cv.CV_8UC4));
    const dst = scope.add(new cv.Mat());
    src.data.set(frame.data);
    cv.GaussianBlur(src, dst, new cv.Size(ksize, ksize), 0);
    return { data: new Uint8ClampedArray(dst.data), width: frame.width, height: frame.height };
  } finally {
    scope.release();
  }
}

/** Escena sin tablero: mesa con objetos, incluido un rectángulo grande liso (> 15 % del área). */
export function noBoard(): Scene {
  const cv = getCv();
  const scope = new MatScope();
  try {
    const out = scope.add(new cv.Mat(H, W, cv.CV_8UC4, rgba([92, 96, 104])));
    cv.rectangle(out, new cv.Point(140, 90), new cv.Point(480, 380), rgba([210, 205, 190]), -1);
    cv.rectangle(out, new cv.Point(180, 130), new cv.Point(300, 200), rgba([60, 80, 140]), -1);
    cv.circle(out, new cv.Point(560, 80), 40, rgba([200, 60, 50]), -1);
    cv.circle(out, new cv.Point(80, 400), 50, rgba([40, 40, 40]), -1);
    cv.line(out, new cv.Point(20, 20), new cv.Point(620, 460), rgba([250, 250, 250]), 3);
    const frame: Frame = { data: new Uint8ClampedArray(out.data), width: W, height: H };
    return { frame, corners: TOPDOWN_CORNERS };
  } finally {
    scope.release();
  }
}

/** Fotograma gris uniforme (RGBA) — para el detector de estabilidad, sin OpenCV. */
export function solidFrame(gray: number, width = 160, height = 120): Frame {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let i = 0; i < data.length; i += 4) {
    data[i] = gray;
    data[i + 1] = gray;
    data[i + 2] = gray;
    data[i + 3] = 255;
  }
  return { data, width, height };
}

/** Copia del fotograma con una "mano" (rectángulo oscuro) encima. */
export function withHand(frame: Frame): Frame {
  const data = new Uint8ClampedArray(frame.data);
  const x0 = Math.floor(frame.width * 0.3);
  const x1 = Math.floor(frame.width * 0.7);
  const y0 = Math.floor(frame.height * 0.2);
  const y1 = Math.floor(frame.height * 0.9);
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      const i = (y * frame.width + x) * 4;
      data[i] = 200;
      data[i + 1] = 150;
      data[i + 2] = 120;
    }
  }
  return { data, width: frame.width, height: frame.height };
}

/** Ruido leve (±2 niveles) determinista, para simular el sensor. */
export function jitter(frame: Frame, seed: number): Frame {
  const data = new Uint8ClampedArray(frame.data);
  let s = seed >>> 0 || 1;
  for (let i = 0; i < data.length; i += 4) {
    s = (s * 1664525 + 1013904223) >>> 0;
    const d = (s >>> 24) % 5 - 2;
    data[i] += d;
    data[i + 1] += d;
    data[i + 2] += d;
  }
  return { data, width: frame.width, height: frame.height };
}

/** Color medio RGB de un cuadrado de (2r+1)² píxeles centrado en un punto. */
export function meanRgbAt(frame: Frame, p: Point, r = 6): Rgb {
  let n = 0;
  const acc = [0, 0, 0];
  for (let y = Math.round(p.y - r); y <= Math.round(p.y + r); y++) {
    for (let x = Math.round(p.x - r); x <= Math.round(p.x + r); x++) {
      const i = (y * frame.width + x) * 4;
      acc[0] += frame.data[i];
      acc[1] += frame.data[i + 1];
      acc[2] += frame.data[i + 2];
      n++;
    }
  }
  return [acc[0] / n, acc[1] / n, acc[2] / n];
}

/** Independent opaque grayscale noise frames from a reproducible PRNG stream. */
export function* noiseFrames(width: number, height: number, seed = 1): Generator<Frame, never> {
  while (true) {
    const data = new Uint8ClampedArray(width * height * 4);
    for (let i = 0; i < data.length; i += 4) {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      data[i] = data[i + 1] = data[i + 2] = seed >>> 24;
      data[i + 3] = 255;
    }
    yield { width, height, data };
  }
}
