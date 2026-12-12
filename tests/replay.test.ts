/// <reference types="node" />
import { describe, it, expect, beforeAll, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { existsSync, readFileSync } from 'node:fs';
import { Readable } from 'node:stream';
import { Chess } from 'chess.js';
import { loadCv } from '../src/vision/cv';
import { replayFrames, extractFrames, parsePgnMoves, readRawFrames } from '../tools/replay';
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

describe('replayFrames usa el bucle de la app (I3)', () => {
  it('usa 30 fotogramas por segundo por defecto', async () => {
    const r = await replayFrames((async function* () {})(), PGN, { mode: 'physical', player: 'w' });
    expect(r.fps).toBe(30);
  });

  it('pasa por la comprobación de ángulo de producción: una vista aplastada no registra jugadas', async () => {
    const { fens } = parsePgnMoves(PGN);
    // Fotogramas aplastados verticalmente a un 30 %: filas ilegibles (ver angleOk).
    async function* squashed() {
      for await (const f of positionSequence(fens.slice(0, 3))) {
        const h = Math.round(f.height * 0.3);
        const data = new Uint8ClampedArray(f.width * f.height * 4).fill(128);
        for (let y = 0; y < h; y++) {
          const src = Math.min(f.height - 1, Math.round(y / 0.3)) * f.width * 4;
          data.set(f.data.subarray(src, src + f.width * 4), (y + Math.round((f.height - h) / 2)) * f.width * 4);
        }
        yield { width: f.width, height: f.height, data };
      }
    }
    const r = await replayFrames(squashed(), PGN, { mode: 'screen', player: 'w', maxPlies: 2 });
    expect(r.acceptedWrong).toBe(0);
    expect(r.correct).toBe(0);
  }, 120_000);
});

describe('readRawFrames: errores del decodificador (Minor 4)', () => {
  const W = 2, H = 1, BYTES = W * H * 4;
  function fakeProcess(chunks: Buffer[], exit: { code?: number | null; signal?: string | null; error?: Error; stderr?: string }) {
    const proc = new EventEmitter() as EventEmitter & { stdout: Readable; stderr: EventEmitter; kill: () => void };
    proc.stdout = Readable.from(exit.error ? [] : chunks);
    proc.stderr = new EventEmitter();
    proc.kill = vi.fn();
    proc.stdout.on('end', () => setImmediate(() => {
      if (exit.stderr) proc.stderr.emit('data', exit.stderr);
      if (exit.error) proc.emit('error', exit.error);
      else proc.emit('close', exit.code ?? null, exit.signal ?? null);
    }));
    return proc;
  }
  const collect = async (p: ReturnType<typeof fakeProcess>) => {
    const out = [];
    for await (const f of readRawFrames(p, W, H)) out.push(f);
    return out;
  };

  it('lee los fotogramas completos de una salida correcta', async () => {
    const frames = await collect(fakeProcess([Buffer.alloc(BYTES, 1), Buffer.alloc(BYTES, 2)], { code: 0 }));
    expect(frames).toHaveLength(2);
    expect(frames[1].data[0]).toBe(2);
  });

  it('un código de salida distinto de 0 sin nada en stderr es un error, no el final del vídeo', async () => {
    await expect(collect(fakeProcess([Buffer.alloc(BYTES)], { code: 1 }))).rejects.toThrow(/código 1.*sin mensaje/);
  });

  it('terminar por una señal es un error', async () => {
    await expect(collect(fakeProcess([], { code: null, signal: 'SIGKILL' }))).rejects.toThrow(/SIGKILL/);
  });

  it('un fallo al arrancar ffmpeg es un error', async () => {
    await expect(collect(fakeProcess([], { error: new Error('spawn ffmpeg ENOENT') }))).rejects.toThrow(/ENOENT/);
  });

  it('un fotograma incompleto al final es un error (grabación truncada)', async () => {
    await expect(collect(fakeProcess([Buffer.alloc(BYTES + 3)], { code: 0 }))).rejects.toThrow(/incompleto/);
  });
});
