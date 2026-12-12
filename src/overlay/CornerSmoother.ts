import type { Corners } from '../types';

/** Peso de la esquina nueva en el suavizado exponencial. */
export const SMOOTHING_ALPHA = 0.4;

/**
 * Suavizado exponencial de las 4 esquinas (α = 0.4) para que la superposición no tiemble.
 * La primera entrada tras crear o `reset()` se devuelve tal cual.
 */
export class CornerSmoother {
  private state: Corners | null = null;

  push(c: Corners): Corners {
    const s = this.state;
    const next = (s
      ? c.map((p, i) => ({
          x: s[i].x + SMOOTHING_ALPHA * (p.x - s[i].x),
          y: s[i].y + SMOOTHING_ALPHA * (p.y - s[i].y),
        }))
      : c.map((p) => ({ x: p.x, y: p.y }))) as Corners;
    this.state = next;
    return next;
  }

  reset(): void {
    this.state = null;
  }
}
