import { Chess } from 'chess.js';
import type { Color, Engine, GridObservation, Observation, Orientation, UciMove } from '../types';
import { START_FEN, detectStartOrientation, expectedCells, gridToBoard } from './boardGeometry';
import { inferMove } from './inferMove';

export type SessionState =
  | { s: 'waiting-start' }
  | { s: 'board-lost' }
  | { s: 'opponent-turn' }
  | { s: 'thinking' }
  | { s: 'your-turn'; best: UciMove }
  | { s: 'needs-correction'; candidates: UciMove[][] }
  | { s: 'game-over'; result: 'checkmate' | 'stalemate' | 'draw' };

/** Un resultado ambiguo cuyo mejor candidato deja más desacuerdo que esto es una obstrucción (p. ej. una mano), no una jugada. */
const OBSTRUCTION_SCORE = 4;

function applyUci(chess: Chess, m: UciMove): void {
  chess.move({ from: m.from, to: m.to, promotion: m.promotion });
}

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
  private history: string[] = []; // fens anteriores, para undo
  private _state: SessionState = { s: 'waiting-start' };
  private _orientation: Orientation | null = null;
  /** Estado al que volver cuando se pierde el tablero o se espera una corrección. */
  private resume: SessionState | null = null;
  /** Se incrementa en cada cambio que invalida una llamada al motor en curso. */
  private token = 0;
  private engineFailed = false;
  private listeners: ((s: SessionState) => void)[] = [];

  constructor(
    private readonly player: Color,
    private readonly engine: Engine,
    private readonly movetimeMs = 1500,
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
      this.history = [];
      await this.afterPositionChange();
      return;
    }

    if (!grid) {
      if (cur === 'board-lost') return;
      if (cur === 'needs-correction') {
        this.set({ s: 'board-lost' }); // conserva `resume`
        return;
      }
      this.suspend({ s: 'board-lost' });
      return;
    }

    const obs = gridToBoard(grid, this._orientation!);
    const r = inferMove(this.chess.fen(), obs);

    if (r.kind === 'nochange') {
      if (cur === 'board-lost' || cur === 'needs-correction') await this.restore();
      else if (cur === 'thinking' && this.engineFailed) await this.requestEngine();
      return;
    }

    if (r.kind === 'ambiguous') {
      if (r.candidates.length === 0 || bestCandidateScore(this.chess.fen(), r.candidates, obs) > OBSTRUCTION_SCORE) return;
      if (cur !== 'needs-correction' && cur !== 'board-lost') this.suspend({ s: 'needs-correction', candidates: r.candidates });
      else this.set({ s: 'needs-correction', candidates: r.candidates });
      return;
    }

    await this.commit(r.moves);
  }

  async applyCorrection(moves: UciMove[]): Promise<void> {
    if (this._state.s !== 'needs-correction') return;
    await this.commit(moves);
  }

  undo(): void {
    const prev = this.history.pop();
    if (prev === undefined) return;
    this.cancelEngine();
    this.resume = null;
    this.chess = new Chess(prev);
    void this.afterPositionChange();
  }

  reset(): void {
    this.cancelEngine();
    this.resume = null;
    this.chess = new Chess(START_FEN);
    this.history = [];
    this._orientation = null;
    this.set({ s: 'waiting-start' });
  }

  /** Aplica jugadas sobre la posición actual (si todas son legales) y continúa. */
  private async commit(moves: UciMove[]): Promise<void> {
    const next = new Chess(this.chess.fen());
    try {
      for (const m of moves) applyUci(next, m);
    } catch {
      return; // jugada ilegal: se ignora
    }
    this.cancelEngine();
    this.resume = null;
    for (const m of moves) {
      this.history.push(this.chess.fen());
      applyUci(this.chess, m);
    }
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

  /** Pasa a `next` recordando el estado actual para poder volver. */
  private suspend(next: SessionState): void {
    this.resume = this._state;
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
