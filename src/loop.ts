import type { Corners, Engine, GridObservation, UciMove } from './types';
import type { Frame } from './vision/frame';
import { MIN_CHECKER_SCORE } from './vision/detectBoard';
import { angleOk, homographyFromCorners, project } from './vision/homography';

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
  const quadrantScores = [0, 0, 0, 0];
  const rowScores = [0, 0, 0, 0];
  const colScores = [0, 0, 0, 0];
  for (let row = 0; row < 8; row++) {
    for (let col = 0; col < 8; col++) {
      // Las cuatro esquinas interiores suelen quedar libres incluso con piezas.
      const samples: number[] = [];
      for (const dy of [0.15, 0.85]) {
        for (const dx of [0.15, 0.85]) {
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
      const contrast = (neighbor: number) => Math.abs(lum - neighbor) >= 10 ? parity * Math.sign(lum - neighbor) : 0;
      const quadrant = (row >> 2) * 2 + (col >> 2);
      if (col) {
        const score = contrast(luminance[i - 1]);
        rowScores[row >> 1] += score;
        if (col % 4) quadrantScores[quadrant] += score;
      }
      if (row) {
        const score = contrast(luminance[i - 8]);
        colScores[col >> 1] += score;
        if (row % 4) quadrantScores[quadrant] += score;
      }
      luminance.push(lum);
    }
  }
  // En cada banda hay dos líneas de siete pares interiores. La polaridad debe coincidir.
  return [1, -1].some(sign => quadrantScores.every(score => sign * score > 24 * MIN_CHECKER_SCORE)
    && [rowScores, colScores].every(bands =>
      bands.filter(score => sign * score > 14 * MIN_CHECKER_SCORE).length >= 3));
}

/** Giro máximo (grados) entre dos fotogramas que el seguimiento manual busca. */
export const MAX_TRACK_ROTATION_DEG = 12;
/** Con un error medio por debajo de esto la traslación pura ya explica el movimiento. */
const TRANSLATION_ONLY_ERROR = 6;

/**
 * Sparse block matching in image pixels with a similarity transform (translation and a
 * rotation of up to ±12° about the board centre), so a few degrees of wrist rotation keep the
 * manual grid aligned. The outer files and ranks help distinguish whole-square aliases.
 * Reject competing solutions when the image is ambiguous.
 */
export function trackPin(previous: Frame, frame: Frame, corners: Corners): Corners | null {
  const { width, height } = frame;
  if (width !== previous.width || height !== previous.height) return null;
  const h = homographyFromCorners(corners);
  const xs: number[] = [];
  const ys: number[] = [];
  const values: number[] = [];
  const gray = (data: Uint8ClampedArray, i: number) =>
    (data[i] + 2 * data[i + 1] + data[i + 2]) / 4;
  // Stagger samples across square interiors and edges instead of repeating one offset.
  for (let i = 0; i < 256; i++) {
    const p = project(h, {
      x: ((i % 16) + ((i * 47) % 251) / 251) / 2,
      y: (Math.floor(i / 16) + ((i * 97) % 251) / 251) / 2,
    });
    const x = Math.floor(p.x), y = Math.floor(p.y);
    if (!(x >= 0 && x < width && y >= 0 && y < height)) return null;
    xs.push(x);
    ys.push(y);
    values.push(gray(previous.data, 4 * (y * width + x)));
  }
  const cx = corners.reduce((s, p) => s + p.x, 0) / 4;
  const cy = corners.reduce((s, p) => s + p.y, 0) / 4;
  const n = xs.length;
  interface Fit { dx: number; dy: number; angle: number; error: number }
  function match(dx: number, dy: number, angle = 0): Fit {
    const cos = Math.cos(angle), sin = Math.sin(angle);
    let error = 0;
    for (let i = 0; i < n; i++) {
      const rx = xs[i] - cx, ry = ys[i] - cy;
      const x = angle === 0 ? xs[i] + dx : Math.round(cx + cos * rx - sin * ry + dx);
      const y = angle === 0 ? ys[i] + dy : Math.round(cy + sin * rx + cos * ry + dy);
      if (x < 0 || y < 0 || x >= width || y >= height) return { dx, dy, angle, error: Infinity };
      error += Math.abs(gray(frame.data, 4 * (y * width + x)) - values[i]);
    }
    return { dx, dy, angle, error: error / n };
  }
  const cell = cellSize(corners);
  const stride = Math.max(1, Math.round(cell / 6));
  const radius = Math.ceil(2.2 * cell / stride) * stride;
  const coarse: Fit[] = [];
  for (let dy = -radius; dy <= radius; dy += stride) {
    for (let dx = -radius; dx <= radius; dx += stride) coarse.push(match(dx, dy));
  }
  coarse.sort((a, b) => a.error - b.error);
  const modes: Fit[] = [];
  for (const seed of coarse) {
    if (modes.some(m => Math.hypot(m.dx - seed.dx, m.dy - seed.dy) < cell / 2)) continue;
    let best = seed;
    for (let y = 1 - stride; y < stride; y++) {
      for (let x = 1 - stride; x < stride; x++) {
        const candidate = match(seed.dx + x, seed.dy + y);
        if (candidate.error < best.error) best = candidate;
      }
    }
    modes.push(best);
    if (modes.length === 4) break;
  }
  modes.sort((a, b) => a.error - b.error);
  const deg = Math.PI / 180;
  const half = Math.max(1, Math.round(stride / 2));
  const wide = modes[0].error > TRANSLATION_ONLY_ERROR;
  for (let k = 0; k < modes.length; k++) {
    let best = modes[k];
    if (wide) {
      // The hand also rotated: search the angle (and a local translation) around every mode.
      const seed = best;
      for (let a = -MAX_TRACK_ROTATION_DEG; a <= MAX_TRACK_ROTATION_DEG; a++) {
        if (a === 0) continue;
        for (let ty = -stride; ty <= stride; ty += half) {
          for (let tx = -stride; tx <= stride; tx += half) {
            const candidate = match(seed.dx + tx, seed.dy + ty, a * deg);
            if (candidate.error < best.error) best = candidate;
          }
        }
      }
    }
    // Always refine a fraction of a degree: small rotations would otherwise accumulate.
    const base = best;
    const reach = wide ? half : 1;
    for (let da = -1; da <= 1; da += 0.25) {
      if (da === 0 && !wide) continue;
      for (let ty = -reach; ty <= reach; ty++) {
        for (let tx = -reach; tx <= reach; tx++) {
          const candidate = match(base.dx + tx, base.dy + ty, base.angle + da * deg);
          if (candidate.error < best.error) best = candidate;
        }
      }
    }
    modes[k] = best;
  }
  modes.sort((a, b) => a.error - b.error);
  const best = modes[0];
  if (best.error > 30 || modes.some(m => Math.hypot(m.dx - best.dx, m.dy - best.dy) >= cell / 2
      && m.error <= best.error + 2)) return null;
  if (best.angle === 0) return corners.map(p => ({ x: p.x + best.dx, y: p.y + best.dy })) as Corners;
  const cos = Math.cos(best.angle), sin = Math.sin(best.angle);
  return corners.map(p => ({
    x: cx + cos * (p.x - cx) - sin * (p.y - cy) + best.dx,
    y: cy + sin * (p.x - cx) + cos * (p.y - cy) + best.dy,
  })) as Corners;
}

export function isObstructed(grid: GridObservation): boolean {
  let n = 0;
  for (const c of grid) if (c.confidence >= CONFIDENT) n++;
  return n < MIN_CONFIDENT_SQUARES;
}

/** Dependencias del bucle (la visión y la sesión reales en main.ts; falsas en las pruebas). */
export interface LoopDeps<F> {
  detect(frame: F, prev: Corners | null): Corners | null;
  trackPin?(previous: F, frame: F, corners: Corners): Corners | null;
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
  | 'obstructed' // geometría verificada pero lectura insuficiente: se saltó la inferencia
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
 *   `prev`, un reintento sin él (re-adquisición). Mientras falla solo se usan esquinas
 *   verificadas por seguimiento. Tras 10 fallos seguidos se llama a `onStableGrid(null)`
 *   una vez y se reinicia el suavizado.
 * - Esquinas fijadas a mano: son el `prev` del seguimiento. Solo se acepta una detección que
 *   quede a menos de 0.2 casillas de las esquinas actuales (sigue el pulso, no salta a otro
 *   cuadrilátero); si no, se usa la traslación verificada. Tras 10 ausencias el
 *   tablero se da por perdido, conservando las asas en waiting-start. Con `setAutoUnpin(true)` (la partida ya
 *   empezó) se sueltan en cuanto una detección coincide.
 * - Congelado (`freeze(true)`, p. ej. con una corrección abierta) no se detecta nada ni se
 *   cuenta ningún fallo.
 * - Estabilidad: `onStableGrid` solo una vez por periodo estable (en la transición), y nunca
 *   dos llamadas a la sesión a la vez. Un periodo que llega con una llamada en curso no se
 *   da por servido: se atiende en el primer fotograma estable tras terminarla.
 * - Una geometría verificada conserva la referencia y corta la racha de pérdidas. Si falla
 *   la lectura de los cuadrantes, se dibuja el contorno y se suspende el muestreo.
 * - Puerta de inferencia: si la rejilla tiene menos de 48 casillas con confianza ≥ 0.5 no se
 *   llama a la sesión; mientras siga estable se vuelve a muestrear cada segundo.
 * - `rearm()`: el periodo estable actual vuelve a contar como no servido y se reinicia la
 *   estabilidad (tras Reiniciar, Cambiar color, "No se movió nada" o un fallo del motor).
 */
export class BoardLoop<F> {
  private _corners: Corners | null = null;
  private pinned: Corners | null = null;
  private reference: { frame: F; corners: Corners } | null = null;
  private misses = 0;
  private lostReported = false;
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

  get editablePin(): Corners | null {
    return this.pinned;
  }

  get isPinned(): boolean {
    return this.pinned !== null;
  }

  /** Hay una llamada a la sesión en curso. */
  get busy(): boolean {
    return this.inFlight > 0;
  }

  /** Fija las esquinas arrastradas a mano. */
  pin(c: Corners, frame: F | null = null): void {
    this.pinned = c.map((p) => ({ x: p.x, y: p.y })) as Corners;
    this.reference = frame !== null && this.deps.present(frame, c) ? { frame, corners: this.pinned } : null;
    this._corners = this.pinned;
    this.deps.smoother.reset();
    this.misses = 0;
    this.lostReported = false;
    this.served = false;
  }

  unpin(): void {
    this.reference = null;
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

  /** El periodo estable ya servido se vuelve a muestrear dentro de GATED_RETRY_MS (lectura no entendida). */
  retryStable(): void {
    this.retryAt = this.now() + GATED_RETRY_MS;
  }

  step(frame: F): StepResult {
    const { deps } = this;
    if (this.frozen) return { corners: this._corners, stable: false, event: null };
    let event: StepEvent = null;
    const prev = this._corners ?? this.pinned;
    let raw = deps.detect(frame, prev);
    let verified: Corners | null;
    if (this.pinned) {
      const tracked = this.track(frame);
      const anchor = tracked ?? this.pinned;
      const matches = raw && maxShift(raw, anchor) <= PIN_SNAP_CELLS * cellSize(anchor);
      verified = matches ? raw : tracked;
      if (verified) this.pinned = matches && this.autoUnpin ? null : verified;
    } else {
      if (!raw && prev) raw = deps.detect(frame, null);
      verified = raw ?? this.track(frame);
    }

    if (this._corners && (!verified || maxShift(verified, this._corners) > cellSize(verified) * 0.2)) deps.smoother.reset();
    this._corners = verified;
    if (verified) {
      if (raw && !this.pinned && verified === raw) verified = deps.smoother.push(verified);
      else deps.smoother.reset();
      this._corners = verified;
      this.reference = { frame, corners: verified };
      this.misses = 0;
      this.lostReported = false;
      const readable = angleOk(verified) && deps.present(frame, verified);
      if (!readable) {
        this.served = false;
        this.retryAt = null;
        deps.stable(frame, null);
        return { corners: verified, stable: false, event: 'obstructed' };
      }
    } else if (++this.misses >= LOST_FRAMES && !this.lostReported) {
      this.lostReported = true;
      this.reference = null;
      if (this.autoUnpin) this.pinned = null;
      void this.exclusive(() => deps.onStableGrid(null));
      event = 'lost';
    }

    const stable = deps.stable(frame, this._corners);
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
    });
    return this.tail;
  }

  private track(frame: F): Corners | null {
    if (!this.reference || !this.deps.trackPin) return null;
    return this.deps.trackPin(this.reference.frame, frame, this.reference.corners);
  }

  private now(): number {
    return this.deps.now ? this.deps.now() : performance.now();
  }
}

/** Lo que el bucle necesita de GameSession. */
export interface GridConsumer {
  readonly state: { s: string };
  onStableGrid(grid: GridObservation | null): Promise<void>;
  invalidateVision(): void;
}

/**
 * `onStableGrid` de BoardLoop, igual en la app y en la reproducción: tras una rejilla que la
 * sesión no entendió (o que aún no es la posición inicial) se vuelve a muestrear el mismo
 * periodo estable al cabo de GATED_RETRY_MS.
 */
export function forwardGrid(session: () => GridConsumer, loop: () => { retryStable(): void }) {
  return async (grid: GridObservation | null): Promise<void> => {
    const s = session();
    await s.onStableGrid(grid);
    if (grid && (s.state.s === 'unresolved' || s.state.s === 'waiting-start')) loop().retryStable();
  };
}

/** Tras cada paso: un periodo estable cuya lectura se descarta (tapado, reflejo) quita el consejo. */
export function afterStep(session: GridConsumer, r: StepResult): void {
  if (r.event === 'obstructed' && r.stable) session.invalidateVision();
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
/** Tiempo máximo de un reinicio del motor (ya descargado) antes de darlo por muerto. */
export const RECOVERY_TIMEOUT_MS = 20000;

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
 * búsqueda que no responde en `movetimeMs` + 5 s), se descarta el worker (`invalidate`) y se
 * arranca uno nuevo con `init()` una vez; solo cuando el nuevo completa el saludo UCI se avisa
 * `onRecovered` (main rearma el bucle para que la sesión reintente). Si el reinicio falla o no
 * termina en 20 s: `onDead` (main muestra "No se pudo cargar el motor" y un botón para
 * reintentar). Si falla otra vez antes de una búsqueda correcta no se reinicia de nuevo (evita
 * un bucle): `onDead`. Las búsquedas detenidas con `stop()` no son fallos. Mientras el motor
 * aún se descarga (`ready === false`), una búsqueda espera a que termine sin plazo.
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

  get ready(): boolean | undefined {
    return this.inner.ready;
  }

  init(): Promise<void> {
    return this.inner.init();
  }

  invalidate(): void {
    this.inner.invalidate?.();
  }

  stop(): void {
    if (this.current) this.stopped.add(this.current);
    this.inner.stop();
  }

  async bestMove(fen: string, movetimeMs: number): Promise<UciMove> {
    const id = ++this.seq;
    this.current = id;
    try {
      if (this.inner.ready === false) {
        // Descarga en curso (o reinicio): se espera sin plazo; un fallo de carga lo gestiona main.
        await this.inner.init();
        if (this.stopped.has(id) || this.current !== id) throw new Error('Search stopped');
      }
      return await this.search(id, fen, movetimeMs);
    } finally {
      this.stopped.delete(id);
      if (this.current === id) this.current = 0;
    }
  }

  private search(id: number, fen: string, movetimeMs: number): Promise<UciMove> {
    return new Promise<UciMove>((resolve, reject) => {
      let done = false;
      const timer = setTimeout(() => {
        if (done) return;
        done = true;
        if (!this.inner.invalidate) this.inner.stop();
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
      );
    });
  }

  /** Se incrementa en cada fallo: un arranque tardío de un worker ya descartado no cuenta. */
  private recoveryGen = 0;

  private fail(id: number): void {
    this.stopped.delete(id);
    this.hooks.onFailure?.();
    if (this.recovering) return;
    const gen = ++this.recoveryGen;
    if (this.retried) {
      this.inner.invalidate?.();
      this.hooks.onDead();
      return;
    }
    this.retried = true;
    this.recovering = true;
    let settled = false;
    const finish = (recovered: boolean) => {
      if (settled) {
        // Declarado muerto por tiempo, pero el arranque terminó bien después: el motor funciona
        // (salvo que otro fallo posterior ya haya descartado ese worker).
        if (recovered && gen === this.recoveryGen) this.hooks.onRecovered();
        return;
      }
      settled = true;
      clearTimeout(timer);
      this.recovering = false;
      if (recovered) this.hooks.onRecovered();
      else this.hooks.onDead();
    };
    const timer = setTimeout(() => finish(false), RECOVERY_TIMEOUT_MS);
    // El worker colgado o roto se descarta siempre: el reinicio saluda a uno nuevo.
    this.inner.invalidate?.();
    invoke(() => this.inner.init()).then(() => finish(true), () => finish(false));
  }
}
