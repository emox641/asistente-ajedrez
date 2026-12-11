// @vitest-environment node
import { afterEach, expect, it, vi } from 'vitest';
import { StockfishEngine } from '../../src/engine/StockfishEngine';

const fen = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';

function setup(isolated = false, cores = 8) {
  vi.stubGlobal('crossOriginIsolated', isolated);
  vi.stubGlobal('navigator', { hardwareConcurrency: cores });
  const commands: string[] = [];
  const worker = {
    onmessage: null as ((event: { data: string }) => void) | null,
    onerror: null as ((event: { message: string }) => void) | null,
    postMessage(command: string) { commands.push(command); },
    terminate: vi.fn(),
  };
  const workerFactory = vi.fn((_url: string) => worker as unknown as Worker);
  const engine = new StockfishEngine({ workerFactory });
  const emit = (data: string) => worker.onmessage?.({ data });
  const init = engine.init();
  return { workerFactory, engine, commands, emit, init, worker };
}

afterEach(() => vi.unstubAllGlobals());

it.each([
  [true, 16, 4], [true, 4, 3], [true, 1, 1], [false, 8, 0],
] as const)('initializes the full engine (isolated=%s, cores=%s)', async (isolated, cores, threads) => {
  const { workerFactory, commands, emit, init } = setup(isolated, cores);
  expect(workerFactory).toHaveBeenCalledWith(isolated ? '/engine/stockfish-19.js' : '/engine/stockfish-19-single.js');
  expect(commands).toEqual(['uci']);
  emit('uciok');
  expect(commands).toEqual(['uci', ...(threads ? ['setoption name Threads value ' + threads] : []),
    'setoption name Hash value 64', 'isready']);
  const ready = vi.fn();
  void init.then(ready);
  await Promise.resolve();
  expect(ready).not.toHaveBeenCalled();
  emit('readyok');
  await init;
});

async function initialized() {
  const state = setup();
  state.emit('uciok');
  state.emit('readyok');
  await state.init;
  return state;
}

it('drains a stopped search before starting its replacement', async () => {
  const { commands, emit, engine } = await initialized();
  const first = engine.bestMove(fen, 1500);
  expect(commands.slice(-2)).toEqual(['position fen ' + fen, 'go movetime 1500']);
  const rejected = expect(first).rejects.toThrow();
  engine.stop();
  const second = engine.bestMove(fen, 300);
  expect(commands.at(-1)).toBe('stop');
  emit('bestmove e2e4');
  expect(commands.slice(-2)).toEqual(['position fen ' + fen, 'go movetime 300']);
  emit('bestmove d2d4');
  await rejected;
  await expect(second).resolves.toEqual({ from: 'd2', to: 'd4' });
});

it('rejects a search with no move', async () => {
  const { engine, emit } = await initialized();
  const result = engine.bestMove(fen, 1500);
  emit('bestmove (none)');
  await expect(result).rejects.toThrow();
});

it('rejects a search on worker error', async () => {
  const { engine, worker } = await initialized();
  const result = engine.bestMove(fen, 1500);
  worker.onerror?.({ message: 'worker failed' });
  await expect(result).rejects.toThrow('worker failed');
});
