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
 * puede quedar dentro del margen global (`limit` = min(mejor global, ACCEPT) + MARGIN). Una jugada cambia como máximo 4
 * casillas (enroque); si su origen ya coincide con lo observado (no está en el residual) solo
 * puede corregir 3 del residual y además introduce una discrepancia de `confidence` en el origen.
 * Las respuestas que promueven se generan solo con dama.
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

function toUci(m: VerboseMove): UciMove {
  const u: UciMove = { from: m.from, to: m.to };
  if (m.promotion) u.promotion = m.promotion as UciMove['promotion'];
  return u;
}

/**
 * Las secuencias que solo difieren en la pieza promovida en la 1.a jugada dan las mismas casillas.
 * Si la variante con dama existe se queda solo ella (dama por defecto; la corrección permite cambiarla);
 * si no, se conservan las variantes legales (empatan y la decisión será ambigua).
 */
function dropShadowedPromotions(cands: Candidate[]): Candidate[] {
  const seqKey = (ms: UciMove[]) => ms.map((m) => m.from + m.to).join(' ');
  const withQueen = new Set<string>();
  for (const c of cands) if (c.moves.length === 2 && c.moves[0].promotion === 'q') withQueen.add(seqKey(c.moves) + (c.moves[1].promotion ?? ''));
  return cands.filter(
    (c) =>
      !(c.moves.length === 2 && c.moves[0].promotion && c.moves[0].promotion !== 'q' && withQueen.has(seqKey(c.moves) + (c.moves[1].promotion ?? ''))),
  );
}

/**
 * Decisión unificada (R10) sobre "sin cambio" (puntuación `none`) y todas las hipótesis de jugadas.
 * No modifica `cands`.
 */
function decide(none: number, cands: Candidate[]): InferResult {
  const moves = [...cands].sort((a, b) => a.score - b.score);
  const all = [none, ...moves.map((c) => c.score)].sort((a, b) => a - b);
  const best = all[0];
  const runnerUp = all.length > 1 ? all[1] : Infinity;
  if (best <= ACCEPT + EPS && runnerUp - best >= MARGIN - EPS) {
    if (none === best) return { kind: 'nochange' };
    return { kind: 'moves', moves: moves[0].moves, score: moves[0].score };
  }
  if (best <= ACCEPT + EPS) {
    return { kind: 'ambiguous', candidates: moves.filter((c) => c.score <= best + MARGIN + EPS).map((c) => c.moves) };
  }
  return { kind: 'ambiguous', candidates: moves.slice(0, 3).map((c) => c.moves) };
}

/**
 * Deduce la jugada (o las dos: la propia y una respuesta rápida) que explica `obs`.
 * Se puntúan con el mismo `mismatch` "sin cambio", todas las jugadas legales (promoción solo a dama)
 * y las secuencias de 2 (con las cuatro promociones en la 1.a jugada). Se acepta la mejor solo si
 * puntúa <= ACCEPT y la segunda, sea del tipo que sea, queda al menos MARGIN por encima.
 */
