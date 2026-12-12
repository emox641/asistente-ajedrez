import type { Corners, Engine, GridObservation, UciMove } from './types';
import type { Frame } from './vision/frame';
import { MIN_CHECKER_SCORE } from './vision/detectBoard';
import { homographyFromCorners, project } from './vision/homography';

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
/** Con un periodo estable pero obstruido (reflejo), se vuelve a muestrear cada tanto. */
export const GATED_RETRY_MS = 1000;

/** Comprueba la alternancia en el área manual sin exigir un contorno exterior. */
export function boardPresentAt(frame: Frame, corners: Corners): boolean {
  let h: number[];
  try {
    h = homographyFromCorners(corners);
  } catch {
    return false;
  }
  const luminance: number[] = [];
  let score = 0;
  for (let row = 0; row < 8; row++) {
    for (let col = 0; col < 8; col++) {
      // Las cuatro esquinas interiores suelen quedar libres incluso con piezas.
      const samples: number[] = [];
      for (const dy of [0.2, 0.8]) {
        for (const dx of [0.2, 0.8]) {
          const p = project(h, { x: col + dx, y: row + dy });
          const x = Math.floor(p.x);
          const y = Math.floor(p.y);
          if (!(x >= 0 && y >= 0 && x < frame.width && y < frame.height)) return false;
          const i = (y * frame.width + x) * 4;
          samples.push(0.299 * frame.data[i] + 0.587 * frame.data[i + 1] + 0.114 * frame.data[i + 2]);
        }
      }
      samples.sort((a, b) => a - b);
      const lum = (samples[1] + samples[2]) / 2;
      const i = luminance.length;
      const parity = (row + col) % 2 ? -1 : 1;
      for (const neighbor of [col ? luminance[i - 1] : lum, row ? luminance[i - 8] : lum]) {
        if (Math.abs(lum - neighbor) >= 10) score += parity * Math.sign(lum - neighbor);
      }
      luminance.push(lum);
    }
  }
  return Math.abs(score) / 112 >= MIN_CHECKER_SCORE;
}

export function isObstructed(grid: GridObservation): boolean {
  let n = 0;
  for (const c of grid) if (c.confidence >= CONFIDENT) n++;
  return n < MIN_CONFIDENT_SQUARES;
}

/** Dependencias del bucle (la visión y la sesión reales en main.ts; falsas en las pruebas). */
export interface LoopDeps<F> {
  detect(frame: F, prev: Corners | null): Corners | null;
  present(frame: F, corners: Corners): boolean;
  sample(frame: F, corners: Corners): GridObservation;
  /** StabilityDetector.push: estable con estas esquinas, o null si no hay tablero. */
  stable(frame: F, corners: Corners | null): boolean;
  onStableGrid(grid: GridObservation | null): Promise<void>;
  smoother: { push(c: Corners): Corners; reset(): void };
  /** Reinicia el detector de estabilidad (StabilityDetector.reset). */
  resetStable?(): void;
  /** Reloj en ms (performance.now por defecto). */
  now?(): number;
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
 *   cuadrilátero); si no, se comprueba el patrón en la zona fijada. Tras 10 ausencias el
 *   tablero se da por perdido, conservando las asas en waiting-start. Con `setAutoUnpin(true)` (la partida ya
 *   empezó) se sueltan en cuanto una detección coincide.
 * - Congelado (`freeze(true)`, p. ej. con una corrección abierta) no se detecta nada ni se
 *   cuenta ningún fallo.
 * - Estabilidad: `onStableGrid` solo una vez por periodo estable (en la transición), y nunca
 *   dos llamadas a la sesión a la vez. Un periodo que llega con una llamada en curso no se
 *   da por servido: se atiende en el primer fotograma estable tras terminarla.
 * - Puerta de inferencia: si la rejilla tiene menos de 48 casillas con confianza ≥ 0.5 no se
 *   llama a la sesión; mientras siga estable se vuelve a muestrear cada segundo.
 * - `rearm()`: el periodo estable actual vuelve a contar como no servido y se reinicia la
 *   estabilidad (tras Reiniciar, Cambiar color, "No se movió nada" o un fallo del motor).
 */
export class BoardLoop<F> {
  private _corners: Corners | null = null;
  private pinned: Corners | null = null;
  private misses = 0;
  private lostReported = false;
  private lostPending = false;
  private served = false;
  /** Momento a partir del cual se vuelve a muestrear un periodo obstruido (null = no). */
  private retryAt: number | null = null;
  private frozen = false;
  private autoUnpin = false;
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

  /** Suelta las esquinas fijadas en cuanto una detección coincida (fuera de waiting-start). */
  setAutoUnpin(on: boolean): void {
    this.autoUnpin = on;
  }

  /** Congela el bucle: `step` no detecta, no cuenta fallos ni llama a la sesión. */
  freeze(on: boolean): void {
    this.frozen = on;
  }

  /** El periodo estable actual vuelve a servirse y la estabilidad empieza de cero. */
  rearm(): void {
    this.served = false;
    this.retryAt = null;
    this.deps.resetStable?.();
  }

