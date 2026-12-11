import { Chess, type Square } from 'chess.js';
import type { Cell, Observation, UciMove } from '../types';
import { expectedCells, squareIdx, squareName } from './boardGeometry';

export type InferResult =
  | { kind: 'moves'; moves: UciMove[]; score: number } // 1 o 2 jugadas, en orden
  | { kind: 'ambiguous'; candidates: UciMove[][] } // pedir corrección
  | { kind: 'nochange' };

const ACCEPT = 0.5;
const MARGIN = 1.5;
/** Una secuencia con cota inferior de puntuación mayor que esto nunca puede ganar ni empatar con un ganador aceptable. */
const EPS = 1e-9;

interface Candidate { moves: UciMove[]; score: number }

function mismatch(expected: Cell[], obs: Observation): number {
  let s = 0;
  for (let i = 0; i < 64; i++) if (expected[i] !== obs[i].cell) s += obs[i].confidence;
  return s;
}

interface VerboseMove { from: string; to: string; color: 'w' | 'b'; piece: string; flags: string; promotion?: string }

/** Casillas que cambian con una jugada y su nuevo valor (incluye torre del enroque y peón al paso). */
function delta(m: VerboseMove): [number, Cell][] {
  const from = squareIdx(m.from);
  const to = squareIdx(m.to);
  const rank = Math.floor(from / 8) * 8;
  const out: [number, Cell][] = [
    [from, 'empty'],
    [to, m.color === 'w' ? 'light' : 'dark'],
  ];
  if (m.flags.includes('k')) out.push([rank + 7, 'empty'], [rank + 5, m.color === 'w' ? 'light' : 'dark']);
  if (m.flags.includes('q')) out.push([rank + 0, 'empty'], [rank + 3, m.color === 'w' ? 'light' : 'dark']);
  if (m.flags.includes('e')) out.push([rank + (to % 8), 'empty']);
  return out;
}

/** Aplica la jugada sobre `cells` y devuelve cómo deshacerla. */
function apply(cells: Cell[], m: VerboseMove): [number, Cell][] {
  const undo: [number, Cell][] = [];
  for (const [i, c] of delta(m)) {
    undo.push([i, cells[i]]);
    cells[i] = c;
  }
  return undo;
}

function revert(cells: Cell[], undo: [number, Cell][]): void {
  for (let k = undo.length - 1; k >= 0; k--) cells[undo[k][0]] = undo[k][1];
}

/** Confianzas de las casillas discrepantes, de mayor a menor. */
function residual(expected: Cell[], obs: Observation): number[] {
  const r: number[] = [];
  for (let i = 0; i < 64; i++) if (expected[i] !== obs[i].cell) r.push(obs[i].confidence);
  return r.sort((x, y) => y - x);
}

/** Suma de las confianzas residuales menos las `k` mayores: lo mínimo que quedará mal si una jugada corrige a lo sumo `k` casillas. */
function lowerBound(res: number[], k: number): number {
  let s = 0;
  for (let i = k; i < res.length; i++) s += res[i];
  return s;
}

/**
 * Segundas jugadas legales con poda segura. Generarlas en modo verbose es lo más caro de chess.js,
 * así que se omite el origen `i` solo si una cota inferior demuestra que ninguna jugada desde él
 * puede quedar a menos de MARGIN del mejor resultado aceptable (`limit` = min(mejor, ACCEPT) + MARGIN). Una jugada cambia como máximo 4
 * casillas (enroque); si su origen ya coincide con lo observado (no está en el residual) solo
 * puede corregir 3 del residual y además introduce una discrepancia de `confidence` en el origen.
 */