export function inferMove(fen: string, obs: Observation): InferResult {
  const chess = new Chess(fen);
  const cells = expectedCells(fen);
  const none = mismatch(cells, obs);
  let best = none;
  const cands: Candidate[] = [];

  const firsts = chess.moves({ verbose: true }) as VerboseMove[];
  // "Sin cambio" y todas las de 1 jugada se puntúan exactas primero: fijan el mejor global para podar.
  for (const m1 of firsts) {
    if (m1.promotion && m1.promotion !== 'q') continue;
    const u1 = apply(cells, m1);
    const score = mismatch(cells, obs);
    revert(cells, u1);
    cands.push({ moves: [toUci(m1)], score });
    if (score < best) best = score;
  }

  // Se exploran primero las 1.as jugadas con menor cota: así el mejor se conoce pronto y poda más.
  const order = firsts.map((m1) => {
    const u1 = apply(cells, m1);
    const res = residual(cells, obs);
    revert(cells, u1);
    return { m1, res, lb: lowerBound(res, 4) };
  });
  order.sort((x, y) => x.lb - y.lb);
  for (const { m1, res, lb } of order) {
    // Una rama con cota > limit no puede ser la mejor ni quedar dentro del margen de una aceptable.
    const limit = Math.min(best, ACCEPT) + MARGIN + EPS;
    if (lb > limit) continue;
    const u1 = apply(cells, m1);
    for (const m2 of secondMoves(chess, m1, cells, obs, res, limit)) {
      const u2 = apply(cells, m2);
      const score = mismatch(cells, obs);
      revert(cells, u2);
      cands.push({ moves: [toUci(m1), toUci(m2)], score });
      if (score < best) best = score;
    }
    revert(cells, u1);
  }
  return decide(none, dropShadowedPromotions(cands));
}

/**
 * Oráculo para pruebas: enumeración exhaustiva sin podas ni deltas incrementales, con su propia
 * lógica de decisión (no comparte `decide`). Debe coincidir con `inferMove` en `kind`, `moves` y,
 * si es ambigua con la mejor hipótesis <= ACCEPT, en el conjunto de candidatos.
 */
export function inferMoveUnpruned(fen: string, obs: Observation): InferResult {
  const score = (f: string) => {
    const exp = expectedCells(f);
    let s = 0;
    for (let i = 0; i < 64; i++) if (exp[i] !== obs[i].cell) s += obs[i].confidence;
    return s;
  };
  const hyps: { moves: UciMove[]; score: number }[] = [{ moves: [], score: score(fen) }];
  const chess = new Chess(fen);
  for (const m1 of chess.moves({ verbose: true })) {
    const u1 = toUci(m1 as VerboseMove);
    chess.move(m1);
    if (!m1.promotion || m1.promotion === 'q') hyps.push({ moves: [u1], score: score(chess.fen()) });
    for (const m2 of chess.moves({ verbose: true })) {
      if (m2.promotion && m2.promotion !== 'q') continue;
      // Promoción en la 1.a jugada: la variante no-dama solo cuenta si la de dama no admite esta respuesta.
      if (m1.promotion && m1.promotion !== 'q') {
        const q = new Chess(fen);
        q.move({ from: m1.from, to: m1.to, promotion: 'q' });
        const legalWithQueen = q.moves({ verbose: true }).some(
          (r) => r.from === m2.from && r.to === m2.to && (r.promotion ?? '') === (m2.promotion ?? ''),
        );
        if (legalWithQueen) continue;
      }
      chess.move(m2);
      hyps.push({ moves: [u1, toUci(m2 as VerboseMove)], score: score(chess.fen()) });
      chess.undo();
    }
    chess.undo();
  }

  // Mejor y segunda sobre todas las hipótesis (la de índice 0 es "sin cambio").
  let bestIdx = 0;
  for (let k = 1; k < hyps.length; k++) if (hyps[k].score < hyps[bestIdx].score) bestIdx = k;
  const best = hyps[bestIdx].score;
  let second = Infinity;
  for (let k = 0; k < hyps.length; k++) if (k !== bestIdx && hyps[k].score < second) second = hyps[k].score;

  const moveHyps = hyps.slice(1).sort((a, b) => a.score - b.score);
  if (best <= 0.5 + 1e-9) {
    if (second - best >= 1.5 - 1e-9) {
      return bestIdx === 0 ? { kind: 'nochange' } : { kind: 'moves', moves: hyps[bestIdx].moves, score: best };
    }
    return { kind: 'ambiguous', candidates: moveHyps.filter((h) => h.score <= best + 1.5 + 1e-9).map((h) => h.moves) };
  }
  return { kind: 'ambiguous', candidates: moveHyps.slice(0, 3).map((h) => h.moves) };
}
