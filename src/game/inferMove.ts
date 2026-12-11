import { Chess, type Square } from 'chess.js';
import type { Cell, Observation, UciMove } from '../types';
import { expectedCells, squareIdx, squareName } from './boardGeometry';

export type InferResult =
  | { kind: 'moves'; moves: UciMove[]; score: number } // 1 o 2 jugadas, en orden
  | { kind: 'ambiguous'; candidates: UciMove[][] } // pedir corrección
  | { kind: 'nochange' };

const ACCEPT = 0.5;
const MARGIN = 1.5;
/** Una jugada cambia como máximo 4 casillas (enroque): si tras la 1.ª quedan más discrepancias fiables, la 2.ª no puede explicarlas. */
const MAX_DELTA_SQUARES = 4;
const RELIABLE = 0.3;

interface Candidate { moves: UciMove[]; score: number }

function mismatch(expected: Cell[], obs: Observation): number {
  let s = 0;
  for (let i = 0; i < 64; i++) if (expected[i] !== obs[i].cell) s += obs[i].confidence;
  return s;
}

interface VerboseMove { from: string; to: string; color: 'w' | 'b'; flags: string; promotion?: string }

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

function reliableMismatches(expected: Cell[], obs: Observation): number {
  let n = 0;
  for (let i = 0; i < 64; i++) if (expected[i] !== obs[i].cell && obs[i].confidence >= RELIABLE) n++;
  return n;
}

/**
 * Jugadas legales de la 2.ª jugada. Generarlas en modo verbose es lo más caro de chess.js,
 * así que solo se piden las de piezas del bando que mueve situadas en una casilla discrepante
 * (la casilla de origen de una jugada siempre cambia a vacía).
 */
function legalMovesFrom(chess: Chess, expected: Cell[], obs: Observation): VerboseMove[] {
  const mover: Cell = chess.turn() === 'w' ? 'light' : 'dark';
  const out: VerboseMove[] = [];
  for (let i = 0; i < 64; i++) {
    if (expected[i] !== mover || obs[i].cell === mover || obs[i].confidence <= 0) continue;
    const square = squareName(i) as Square;
    for (const m of chess.moves({ square, verbose: true }) as VerboseMove[]) {
      if (!m.promotion || m.promotion === 'q') out.push(m);
    }
  }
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

  for (const m1 of firsts) {
    const u1 = apply(cells, m1);
    if (reliableMismatches(cells, obs) <= MAX_DELTA_SQUARES) {
      chess.move(m1);
      for (const m2 of legalMovesFrom(chess, cells, obs)) {
        const u2 = apply(cells, m2);
        two.push({ moves: [toUci(m1), toUci(m2)], score: mismatch(cells, obs) });
        revert(cells, u2);
      }
      chess.undo();
    }
    revert(cells, u1);
  }
  const r2 = decide(two);
  if (r2) return r2;

  const best = [...one, ...two].sort((a, b) => a.score - b.score).slice(0, 3);
  return { kind: 'ambiguous', candidates: best.map((c) => c.moves) };
}