function secondMoves(chess: Chess, m1: VerboseMove, expected: Cell[], obs: Observation, res: number[], limit: number): VerboseMove[] {
  const mover: Cell = m1.color === 'w' ? 'dark' : 'light';
  const origins: Square[] = [];
  for (let i = 0; i < 64; i++) {
    if (expected[i] !== mover) continue;
    const square = squareName(i) as Square;
    // Tipo de pieza tras m1 sin ejecutarla: solo cambia la pieza movida.
    const type = square === m1.to ? (m1.promotion ?? m1.piece) : chess.get(square)?.type;
    // Casillas que puede cambiar una jugada de esta pieza: rey en su casilla inicial 4 (enroque),
    // peón 3 solo si m1 fue un avance doble (captura al paso), resto 2.
    const d =
      type === 'k' && (square === 'e1' || square === 'e8') ? 4 : type === 'p' && m1.flags.includes('b') ? 3 : 2;
    const lb = obs[i].cell === mover ? lowerBound(res, d - 1) + obs[i].confidence : lowerBound(res, d);
    if (lb <= limit) origins.push(square);
  }
  if (origins.length === 0) return [];
  const out: VerboseMove[] = [];
  chess.move(m1);
  for (const square of origins) {
    for (const m of chess.moves({ square, verbose: true }) as VerboseMove[]) {
      if (!m.promotion || m.promotion === 'q') out.push(m);
    }
  }
  chess.undo();
  return out;
}

/** Jugadas legales; de las promociones solo la de dama. */
function legalMoves(chess: Chess) {
  return (chess.moves({ verbose: true }) as VerboseMove[]).filter((m) => !m.promotion || m.promotion === 'q');
}

function toUci(m: VerboseMove): UciMove {
  const u: UciMove = { from: m.from, to: m.to };
  if (m.promotion) u.promotion = m.promotion as UciMove['promotion'];
  return u;
}

function decide(cands: Candidate[]): InferResult | null {
  cands.sort((a, b) => a.score - b.score);
  const best = cands[0];
  if (!best || best.score > ACCEPT) return null;
  const close = cands.filter((c) => c.score - best.score < MARGIN);
  if (close.length === 1) return { kind: 'moves', moves: best.moves, score: best.score };
  return { kind: 'ambiguous', candidates: close.map((c) => c.moves) };
}

export function inferMove(fen: string, obs: Observation): InferResult {
  return infer(fen, obs, true);
}

/** Referencia sin podas (solo para pruebas): debe coincidir en `kind` con `inferMove`. */
export function inferMoveUnpruned(fen: string, obs: Observation): InferResult {
  return infer(fen, obs, false);
}

function infer(fen: string, obs: Observation, prune: boolean): InferResult {
  if (mismatch(expectedCells(fen), obs) <= ACCEPT) return { kind: 'nochange' };

  const chess = new Chess(fen);
  const one: Candidate[] = [];
  const two: Candidate[] = [];
  const firsts = legalMoves(chess);
  const cells = expectedCells(fen);
  for (const m1 of firsts) {
    const u1 = apply(cells, m1);
    one.push({ moves: [toUci(m1)], score: mismatch(cells, obs) });
    revert(cells, u1);
  }
  const r1 = decide(one);
  if (r1) return r1;

  // Se exploran primero las 1.as jugadas con menor cota: así el mejor se conoce pronto y poda más.
  const order = firsts.map((m1) => {
    const u1 = apply(cells, m1);
    const res = residual(cells, obs);
    revert(cells, u1);
    return { m1, res, lb: lowerBound(res, 4) };
  });
  if (prune) order.sort((x, y) => x.lb - y.lb);
  let bestTwo = Infinity;
  for (const { m1, res, lb } of order) {
    const limit = Math.min(bestTwo, ACCEPT) + MARGIN + EPS;
    if (prune && lb > limit) continue;
    const u1 = apply(cells, m1);
    const seconds = prune
      ? secondMoves(chess, m1, cells, obs, res, limit)
      : (chess.move(m1), legalMoves(chess));
    for (const m2 of seconds) {
      const u2 = apply(cells, m2);
      const score = mismatch(cells, obs);
      two.push({ moves: [toUci(m1), toUci(m2)], score });
      if (score < bestTwo) bestTwo = score;
      revert(cells, u2);
    }
    if (!prune) chess.undo();
    revert(cells, u1);
  }
  const r2 = decide(two);
  if (r2) return r2;

  const best = [...one, ...two].sort((a, b) => a.score - b.score).slice(0, 3);
  return { kind: 'ambiguous', candidates: best.map((c) => c.moves) };
}
