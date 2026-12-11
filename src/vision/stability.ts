import type { Frame } from './frame';

/** Diferencia media absoluta de gris (0–255) por debajo de la cual dos fotogramas son "iguales". */
export const STABLE_DIFF = 4;
/** Fotogramas quietos seguidos necesarios (≈ 0.5 s a 30 fps). */
export const STABLE_FRAMES = 15;

/**
 * Detector de imagen quieta. `push` recibe cada fotograma (RGBA; se pasa a gris aquí) y
 * devuelve true cuando los últimos 15 fotogramas seguidos difieren entre sí menos de 4
 * niveles de gris de media. El primer fotograma cuenta como 1; un fotograma que difiere
 * (una mano, una pieza en movimiento, un cambio de tamaño) reinicia la cuenta a 1.
 */
export class StabilityDetector {
  private prev: Uint8Array | null = null;
  private prevW = 0;
  private prevH = 0;
  private count = 0;

  push(frame: Frame): boolean {
    const gray = toGray(frame);
    if (!this.prev || frame.width !== this.prevW || frame.height !== this.prevH) {
      this.count = 1;
    } else if (meanAbsDiff(this.prev, gray) < STABLE_DIFF) {
      this.count++;
    } else {
      this.count = 1;
    }
    this.prev = gray;
    this.prevW = frame.width;
    this.prevH = frame.height;
    return this.count >= STABLE_FRAMES;
  }

  reset(): void {
    this.prev = null;
    this.count = 0;
  }
}

/** Gris entero (BT.601 aproximado: 77R + 150G + 29B, /256). */
function toGray(frame: Frame): Uint8Array {
  const n = frame.width * frame.height;
  const out = new Uint8Array(n);
  const d = frame.data;
  for (let i = 0, j = 0; i < n; i++, j += 4) {
    out[i] = (77 * d[j] + 150 * d[j + 1] + 29 * d[j + 2]) >> 8;
  }
  return out;
}

function meanAbsDiff(a: Uint8Array, b: Uint8Array): number {
  let sum = 0;
  for (let i = 0; i < a.length; i++) sum += Math.abs(a[i] - b[i]);
  return sum / a.length;
}
