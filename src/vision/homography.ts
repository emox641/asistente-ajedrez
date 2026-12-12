import type { Corners, Point } from '../types';

/**
 * Homografía 3×3 (fila por fila, h[8] = 1) que lleva el tablero unitario [0,8]²
 * (x = columna, y = fila) a píxeles de la imagen:
 * (0,0)→TL, (8,0)→TR, (8,8)→BR, (0,8)→BL. Matemática pura, sin OpenCV.
 */
export function homographyFromCorners(c: Corners): number[] {
  const src: Point[] = [{ x: 0, y: 0 }, { x: 8, y: 0 }, { x: 8, y: 8 }, { x: 0, y: 8 }];
  return solveHomography(src, c);
}

/** Homografía que lleva los 4 puntos `src` a los 4 puntos `dst` (DLT con h[8] = 1). */
export function solveHomography(src: Point[], dst: Point[]): number[] {
  const a: number[][] = [];
  for (let i = 0; i < 4; i++) {
    const { x, y } = src[i];
    const { x: u, y: v } = dst[i];
    a.push([x, y, 1, 0, 0, 0, -u * x, -u * y, u]);
    a.push([0, 0, 0, x, y, 1, -v * x, -v * y, v]);
  }
  const sol = gaussSolve(a);
  return [...sol, 1];
}

/** Resuelve un sistema n×(n+1) aumentado por eliminación gaussiana con pivoteo parcial. */
function gaussSolve(m: number[][]): number[] {
  const n = m.length;
  for (let col = 0; col < n; col++) {
    let pivot = col;
    for (let r = col + 1; r < n; r++) if (Math.abs(m[r][col]) > Math.abs(m[pivot][col])) pivot = r;
    if (Math.abs(m[pivot][col]) < 1e-12) throw new Error('Esquinas degeneradas: no hay homografía');
    [m[col], m[pivot]] = [m[pivot], m[col]];
    for (let r = 0; r < n; r++) {
      if (r === col) continue;
      const f = m[r][col] / m[col][col];
      if (f === 0) continue;
      for (let k = col; k <= n; k++) m[r][k] -= f * m[col][k];
    }
  }
  return m.map((row, i) => row[n] / row[i]);
}

/** Aplica la homografía `h` al punto `p`. */
export function project(h: number[], p: Point): Point {
  const w = h[6] * p.x + h[7] * p.y + h[8];
  return {
    x: (h[0] * p.x + h[1] * p.y + h[2]) / w,
    y: (h[3] * p.x + h[4] * p.y + h[5]) / w,
  };
}

/**
 * Relación mínima lado lejano / lado cercano aceptada (resolución R8 del controlador: 0.70;
 * el plan decía 0.55, pero por debajo de ~0.7 las cabezas de las figuras tapan las bases de
 * la fila de detrás y el muestreo de la franja inferior deja de ser fiable).
 */
export const MIN_SIDE_RATIO = 0.7;
/**
 * Proporción mínima entre la suma de los lados horizontales y la de los verticales. Un
 * rectángulo de 320×80 tiene los lados opuestos iguales pero las filas aplastadas: no se
 * puede leer. Más permisivo que MIN_SIDE_RATIO porque una vista oblicua normal ya acorta
 * el tablero en profundidad (se calibrará con vídeos reales).
 */
export const MIN_ASPECT_RATIO = 0.5;

/**
 * Falso si el celular está demasiado inclinado: el lado lejano del tablero mide menos del
 * 70 % del lado cercano. Se comparan ambos pares de lados opuestos (arriba/abajo e
 * izquierda/derecha) para que funcione también con el celular girado, y la proporción
 * ancho/alto (filas o columnas aplastadas).
 */
export function angleOk(c: Corners): boolean {
  const len = (a: Point, b: Point) => Math.hypot(a.x - b.x, a.y - b.y);
  const [tl, tr, br, bl] = c;
  const ratio = (s1: number, s2: number) => Math.min(s1, s2) / Math.max(s1, s2);
  return (
    ratio(len(tl, tr) + len(bl, br), len(tl, bl) + len(tr, br)) >= MIN_ASPECT_RATIO &&
    ratio(len(tl, tr), len(bl, br)) >= MIN_SIDE_RATIO &&
    ratio(len(tl, bl), len(tr, br)) >= MIN_SIDE_RATIO
  );
}
