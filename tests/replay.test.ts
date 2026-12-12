/// <reference types="node" />
import { describe, it, expect, beforeAll } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { Chess } from 'chess.js';
import { loadCv } from '../src/vision/cv';
import { replayFrames, extractFrames, parsePgnMoves } from '../tools/replay';
import { boardPresentAt } from '../src/loop';
import { boardTopdown, boardPerspective } from './fixtures/make';
import { cellsFromFen, positionSequence } from './fixtures/sequence';

const PGN = readFileSync('testdata/partida.pgn', 'utf8');

beforeAll(async () => {
  await loadCv();
}, 60_000);

describe('testdata/partida.pgn', () => {
  it('carga y se reproduce hasta el final con chess.js', () => {
    const chess = new Chess();
    chess.loadPgn(PGN);
    const history = chess.history({ verbose: true });
    expect(history.length).toBeGreaterThanOrEqual(24);
    expect(history.length).toBeLessThanOrEqual(34);
    expect(history.some((m) => m.isKingsideCastle())).toBe(true);
    expect(history.filter((m) => m.isCapture()).length).toBeGreaterThanOrEqual(3);
    const replay = new Chess();
    for (const m of history) replay.move(m.san);
    expect(replay.fen()).toBe(chess.fen());
    expect(parsePgnMoves(PGN).moves).toHaveLength(history.length);
  });
});

describe('replayFrames (sintético, sin vídeos)', () => {
  const PLIES = 6;
  const { fens } = parsePgnMoves(PGN);

  it('verifies checker presence in both fixtures at every replay position', () => {
    for (const fen of fens) {
      const cells = cellsFromFen(fen);
      for (const render of [boardTopdown, boardPerspective]) {
        const { frame, corners } = render(cells);
        expect(boardPresentAt(frame, corners), fen).toBe(true);
      }
    }
  });

  it('pantalla (chess.com): las primeras jugadas se aceptan todas y bien', async () => {
    const r = await replayFrames(positionSequence(fens.slice(0, PLIES + 1)), PGN, { mode: 'screen', player: 'w', maxPlies: PLIES });
    expect(r.total).toBe(PLIES);
    expect(r.acceptedWrong).toBe(0);
    expect(r.correct).toBe(PLIES);
    expect(r.neverDetected).toBe(0);
    expect(r.correctionsRequested).toBe(0);
    expect(r.timing.detect.n).toBeGreaterThan(0);
  }, 120_000);

  it('tablero físico en perspectiva: sin jugadas erróneas aceptadas', async () => {
    const r = await replayFrames(positionSequence(fens.slice(0, PLIES + 1), { style: 'physical' }), PGN, {
      mode: 'physical',
      player: 'b',
      maxPlies: PLIES,
    });
    expect(r.acceptedWrong).toBe(0);
    expect(r.correct).toBe(PLIES);
  }, 120_000);

  it('pantalla: la partida entera (capturas y los dos enroques cortos)', async () => {
    const r = await replayFrames(positionSequence(fens), PGN, { mode: 'screen', player: 'w' });
    expect(r.total).toBe(32);
    expect(r.acceptedWrong).toBe(0);
    expect(r.correct).toBe(32);
    expect(r.neverDetected).toBe(0);
  }, 600_000);

  it('físico en perspectiva: la partida entera (capturas y enroques)', async () => {
    const r = await replayFrames(positionSequence(fens, { style: 'physical' }), PGN, { mode: 'physical', player: 'w' });
    expect(r.total).toBe(32);
    expect(r.acceptedWrong).toBe(0);
    expect(r.correct).toBe(32);
    expect(r.neverDetected).toBe(0);
  }, 600_000);
});

const VIDEOS = ['fisico-dia', 'fisico-luz', 'chesscom'];

describe('regresión con grabaciones reales', () => {
  for (const name of VIDEOS) {
    const path = `testdata/${name}.mov`;
    it.skipIf(!existsSync(path))(
      `${name}: ≥ 98 % correctas y 0 aceptadas erróneas`,
      async () => {
        const r = await replayFrames(extractFrames(path), PGN, {
          mode: name === 'chesscom' ? 'screen' : 'physical',
          player: 'w',
        });
        expect(r.acceptedWrong).toBe(0);
        expect(r.correct / r.total).toBeGreaterThanOrEqual(0.98);
      },
      30 * 60_000,
    );
  }
});
