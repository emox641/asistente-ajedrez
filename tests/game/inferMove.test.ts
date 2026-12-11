import { describe, expect, it } from 'vitest';
import { Chess } from 'chess.js';
import { inferMove, inferMoveUnpruned } from '../../src/game/inferMove';
import { START_FEN, expectedCells, squareIdx } from '../../src/game/boardGeometry';
import type { Observation } from '../../src/types';

function obsFromFen(fen: string, confidence = 0.9): Observation {
  return expectedCells(fen).map((cell) => ({ cell, confidence }));
}

function play(fen: string, ...ucis: string[]): string {
  const c = new Chess(fen);
  for (const u of ucis) {
    c.move({ from: u.slice(0, 2), to: u.slice(2, 4), promotion: u[4] });
  }
  return c.fen();
}

const MIDGAME = 'r3k2r/p1ppqpb1/bn2pnp1/3PN3/1p2P3/2N2Q1p/PPPBBPPP/R3K2R w KQkq - 0 1';

describe('inferMove', () => {
  it('detecta e2e4 desde el inicio', () => {
    const r = inferMove(START_FEN, obsFromFen(play(START_FEN, 'e2e4')));
    expect(r).toMatchObject({ kind: 'moves', moves: [{ from: 'e2', to: 'e4' }] });
  });

  it('detecta una captura (d5 pasa de dark a light)', () => {
    const fen = 'rnbqkbnr/ppp1pppp/8/3p4/4P3/8/PPPP1PPP/RNBQKBNR w KQkq d6 0 2';
    const r = inferMove(fen, obsFromFen(play(fen, 'e4d5')));
    expect(r).toMatchObject({ kind: 'moves', moves: [{ from: 'e4', to: 'd5' }] });
  });

  it('detecta el enroque corto blanco', () => {
    const fen = 'r3k2r/pppppppp/8/8/8/8/PPPPPPPP/R3K2R w KQkq - 0 1';
    const r = inferMove(fen, obsFromFen(play(fen, 'e1g1')));
    expect(r).toMatchObject({ kind: 'moves', moves: [{ from: 'e1', to: 'g1' }] });
  });

  it('detecta la captura al paso', () => {
    const fen = 'rnbqkbnr/ppp1p1pp/8/3pPp2/8/8/PPPP1PPP/RNBQKBNR w KQkq f6 0 3';
    const r = inferMove(fen, obsFromFen(play(fen, 'e5f6')));
    expect(r).toMatchObject({ kind: 'moves', moves: [{ from: 'e5', to: 'f6' }] });
  });

  it('detecta la promoción a dama', () => {
    const fen = '8/4P1k1/8/8/8/8/8/4K3 w - - 0 1';
    const r = inferMove(fen, obsFromFen(play(fen, 'e7e8q')));
    expect(r).toMatchObject({ kind: 'moves', moves: [{ from: 'e7', to: 'e8', promotion: 'q' }] });
  });

  it('observación idéntica al FEN: nochange', () => {
    expect(inferMove(START_FEN, obsFromFen(START_FEN))).toEqual({ kind: 'nochange' });
  });

  it('dos jugadas juntas en orden', () => {
    const r = inferMove(START_FEN, obsFromFen(play(START_FEN, 'e2e4', 'e7e5')));
    expect(r.kind).toBe('moves');
    if (r.kind === 'moves') {
      expect(r.moves).toEqual([
        { from: 'e2', to: 'e4' },
        { from: 'e7', to: 'e5' },
      ]);
    }
  });

  it('tolera una casilla errónea con confianza baja', () => {
    const obs = obsFromFen(play(START_FEN, 'e2e4'));
    const i = squareIdx('a5');
    obs[i] = { cell: 'dark', confidence: 0.2 };
    const r = inferMove(START_FEN, obs);
    expect(r).toMatchObject({ kind: 'moves', moves: [{ from: 'e2', to: 'e4' }] });
  });

  it('ambigua: dos jugadas explican el destino y el origen tiene confianza baja', () => {
    // f3 ocupada por blanca; f2 y g1 (orígenes de f2f3 y g1f3) con confianza 0.1
    const obs = obsFromFen(START_FEN);
    obs[squareIdx('f3')] = { cell: 'light', confidence: 0.9 };
    obs[squareIdx('f2')] = { cell: 'light', confidence: 0.1 };
    obs[squareIdx('g1')] = { cell: 'light', confidence: 0.1 };
    const r = inferMove(START_FEN, obs);
    expect(r.kind).toBe('ambiguous');
  });

  it('basura (12 casillas cambiadas): ambiguous, nunca moves', () => {
    const obs = obsFromFen(START_FEN);
    for (const sq of ['a1', 'b1', 'c1', 'd1', 'a2', 'b2', 'c2', 'd2', 'a7', 'b7', 'c7', 'd7']) {
      const i = squareIdx(sq);
      obs[i] = { cell: 'empty', confidence: 0.9 };
    }
    const r = inferMove(START_FEN, obs);
    expect(r.kind).toBe('ambiguous');
    if (r.kind === 'ambiguous') expect(r.candidates.length).toBeGreaterThan(0);
  });

  it('búsqueda de 2 jugadas en medio juego < 150 ms', () => {
    const obs = obsFromFen(play(MIDGAME, 'e5g6', 'f7g6'));
    const t0 = performance.now();
    const r = inferMove(MIDGAME, obs);
    const ms = performance.now() - t0;
    console.log(`2-ply midgame: ${ms.toFixed(1)} ms`);
    expect(r.kind).toBe('moves');
    expect(ms).toBeLessThan(150);
  });

  it('poda segura: una cota inferior no elimina rivales dentro del margen (ambigua)', () => {
    const obs = obsFromFen(play(START_FEN, 'e2e4', 'g8f6'));
    obs[squareIdx('g8')] = { cell: 'dark', confidence: 0.1 };
    obs[squareIdx('f7')] = { cell: 'empty', confidence: 0.1 };
    expect(inferMove(START_FEN, obs).kind).toBe('ambiguous');
  });

  it('poda segura: acepta a2a3 + e8g8 con una casilla de ruido (d4, 0.4)', () => {
    const fen = 'r3k2r/pppppppp/8/8/8/8/PPPPPPPP/R3K2R w KQkq - 0 1';
    const obs = obsFromFen(play(fen, 'a2a3', 'e8g8'));
    obs[squareIdx('d4')] = { cell: 'light', confidence: 0.4 };
    const r = inferMove(fen, obs);
    expect(r.kind).toBe('moves');
    if (r.kind === 'moves') {
      expect(r.moves).toEqual([
        { from: 'a2', to: 'a3' },
        { from: 'e8', to: 'g8' },
      ]);
    }
  });

  it('con poda y sin poda coinciden en observaciones ruidosas', () => {
    let seed = 12345;
    const rnd = () => {
      seed = (seed * 1664525 + 1013904223) % 4294967296;
      return seed / 4294967296;
    };
    const bases: Array<[string, string[]]> = [
      [START_FEN, ['e2e4', 'e7e5']],
      [START_FEN, ['e2e4', 'g8f6']],
      [MIDGAME, ['e5g6', 'f7g6']],
      [MIDGAME, ['e1g1', 'e8c8']],
    ];
    for (const [fen, mv] of bases) {
      for (let k = 0; k < 3; k++) {
        const obs = obsFromFen(play(fen, ...mv), 0.5 + rnd() * 0.5);
        const n = 1 + Math.floor(rnd() * 3);
        for (let j = 0; j < n; j++) {
          const i = Math.floor(rnd() * 64);
          const all = ['empty', 'light', 'dark'] as const;
          obs[i] = { cell: all[Math.floor(rnd() * 3)], confidence: rnd() * 0.5 };
        }
        const a = inferMove(fen, obs);
        const b = inferMoveUnpruned(fen, obs);
        expect(a.kind).toBe(b.kind);
        if (a.kind === 'moves' && b.kind === 'moves') expect(a.moves).toEqual(b.moves);
      }
    }
  }, 120_000);
});
