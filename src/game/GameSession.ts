import { Chess } from 'chess.js';
import type { Color, Engine, GridObservation, Observation, Orientation, UciMove } from '../types';
import { START_FEN, detectStartOrientation, expectedCells, gridToBoard } from './boardGeometry';
import { inferMove } from './inferMove';

export type SessionState =
  | { s: 'waiting-start' }
  | { s: 'board-lost' }
  /** Se perdió la continuidad (pérdida larga o cámara interrumpida): el usuario confirma `moves` y el turno. */
  | { s: 'confirm-position'; turn: Color; moves: UciMove[] }
  /** Se vio una promoción: el usuario elige la pieza antes de registrarla. */
  | { s: 'promotion'; moves: UciMove[] }
  /** Tablero estable que ninguna jugada explica; `correctable` tras ~3 s seguidos. */
  | { s: 'unresolved'; correctable: boolean }
  | { s: 'opponent-turn' }
  | { s: 'thinking' }
  | { s: 'your-turn'; best: UciMove }
  | { s: 'needs-correction'; candidates: UciMove[][] }
  | { s: 'game-over'; result: 'checkmate' | 'stalemate' | 'draw' };

/** Un resultado ambiguo cuyo mejor candidato deja más desacuerdo que esto no es una jugada: queda sin resolver. */
const OBSTRUCTION_SCORE = 4;
/** Una pérdida del tablero más larga que esto (ms) puede esconder jugadas: hay que confirmar la posición. */
export const CONTINUITY_MS = 3000;
/** Tras este tiempo (ms) sin resolver se ofrece corregir a mano. */
export const UNRESOLVED_MS = 3000;
/** Confianza a partir de la cual una casilla observada contradice la posición confirmada. */
const CONFIRM_CONFIDENCE = 0.5;

/** Estados en los que no se da consejo y a los que se llega desde una situación normal. */
const SUSPENDED = new Set<SessionState['s']>(['board-lost', 'needs-correction', 'promotion', 'unresolved', 'confirm-position']);

function applyUci(chess: Chess, m: UciMove): void {
  chess.move({ from: m.from, to: m.to, promotion: m.promotion });
}

const sameLine = (a: UciMove[], b: UciMove[]) =>
  a.length === b.length && a.every((m, i) => m.from === b[i].from && m.to === b[i].to && m.promotion === b[i].promotion);

/** Desacuerdo (suma de confianzas) entre la observación y la posición tras cada candidato; devuelve el menor. */
function bestCandidateScore(fen: string, candidates: UciMove[][], obs: Observation): number {
  let best = Infinity;
  for (const seq of candidates) {
    const chess = new Chess(fen);
    try {
      for (const m of seq) applyUci(chess, m);
    } catch {
      continue;
    }
    const expected = expectedCells(chess.fen());
    let s = 0;
    for (let i = 0; i < 64; i++) if (expected[i] !== obs[i].cell) s += obs[i].confidence;
    if (s < best) best = s;
  }
  return best;
}

export class GameSession {
  private chess = new Chess(START_FEN);
  /** Momento en que se perdió el tablero (null = se ve). */
  private lostAt: number | null = null;
  /** Se perdió la continuidad: no hay consejo hasta que el usuario confirme la posición. */
  private confirmationRequired = false;
  /** Desde cuándo el tablero está sin resolver (null = resuelto). */
  private unresolvedAt: number | null = null;
  /** Última observación (orientada al tablero), para validar la confirmación del usuario. */
  private observed: Observation | null = null;
  private _state: SessionState = { s: 'waiting-start' };
  private _orientation: Orientation | null = null;
  /** Estado al que volver cuando se pierde el tablero o se espera una corrección. */
  private resume: SessionState | null = null;
  /** Se incrementa en cada cambio que invalida una llamada al motor en curso. */
  private token = 0;
  private engineFailed = false;
  private listeners: ((s: SessionState) => void)[] = [];

  constructor(
    private player: Color,
    private readonly engine: Engine,
    private readonly movetimeMs = 1500,
    private readonly now: () => number = () => performance.now(),
  ) {}

  get state(): SessionState {
    return this._state;
  }

  get fen(): string {
    return this.chess.fen();
  }

  get orientation(): Orientation | null {
    return this._orientation;
  }

  get color(): Color {
    return this.player;
  }

  onChange(cb: (s: SessionState) => void): void {
    this.listeners.push(cb);
  }