  step(frame: F): StepResult {
    const { deps } = this;
    if (this.frozen) return { corners: this._corners, stable: false, event: null };
    let event: StepEvent = null;
    const prev = this._corners ?? this.pinned;
    let raw = deps.detect(frame, prev);
    if (this.pinned) {
      if (raw && prev && maxShift(raw, prev) > PIN_SNAP_CELLS * cellSize(prev)) raw = null;
      else if (raw && this.autoUnpin) this.pinned = null; // el seguimiento normal ya lo encuentra
    } else if (!raw && prev) {
      raw = deps.detect(frame, null); // re-adquisición
    }

    const missingAtPin = this.pinned !== null && !raw && !deps.present(frame, prev!);
    if (raw || (this.pinned && !missingAtPin)) {
      this.misses = 0;
      this.lostReported = false;
      if (raw) this._corners = deps.smoother.push(raw);
    } else {
      this.misses++;
      if (this.misses >= LOST_FRAMES && !this.lostReported) {
        this.lostReported = true;
        if (this.autoUnpin) this.pinned = null;
        if (!this.pinned) this._corners = null;
        deps.smoother.reset();
        this.reportLost();
        event = 'lost';
      }
    }

    const stable = deps.stable(frame, missingAtPin ? null : this._corners);
    if (!stable || !this._corners) {
      this.served = false;
      this.retryAt = null;
      return { corners: this._corners, stable: false, event };
    }
    const now = this.now();
    if (this.served && !(this.retryAt !== null && now >= this.retryAt)) return { corners: this._corners, stable, event };
    if (this.busy) return { corners: this._corners, stable, event: 'busy' };

    this.served = true;
    const grid = deps.sample(frame, this._corners);
    if (isObstructed(grid)) {
      this.retryAt = now + GATED_RETRY_MS;
      return { corners: this._corners, stable, event: 'obstructed' };
    }
    this.retryAt = null;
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

  private now(): number {
    return this.deps.now ? this.deps.now() : performance.now();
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
    if (this.lostReported) void this.exclusive(() => this.deps.onStableGrid(null));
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

/** Margen sobre `movetimeMs` tras el que una búsqueda sin respuesta se da por fallida. */
export const SEARCH_GRACE_MS = 5000;

export interface EngineGuardHooks {
  /** Una búsqueda falló (no detenida por la sesión): se intenta reiniciar el motor. */
  onFailure?(): void;
  /** El motor se reinició bien: la sesión puede volver a pedir la jugada. */
  onRecovered(): void;
  /** El motor no se pudo reiniciar (o vuelve a fallar enseguida). */
  onDead(): void;
}

/**
 * Envoltorio del motor que pasa a GameSession. GameSession, si `bestMove` falla, se queda
 * en 'thinking' hasta la siguiente observación sin cambios; aquí se detecta ese fallo (o una
 * búsqueda que no responde en `movetimeMs` + 5 s), se llama a `init()` una vez y se avisa:
 * `onRecovered` (main rearma el bucle para que la sesión reintente) u `onDead` (main muestra
 * "No se pudo cargar el motor"). Si falla otra vez antes de una búsqueda correcta no se
 * reinicia de nuevo (evita un bucle): `onDead`. Las búsquedas detenidas con `stop()` no son
 * fallos.
 */
export class GuardedEngine implements Engine {
  private stopped = new Set<number>();
  private seq = 0;
  private current = 0;
  private recovering = false;
  /** Ya se reinició tras el último éxito: un nuevo fallo es definitivo. */
  private retried = false;

  constructor(
    private readonly inner: Engine,
    private readonly hooks: EngineGuardHooks,
  ) {}

  init(): Promise<void> {
    return this.inner.init();
  }

  stop(): void {
    if (this.current) this.stopped.add(this.current);
    this.inner.stop();
  }

  bestMove(fen: string, movetimeMs: number): Promise<UciMove> {
    const id = ++this.seq;
    this.current = id;
    return new Promise<UciMove>((resolve, reject) => {
      let done = false;
      const timer = setTimeout(() => {
        if (done) return;
        done = true;
        this.inner.stop();
        this.fail(id);
        reject(new Error('El motor no respondió'));
      }, movetimeMs + SEARCH_GRACE_MS);
      this.inner.bestMove(fen, movetimeMs).then(
        (move) => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          this.retried = false;
          resolve(move);
        },
        (err) => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          if (!this.stopped.has(id)) this.fail(id);
          reject(err);
        },
      ).finally(() => {
        this.stopped.delete(id);
        if (this.current === id) this.current = 0;
      });
    });
  }

  private fail(id: number): void {
    this.stopped.delete(id);
    this.hooks.onFailure?.();
    if (this.recovering) return;
    if (this.retried) {
      this.hooks.onDead();
      return;
    }
    this.retried = true;
    this.recovering = true;
    this.inner.init().then(
      () => {
        this.recovering = false;
        this.hooks.onRecovered();
      },
      () => {
        this.recovering = false;
        this.hooks.onDead();
      },
    );
  }
}
