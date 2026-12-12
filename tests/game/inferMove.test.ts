import { describe, expect, it } from 'vitest';
import { Chess } from 'chess.js';
import { inferMove, inferMoveUnpruned } from '../../src/game/inferMove';
import { START_FEN, expectedCells, squareIdx } from '../../src/game/boardGeometry';
import type { Observation, UciMove } from '../../src/types';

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

const u = (s: string): UciMove => {
  const m: UciMove = { from: s.slice(0, 2), to: s.slice(2, 4) };
  if (s[4]) m.promotion = s[4] as UciMove['promotion'];
  return m;
};

/** Puntuación de una hipótesis calculada en la prueba, independiente de la implementación. */
function scoreOf(fen: string, moves: UciMove[], obs: Observation): number {
  const c = new Chess(fen);
  for (const m of moves) c.move(m);
  const exp = expectedCells(c.fen());
  let s = 0;
  for (let i = 0; i < 64; i++) if (exp[i] !== obs[i].cell) s += obs[i].confidence;
  return s;
}

const key = (seq: UciMove[]) => seq.map((m) => m.from + m.to + (m.promotion ?? '')).join(' ');
const keys = (cands: UciMove[][]) => cands.map(key).sort();

const MIDGAME = 'r3k2r/p1ppqpb1/bn2pnp1/3PN3/1p2P3/2N2Q1p/PPPBBPPP/R3K2R w KQkq - 0 1';
/** Blancas promueven en e8; el rey negro en h8 queda en jaque con dama o torre, no con alfil ni caballo. */
const PROMO = '7k/p3P3/8/8/8/8/8/K7 w - - 0 1';
/** Igual, pero con el rey negro en h3: ninguna pieza promovida lo ataca. */
const PROMO_FREE = '8/p3P3/8/8/8/7k/8/K7 w - - 0 1';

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
    // d4: ninguna respuesta negra llega ahí, así que el ruido no crea una secuencia rival.
    // (En a5 sí: [e2e4, a7a5] solo discreparía en a7 y quedaría dentro del margen, ambigua.)
    const obs = obsFromFen(play(START_FEN, 'e2e4'));
    const i = squareIdx('d4');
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
    if (r.kind === 'ambiguous') expect(keys(r.candidates)).toEqual(['f2f3', 'g1f3']);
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

  it('Nxg6 fxg6 sin ruido: Nxf7 (0.9) compite y la decisión es ambigua', () => {
    const r = inferMove(MIDGAME, obsFromFen(play(MIDGAME, 'e5g6', 'f7g6')));
    expect(r.kind).toBe('ambiguous');
    if (r.kind === 'ambiguous') expect(keys(r.candidates)).toEqual(['e5f7', 'e5g6 f7g6']);
  });

  it('búsqueda de 2 jugadas en medio juego < 150 ms', () => {
    // Qxf6 Qxf6. (Nxg6 fxg6 ya no sirve: Nxf7 solo discrepa en f7 y queda dentro del margen, ambigua.)
    const obs = obsFromFen(play(MIDGAME, 'f3f6', 'e7f6'));
    const samples = Array.from({length: 7}, () => {
      const start = performance.now();
      const r = inferMove(MIDGAME, obs);
      const elapsed = performance.now() - start;
      expect(r).toMatchObject({ kind: 'moves', moves: [u('f3f6'), u('e7f6')] });
      return elapsed;
    }).sort((a,b) => a-b);
    const ms = samples[3];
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
      [START_FEN, ['e2e4']],
      [PROMO, ['e7e8n', 'a7a6']],
    ];
    let checked = 0;
    let inMargin = 0;
    for (const [fen, mv] of bases) {
      for (let k = 0; k < 4; k++) {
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
        if (a.kind === 'ambiguous' && b.kind === 'ambiguous') {
          // Dentro del margen (mejor hipótesis <= 0.5, incluida "sin cambio") los candidatos deben coincidir.
          const best = Math.min(scoreOf(fen, [], obs), ...b.candidates.map((c) => scoreOf(fen, c, obs)));
          if (best <= 0.5) {
            expect(keys(a.candidates)).toEqual(keys(b.candidates));
            inMargin++;
          }
        }
        checked++;
      }
    }
    expect(checked).toBe(bases.length * 4);
    expect(inMargin).toBeGreaterThan(0);
  }, 180_000);

  describe('decisión unificada (R10)', () => {
    it('#1 reflejo en e4: no inventa e2e4 cuando "sin cambio" está dentro del margen', () => {
      const obs = obsFromFen(START_FEN, 1);
      obs[squareIdx('e4')] = { cell: 'light', confidence: 1 };
      obs[squareIdx('e2')] = { cell: 'light', confidence: 0.1 };
      const r = inferMove(START_FEN, obs);
      expect(r).toEqual({ kind: 'ambiguous', candidates: [[u('e2e4')]] });
      expect(inferMoveUnpruned(START_FEN, obs)).toEqual(r);
    });

    it('#2a e7 y e5 a 0.2: 1 y 2 jugadas compiten, ambigua', () => {
      const obs = obsFromFen(play(START_FEN, 'e2e4', 'e7e5'), 1);
      obs[squareIdx('e7')] = { cell: 'empty', confidence: 0.2 };
      obs[squareIdx('e5')] = { cell: 'dark', confidence: 0.2 };
      // Puntuaciones: [e2e4 e7e5] 0, [e2e4] 0.4, [e2e4 e7e6] 1.2, sin cambio 2.4.
      const r = inferMove(START_FEN, obs);
      expect(r).toEqual({
        kind: 'ambiguous',
        candidates: [[u('e2e4'), u('e7e5')], [u('e2e4')], [u('e2e4'), u('e7e6')]],
      });
      expect(inferMoveUnpruned(START_FEN, obs)).toEqual(r);
    });

    it('#2b e7 y e5 a 0.6: 1 jugada (1.2) y 2 jugadas (0) a menos de 1.5, ambigua', () => {
      const obs = obsFromFen(play(START_FEN, 'e2e4', 'e7e5'), 1);
      obs[squareIdx('e7')] = { cell: 'empty', confidence: 0.6 };
      obs[squareIdx('e5')] = { cell: 'dark', confidence: 0.6 };
      const r = inferMove(START_FEN, obs);
      expect(r).toEqual({ kind: 'ambiguous', candidates: [[u('e2e4'), u('e7e5')], [u('e2e4')]] });
      expect(inferMoveUnpruned(START_FEN, obs)).toEqual(r);
    });

    it('acepta una jugada si "sin cambio" queda fuera del margen', () => {
      // e2e4 bien visto: sin cambio puntúa 2, e2e4 0.
      const obs = obsFromFen(play(START_FEN, 'e2e4'), 1);
      expect(inferMove(START_FEN, obs)).toMatchObject({ kind: 'moves', moves: [u('e2e4')], score: 0 });
    });

    it('#10 promoción seguida de respuesta: considera las cuatro piezas en la primera jugada', () => {
      // Tras e8=D o e8=T el rey de h8 está en jaque y a7a6 es ilegal; con alfil o caballo es legal.
      const obs = obsFromFen(play(PROMO, 'e7e8n', 'a7a6'));
      const r = inferMove(PROMO, obs);
      expect(r.kind).toBe('ambiguous');
      if (r.kind === 'ambiguous') expect(keys(r.candidates)).toEqual(['e7e8b a7a6', 'e7e8n a7a6']);
      const o = inferMoveUnpruned(PROMO, obs);
      expect(o.kind).toBe('ambiguous');
      if (o.kind === 'ambiguous') expect(keys(o.candidates)).toEqual(['e7e8b a7a6', 'e7e8n a7a6']);
    });

    it('#10 si la respuesta es legal con dama, se queda la dama por defecto', () => {
      const obs = obsFromFen(play(PROMO_FREE, 'e7e8q', 'a7a6'));
      const r = inferMove(PROMO_FREE, obs);
      expect(r).toMatchObject({ kind: 'moves', moves: [u('e7e8q'), u('a7a6')] });
      expect(inferMoveUnpruned(PROMO_FREE, obs)).toEqual(r);
    });

    it('una promoción sola sigue generando solo la dama', () => {
      const obs = obsFromFen(play(PROMO_FREE, 'e7e8n'));
      expect(inferMove(PROMO_FREE, obs)).toMatchObject({ kind: 'moves', moves: [u('e7e8q')] });
    });
  });
});
