import type { Corners } from '../types';
import type { Frame } from './frame';
import { homographyFromCorners, project } from './homography';

/** Diferencia media absoluta de gris (0–255) por casilla entre fotogramas seguidos. */
export const STABLE_DIFF = 4;
/**
 * Diferencia media absoluta máxima por casilla respecto al primer fotograma de la ventana
 * quieta. Atrapa movimientos lentos (una pieza que se arrastra despacio cambia poco entre
 * fotogramas pero acumula mucho); 6 deja margen al ruido del sensor (≈ 2) y a la deriva
 * del registro, y queda muy por debajo de lo que cambia una casilla al entrar o salir una
 * pieza (decenas de niveles).
 */
export const DRIFT_DIFF = 6;
/** Fotogramas quietos seguidos necesarios (≈ 0.5 s a 30 fps). */
export const STABLE_FRAMES = 15;
/** Muestras por lado de casilla en el tablero rectificado (8·12 = 96 × 96 muestras). */
const CELL = 12;
const N = 8 * CELL;

/**
 * Detector de imagen quieta medido sobre el propio tablero, casilla a casilla.
 *
 * Cada fotograma se rectifica con las esquinas actuales (así el temblor del celular en la
 * mano queda compensado por el registro) a 96×96 muestras de gris. Es estable cuando,
 * durante 15 fotogramas seguidos:
 *  - la mayor diferencia media absoluta por casilla respecto al fotograma anterior es < 4, y
 *  - la mayor diferencia por casilla respecto al primer fotograma de la ventana es < 6.
 * Medir por casilla evita que un cambio local (una pieza deslizándose, una mano pequeña)
 * se diluya en la media de toda la imagen. El primer fotograma cuenta como 1; un
 * fotograma que no cumple, un cambio de tamaño o unas esquinas nulas reinician la cuenta.
 *
 * Sin OpenCV ni asignaciones por fotograma: los búferes de muestras se reutilizan.
 */
export class StabilityDetector {
  private prev = new Float32Array(N * N);
  private cur = new Float32Array(N * N);
  private ref = new Float32Array(N * N);
  private hasPrev = false;
  private width = 0;
  private height = 0;
  private count = 0;

  push(frame: Frame, corners: Corners | null): boolean {
    if (!corners) {
      this.reset();
      return false;
    }
    if (frame.width !== this.width || frame.height !== this.height) {
      this.reset();
      this.width = frame.width;
      this.height = frame.height;
    }
    sampleBoard(frame, corners, this.cur);
    if (!this.hasPrev) {
      this.count = 1;
      this.ref.set(this.cur);
    } else if (
      maxSquareDiff(this.prev, this.cur) < STABLE_DIFF &&
      maxSquareDiff(this.ref, this.cur) < DRIFT_DIFF
    ) {
      this.count++;
    } else {
      this.count = 1;
      this.ref.set(this.cur);
    }
    const t = this.prev;
    this.prev = this.cur;
    this.cur = t;
    this.hasPrev = true;
    return this.count >= STABLE_FRAMES;
  }

  reset(): void {
    this.hasPrev = false;
    this.count = 0;
    this.width = 0;
    this.height = 0;
  }
}

/** Muestrea el tablero rectificado (gris, interpolación bilineal) en `out` (N×N). */
function sampleBoard(frame: Frame, corners: Corners, out: Float32Array): void {
  const h = homographyFromCorners(corners);
  const { data, width, height } = frame;
  const gray = (x: number, y: number) => {
    const i = (y * width + x) * 4;
    return 0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2];
  };
  for (let v = 0; v < N; v++) {
    for (let u = 0; u < N; u++) {
      const p = project(h, { x: (u + 0.5) / CELL, y: (v + 0.5) / CELL });
      const x = Math.min(Math.max(p.x, 0), width - 1.001);
      const y = Math.min(Math.max(p.y, 0), height - 1.001);
      const x0 = Math.floor(x);
      const y0 = Math.floor(y);
      const fx = x - x0;
      const fy = y - y0;
      out[v * N + u] =
        (1 - fy) * ((1 - fx) * gray(x0, y0) + fx * gray(x0 + 1, y0)) +
        fy * ((1 - fx) * gray(x0, y0 + 1) + fx * gray(x0 + 1, y0 + 1));
    }
  }
}

/** Mayor diferencia media absoluta por casilla entre dos muestreos del tablero. */
function maxSquareDiff(a: Float32Array, b: Float32Array): number {
  let worst = 0;
  for (let row = 0; row < 8; row++) {
    for (let col = 0; col < 8; col++) {
      let sum = 0;
      for (let y = row * CELL; y < (row + 1) * CELL; y++) {
        for (let x = col * CELL; x < (col + 1) * CELL; x++) sum += Math.abs(a[y * N + x] - b[y * N + x]);
      }
      const d = sum / (CELL * CELL);
      if (d > worst) worst = d;
    }
  }
  return worst;
}