  async onStableGrid(grid: GridObservation | null): Promise<void> {
    const cur = this._state.s;
    if (cur === 'game-over') return;

    if (cur === 'waiting-start') {
      if (!grid) return;
      const o = detectStartOrientation(grid);
      if (!o) return;
      this._orientation = o;
      this.chess = new Chess(START_FEN);
      this.lostAt = this.unresolvedAt = null;
      this.confirmationRequired = false;
      await this.afterPositionChange();
      return;
    }

    if (!grid) {
      this.lostAt ??= this.now();
      if (cur !== 'board-lost') this.suspend({ s: 'board-lost' });
      return;
    }

    const obs = gridToBoard(grid, this._orientation!);
    this.observed = obs;
    if (this.lostAt !== null && this.now() - this.lostAt > CONTINUITY_MS) this.confirmationRequired = true;
    this.lostAt = null;
    if (this.confirmationRequired) {
      this.proposeConfirmation(false);
      return;
    }

    const r = inferMove(this.chess.fen(), obs);

    if (r.kind === 'nochange') {
      this.unresolvedAt = null;
      if (SUSPENDED.has(cur)) await this.restore();
      else if (cur === 'thinking' && this.engineFailed) await this.requestEngine();
      return;
    }

    if (r.kind === 'ambiguous') {
      if (r.candidates.length === 0 || bestCandidateScore(this.chess.fen(), r.candidates, obs) > OBSTRUCTION_SCORE) {
        this.invalidateVision();
        return;
      }
      this.unresolvedAt = null;
      this.suspend({ s: 'needs-correction', candidates: r.candidates });
      return;
    }

    this.unresolvedAt = null;
    if (r.moves.some((m) => m.promotion)) {
      // La cámara solo ve el color: la pieza promovida la elige siempre el usuario (dama por defecto).
      if (cur === 'promotion' && sameLine(this._state.s === 'promotion' ? this._state.moves : [], r.moves)) return;
      this.suspend({ s: 'promotion', moves: r.moves });
      return;
    }
    await this.commit(r.moves);
  }

  /** Jugadas elegidas por el usuario (corrección, promoción o jugadas que la cámara no entendió). */
  async applyCorrection(moves: UciMove[]): Promise<void> {
    const cur = this._state.s;
    if (cur !== 'needs-correction' && cur !== 'unresolved' && cur !== 'promotion') return;
    await this.commit(moves);
  }

  /** Deshace la última jugada con la pila de chess.js (conserva el historial de repeticiones). */
  undo(): void {
    if (!this.chess.undo()) return;
    this.cancelEngine();
    this.resume = null;
    this.unresolvedAt = null;
    // Sin tablero a la vista no se aconseja: se reanuda al volver a verlo.
    if (this.lostAt !== null || this._state.s === 'board-lost') {
      if (this._state.s !== 'board-lost') this.set({ s: 'board-lost' });
      return;
    }
    if (this.confirmationRequired) {
      this.proposeConfirmation(true);
      return;
    }
    void this.afterPositionChange();
  }

  /** Cambia el color asistido sin tocar la partida (posición, historial y orientación). */
  async changePlayer(color: Color): Promise<void> {
    this.player = color;
    const cur = this._state.s;
    if (cur === 'waiting-start' || cur === 'game-over') return;
    this.cancelEngine();
    if (SUSPENDED.has(cur)) {
      this.resume = null; // al volver se recalcula de quién es el turno
      return;
    }
    await this.afterPositionChange();
  }

  /** La cámara se interrumpió (o se reconectó): pudieron jugarse jugadas sin verlas. */
  interrupt(): void {
    if (!this._orientation || this._state.s === 'game-over') return;
    this.confirmationRequired = true;
    this.lostAt ??= this.now();
    this.cancelEngine();
    this.resume = null;
    if (this._state.s !== 'board-lost') this.set({ s: 'board-lost' });
  }

  /**
   * El tablero se ve pero no se puede leer o ninguna jugada lo explica: se quita el consejo.
   * Tras UNRESOLVED_MS seguidos el estado pasa a `correctable` (la interfaz ofrece corregir).
   */
  invalidateVision(): void {
    const cur = this._state.s;
    if (!this._orientation || cur === 'game-over' || cur === 'confirm-position'
      || cur === 'needs-correction' || cur === 'promotion') return;
    if (cur === 'board-lost') {
      // El tablero vuelve a verse pero no se entiende (mano encima, pieza tirada).
      if (this.confirmationRequired) return; // la siguiente rejilla legible pide confirmar
      if (this.lostAt !== null && this.now() - this.lostAt > CONTINUITY_MS) {
        this.confirmationRequired = true; // pérdida larga: hay que confirmar la posición
        return;
      }
      this.lostAt = null; // pérdida breve: sin resolver, como cualquier otra lectura no explicada
    }
    this.unresolvedAt ??= this.now();
    const correctable = this.now() - this.unresolvedAt >= UNRESOLVED_MS;
    if (this._state.s === 'unresolved' && this._state.correctable === correctable) return;
    this.suspend({ s: 'unresolved', correctable });
  }

