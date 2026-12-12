import type { Corners, GridObservation } from './types';

/** Confianza mínima para contar una casilla como bien vista. */
export const CONFIDENT = 0.5;
/** Con menos casillas bien vistas el fotograma está obstruido (mano, reflejo): no se infiere. */
export const MIN_CONFIDENT_SQUARES = 48;
/** Fotogramas seguidos sin tablero tras los que se da por perdido. */
export const LOST_FRAMES = 10;
/**
 * Con esquinas fijadas a mano solo se acepta una detección cuyas 4 esquinas estén a menos
 * de esta fracción de casilla de las actuales: sigue el temblor de la mano pero no salta a
 * otro cuadrilátero cercano (p. ej. el marco exterior que el usuario acaba de corregir).
 */
export const PIN_SNAP_CELLS = 0.2;

export function isObstructed(grid: GridObservation): boolean {
  let n = 0;
  for (const c of grid) if (c.confidence >= CONFIDENT) n++;
  return n < MIN_CONFIDENT_SQUARES;
}

/** Dependencias del bucle (la visión y la sesión reales en main.ts; falsas en las pruebas). */
export interface LoopDeps<F> {
  detect(frame: F, prev: Corners | null): Corners | null;
  sample(frame: F, corners: Corners): GridObservation;
  /** StabilityDetector.push: estable con estas esquinas, o null si no hay tablero. */
  stable(frame: F, corners: Corners | null): boolean;
  onStableGrid(grid: GridObservation | null): Promise<void>;
  smoother: { push(c: Corners): Corners; reset(): void };
}

export type StepEvent =
  | 'grid' // se envió una rejilla estable a la sesión
  | 'obstructed' // estable pero obstruido: se saltó la inferencia
  | 'busy' // estable pero hay una llamada en curso: se servirá al terminar si sigue estable
  | 'lost' // el tablero acaba de darse por perdido
  | null;

export interface StepResult {
  corners: Corners | null;
  stable: boolean;
  event: StepEvent;
}

/**
 * Parte pura del bucle principal, un paso por fotograma (ya reducido a 640 px):
 *
 * - Seguimiento: `detect(frame, prev)` con las esquinas suavizadas como `prev`; si falla con
 *   `prev`, un reintento sin él (re-adquisición). Mientras falla se mantienen las esquinas
 *   previas; tras 10 fallos seguidos el tablero se da por perdido: `onStableGrid(null)` una
 *   vez y se reinicia el suavizado.
 * - Esquinas fijadas a mano: son el `prev` del seguimiento. Solo se acepta una detección que
 *   quede a menos de 0.2 casillas de las esquinas actuales (sigue el pulso, no salta a otro
 *   cuadrilátero); si no, se mantienen. Fijadas, el tablero nunca se da por perdido.
 * - Estabilidad: `onStableGrid` solo una vez por periodo estable (en la transición), y nunca
 *   dos llamadas a la sesión a la vez. Un periodo que llega con una llamada en curso no se
 *   da por servido: se atiende en el primer fotograma estable tras terminarla.
 * - Puerta de inferencia: si la rejilla tiene menos de 48 casillas con confianza ≥ 0.5 no se
 *   llama a la sesión (el periodo cuenta como servido).
 */
export class BoardLoop<F> {
  private _corners: Corners | null = null;
  private pinned: Corners | null = null;
  private misses = 0;
  private lostReported = false;
  private lostPending = false;
  private served = false;
  private inFlight = 0;
  private tail: Promise<void> = Promise.resolve();

  constructor(private readonly deps: LoopDeps<F>) {}

  /** Esquinas actuales (suavizadas o fijadas), null si no hay tablero. */
  get corners(): Corners | null {
    return this._corners;
  }

  get isPinned(): boolean {
    return this.pinned !== null;
  }

  /** Hay una llamada a la sesión en curso. */
  get busy(): boolean {
    return this.inFlight > 0;
  }

  /** Fija las esquinas arrastradas a mano. */
  pin(c: Corners): void {
    this.pinned = c.map((p) => ({ x: p.x, y: p.y })) as Corners;
    this._corners = this.pinned;
    this.deps.smoother.reset();
    this.misses = 0;
    this.lostReported = false;
    this.served = false;
  }

  unpin(): void {
    this.pinned = null;
  }

  step(frame: F): StepResult {
    const { deps } = this;
    let event: StepEvent = null;
    const prev = this._corners ?? this.pinned;
    let raw = deps.detect(frame, prev);
    if (this.pinned) {
      if (raw && prev && maxShift(raw, prev) > PIN_SNAP_CELLS * cellSize(prev)) raw = null;
    } else if (!raw && prev) {
      raw = deps.detect(frame, null); // re-adquisición
    }

    if (raw) {
      this.misses = 0;
      this.lostReported = false;
      this._corners = deps.smoother.push(raw);
    } else if (this.pinned) {
      this._corners = this._corners ?? this.pinned;
    } else {
      this.misses++;
      if (this.misses >= LOST_FRAMES && !this.lostReported) {
        this.lostReported = true;
        this._corners = null;
        deps.smoother.reset();
        this.reportLost();
        event = 'lost';
      }
    }

    const stable = deps.stable(frame, this._corners);
    if (!stable || !this._corners) {
      this.served = false;
      return { corners: this._corners, stable: false, event };
    }
    if (this.served) return { corners: this._corners, stable, event };
    if (this.busy) return { corners: this._corners, stable, event: 'busy' };

    this.served = true;
    const grid = deps.sample(frame, this._corners);
    if (isObstructed(grid)) return { corners: this._corners, stable, event: 'obstructed' };
    void this.exclusive(() => deps.onStableGrid(grid));
    return { corners: this._corners, stable, event: 'grid' };
  }

  /**
   * Ejecuta `fn` sin solaparse con otras llamadas a la sesión, en orden de llegada. Si no
   * hay nada en curso, `fn` empieza ya (de forma síncrona).
   */
  exclusive(fn: () => Promise<void>): Promise<void> {
    const idle = this.inFlight++ === 0;
    const run = (idle ? invoke(fn) : this.tail.then(fn)).catch((err) => {
      console.error(err);
    });
    this.tail = run.then(() => {
      this.inFlight--;
      this.flushLost();
    });
    return this.tail;
  }

  private reportLost(): void {
    if (this.busy) {
      this.lostPending = true;
      return;
    }
    void this.exclusive(() => this.deps.onStableGrid(null));
  }

  private flushLost(): void {
    if (!this.lostPending || this.busy) return;
    this.lostPending = false;
    if (this._corners === null) void this.exclusive(() => this.deps.onStableGrid(null));
  }
}

function invoke(fn: () => Promise<void>): Promise<void> {
  try {
    return Promise.resolve(fn());
  } catch (err) {
    return Promise.reject(err);
  }
}

function maxShift(a: Corners, b: Corners): number {
  return Math.max(...a.map((p, i) => Math.hypot(p.x - b[i].x, p.y - b[i].y)));
}

/** Lado medio de una casilla (px) del cuadrilátero. */
function cellSize(c: Corners): number {
  let sum = 0;
  for (let i = 0; i < 4; i++) sum += Math.hypot(c[(i + 1) % 4].x - c[i].x, c[(i + 1) % 4].y - c[i].y);
  return sum / 4 / 8;
}