  /**
   * El usuario confirma la posición tras perder la continuidad: `moves` jugadas desde la posición
   * conocida y, si hace falta, el turno. Se rechaza (false) si contradice lo que ve la cámara.
   */
  async confirmPosition(moves: UciMove[], turn?: Color): Promise<boolean> {
    if (this._state.s !== 'confirm-position' || !this.observed) return false;
    let applied = 0;
    const rollback = () => {
      for (; applied > 0; applied--) this.chess.undo();
    };
    try {
      for (const m of moves) {
        applyUci(this.chess, m);
        applied++;
      }
      if (turn && turn !== this.chess.turn()) {
        this.chess.setTurn(turn); // jugada nula: se puede deshacer
        applied++;
      }
    } catch {
      rollback();
      return false;
    }
    const cells = expectedCells(this.chess.fen());
    if (this.observed.some((c, i) => c.confidence >= CONFIRM_CONFIDENCE && cells[i] !== c.cell)) {
      rollback();
      return false;
    }
    this.confirmationRequired = false;
    this.unresolvedAt = null;
    this.cancelEngine();
    this.resume = null;
    await this.afterPositionChange();
    return true;
  }

  reset(): void {
    this.cancelEngine();
    this.resume = null;
    this.chess = new Chess(START_FEN);
    this.lostAt = this.unresolvedAt = null;
    this.confirmationRequired = false;
    this.observed = null;
    this._orientation = null;
    this.set({ s: 'waiting-start' });
  }

  /** Propone las jugadas que explican la observación y el turno resultante para que el usuario lo confirme. */
  private proposeConfirmation(force: boolean): void {
    if (!this.observed) {
      this.set({ s: 'board-lost' });
      return;
    }
    const r = inferMove(this.chess.fen(), this.observed);
    const moves = r.kind === 'moves' ? r.moves : [];
    const next = new Chess(this.chess.fen());
    for (const m of moves) applyUci(next, m);
    const st = this._state;
    if (!force && st.s === 'confirm-position' && st.turn === next.turn() && sameLine(st.moves, moves)) return;
    this.cancelEngine();
    this.resume = null;
    this.set({ s: 'confirm-position', turn: next.turn(), moves });
  }

  /** Comprueba toda la secuencia sin tocar el historial de la partida. */
  canApplyLine(moves: UciMove[]): boolean {
    const next = new Chess(this.chess.fen());
    try {
      for (const m of moves) applyUci(next, m);
    } catch {
      return false;
    }
    return true;
  }

  private async commit(moves: UciMove[]): Promise<void> {
    if (!this.canApplyLine(moves)) return;
    this.cancelEngine();
    this.resume = null;
    this.unresolvedAt = null;
    for (const m of moves) applyUci(this.chess, m);
    await this.afterPositionChange();
  }

  private async afterPositionChange(): Promise<void> {
    const c = this.chess;
    if (c.isCheckmate()) this.set({ s: 'game-over', result: 'checkmate' });
    else if (c.isStalemate()) this.set({ s: 'game-over', result: 'stalemate' });
    else if (c.isDraw()) this.set({ s: 'game-over', result: 'draw' });
    else if (c.turn() === this.player) await this.requestEngine();
    else this.set({ s: 'opponent-turn' });
  }

  private async requestEngine(): Promise<void> {
    const t = ++this.token;
    this.engineFailed = false;
    this.set({ s: 'thinking' });
    try {
      const best = await this.engine.bestMove(this.chess.fen(), this.movetimeMs);
      if (t === this.token) this.set({ s: 'your-turn', best });
    } catch {
      if (t === this.token) this.engineFailed = true; // se reintenta con la siguiente observación sin cambios
    }
  }

  /** Invalida y detiene cualquier llamada al motor en curso. */
  private cancelEngine(): void {
    if (this._state.s === 'thinking') this.engine.stop();
    this.token++;
  }

  /** Pasa a `next`; desde un estado normal recuerda el actual para poder volver. */
  private suspend(next: SessionState): void {
    if (!SUSPENDED.has(this._state.s)) this.resume = this._state;
    this.cancelEngine();
    this.set(next);
  }

  private async restore(): Promise<void> {
    const back = this.resume;
    this.resume = null;
    if (!back) await this.afterPositionChange();
    else if (back.s === 'thinking') await this.requestEngine();
    else this.set(back);
  }

  private set(s: SessionState): void {
    this._state = s;
    for (const cb of this.listeners) cb(s);
  }
}
