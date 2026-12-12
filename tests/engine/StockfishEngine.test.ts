// @vitest-environment node
import { afterEach, expect, it, vi } from 'vitest';
import { StockfishEngine } from '../../src/engine/StockfishEngine';
import { GuardedEngine } from '../../src/loop';

const fen = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';

function fakeWorker() {
  const commands: string[] = [];
  const worker = {
    onmessage: null as ((event: { data: string }) => void) | null,
    onerror: null as ((event: { message: string }) => void) | null,
    postMessage(command: string) { commands.push(command); },
    terminate: vi.fn(),
  };
  const emit = (data: string) => worker.onmessage?.({ data });
  return { worker, commands, emit };
}

function setup(isolated = false, cores = 8) {
  vi.stubGlobal('crossOriginIsolated', isolated);
  vi.stubGlobal('navigator', { hardwareConcurrency: cores });
  const first = fakeWorker();
  const second = fakeWorker();
  const workerFactory = vi.fn<(_url: string) => Worker>()
    .mockReturnValueOnce(first.worker as unknown as Worker)
    .mockReturnValueOnce(second.worker as unknown as Worker);
  const engine = new StockfishEngine({ workerFactory });
  const init = engine.init();
  return { ...first, second, workerFactory, engine, init };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it.each(['error', 'timeout'] as const)('falls back to single after threaded %s', async failure => {
  vi.useFakeTimers();
  const { worker, second, engine, init, workerFactory } = setup(true);
  void init.catch(() => {});
  expect(engine.build).toBeUndefined();
  if (failure === 'error') worker.onerror?.({ message: 'thread startup failed' });
  else {
    await vi.advanceTimersByTimeAsync(7999);
    expect(workerFactory).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
  }
  await Promise.resolve();
  expect(worker.terminate).toHaveBeenCalledOnce();
  expect(workerFactory.mock.calls).toEqual([['/engine/stockfish-19.js'], ['/engine/stockfish-19-single.js']]);
  expect(engine.init()).toBe(init);
  second.emit('uciok');
  expect(second.commands).toEqual(['uci', 'setoption name Hash value 64', 'isready']);
  second.emit('readyok');
  await init;
  expect(engine.build).toBe('single');
  expect(vi.getTimerCount()).toBe(0);
});

it.each(['direct', 'fallback'] as const)('waits 60000 ms for the %s single build', async path => {
  vi.useFakeTimers();
  const fallback = path === 'fallback';
  const { emit, second, engine, init } = setup(fallback);
  if (fallback) await vi.advanceTimersByTimeAsync(8000);
  const respond = fallback ? second.emit : emit;
  vi.advanceTimersByTime(60000);
  respond('uciok');
  respond('readyok');
  await init;
  expect(engine.build).toBe('single');
});

it('times out readyok after ten seconds on each build', async () => {
  vi.useFakeTimers();
  const { worker, emit, second, init } = setup(true);
  const failed = vi.fn();
  const result = init.catch(failed);
  emit('uciok');
  await vi.advanceTimersByTimeAsync(9999);
  expect(worker.terminate).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(worker.terminate).toHaveBeenCalledOnce();
  second.emit('uciok');
  await vi.advanceTimersByTimeAsync(9999);
  expect(failed).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(failed).toHaveBeenCalledOnce();
  await result;
  expect(second.worker.terminate).toHaveBeenCalledOnce();
});

it('rejects when both builds fail', async () => {
  const { worker, second, init, engine, workerFactory } = setup(true);
  const rejected = expect(init).rejects.toThrow('single failed');
  worker.onerror?.({ message: 'threaded failed' });
  await Promise.resolve();
  second.worker.onerror?.({ message: 'single failed' });
  await rejected;
  expect(second.worker.terminate).toHaveBeenCalledOnce();
  expect(workerFactory).toHaveBeenCalledTimes(2);
  expect(engine.build).toBeUndefined();
});

it('keeps the threaded build after successful startup', async () => {
  vi.useFakeTimers();
  const { emit, engine, init, workerFactory } = setup(true);
  emit('uciok');
  emit('readyok');
  await init;
  await vi.advanceTimersByTimeAsync(8001);
  expect(engine.build).toBe('threaded');
  expect(workerFactory).toHaveBeenCalledTimes(1);
});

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

it('reemplaza un motor silencioso y descarta mensajes antiguos', async () => {
  vi.useFakeTimers();
  const {worker,emit,second,engine,init} = setup();
  emit('uciok'); emit('readyok'); await init;
  const stale = worker.onmessage!;
  const failed = expect(engine.bestMove(fen,100)).rejects.toThrow();
  await vi.advanceTimersByTimeAsync(5200);
  expect(worker.terminate).toHaveBeenCalledOnce();
  await failed;
  const ready = engine.init();
  second.emit('uciok'); second.emit('readyok'); await ready;
  const move = engine.bestMove(fen,100);
  stale({data:'bestmove a2a3'});
  second.emit('bestmove e2e4');
  expect(await move).toEqual({from:'e2',to:'e4'});
});

it('GuardedEngine: un worker mudo se sustituye por uno nuevo; recuperado solo tras su saludo y la siguiente búsqueda funciona', async () => {
  vi.useFakeTimers();
  const { worker, emit, second, engine, init, workerFactory } = setup();
  emit('uciok'); emit('readyok'); await init;
  const events: string[] = [];
  const guarded = new GuardedEngine(engine, {
    onFailure: () => events.push('failure'),
    onRecovered: () => events.push('recovered'),
    onDead: () => events.push('dead'),
  });
  const stale = worker.onmessage!;
  const failed = expect(guarded.bestMove(fen, 100)).rejects.toThrow();
  await vi.advanceTimersByTimeAsync(5100); // el worker nunca contesta: ni bestmove ni nada
  await failed;
  expect(worker.terminate).toHaveBeenCalledOnce();
  expect(workerFactory).toHaveBeenCalledTimes(2);
  expect(engine.ready).toBe(false);
  expect(events).toEqual(['failure']); // aún sin saludo del nuevo worker
  stale({ data: 'readyok' });
  stale({ data: 'bestmove a2a3' });
  await Promise.resolve();
  expect(events).toEqual(['failure']);
  second.emit('uciok');
  second.emit('readyok');
  await vi.advanceTimersByTimeAsync(0);
  expect(events).toEqual(['failure', 'recovered']);
  const move = guarded.bestMove(fen, 100);
  expect(second.commands.slice(-2)).toEqual(['position fen ' + fen, 'go movetime 100']);
  stale({ data: 'bestmove h2h3' });
  second.emit('bestmove d2d4');
  await expect(move).resolves.toEqual({ from: 'd2', to: 'd4' });
});

it('GuardedEngine: un stop sin bestmove de vaciado no deja la siguiente búsqueda colgada', async () => {
  vi.useFakeTimers();
  const { emit, second, engine, init, worker } = setup();
  emit('uciok'); emit('readyok'); await init;
  const events: string[] = [];
  const guarded = new GuardedEngine(engine, { onRecovered: () => events.push('recovered'), onDead: () => events.push('dead') });
  const first = expect(guarded.bestMove(fen, 100)).rejects.toThrow();
  guarded.stop();
  await first;
  const next = expect(guarded.bestMove(fen, 100)).rejects.toThrow();
  await vi.advanceTimersByTimeAsync(5100); // el bestmove del stop nunca llega
  await next;
  expect(worker.terminate).toHaveBeenCalledOnce();
  second.emit('uciok'); second.emit('readyok');
  await vi.advanceTimersByTimeAsync(0);
  expect(events).toEqual(['recovered']);
});

it('GuardedEngine: durante la descarga una búsqueda espera sin plazo y luego se hace', async () => {
  vi.useFakeTimers();
  const { emit, commands, engine } = setup();
  const guarded = new GuardedEngine(engine, { onRecovered: vi.fn(), onDead: vi.fn() });
  const move = guarded.bestMove(fen, 100);
  await vi.advanceTimersByTimeAsync(120_000); // descarga lenta del build de un hilo
  expect(commands).toEqual(['uci']);
  emit('uciok'); emit('readyok');
  await vi.advanceTimersByTimeAsync(0);
  expect(commands.slice(-2)).toEqual(['position fen ' + fen, 'go movetime 100']);
  emit('bestmove e2e4');
  await expect(move).resolves.toEqual({ from: 'e2', to: 'e4' });
});

it('informa del progreso de descarga del build de un hilo', async () => {
  const progress: number[] = [];
  vi.stubGlobal('crossOriginIsolated', false);
  const { worker } = fakeWorker();
  const posted: unknown[] = [];
  worker.postMessage = (m: unknown) => { posted.push(m); };
  const engine = new StockfishEngine({ workerFactory: () => worker as unknown as Worker, onProgress: (f) => progress.push(f) });
  void engine.init().catch(() => {});
  const port = (posted[0] as { progressPort: MessagePort }).progressPort;
  expect(posted[1]).toBe('uci');
  port.postMessage({ percent: 0.5 });
  await new Promise((r) => setTimeout(r, 20));
  expect(progress).toEqual([0, 0.5]);
  port.close();
  engine.invalidate();
});

it('usa directamente el motor de un hilo cuando no se prefiere el multihilo (iPhone)', () => {
  vi.stubGlobal('crossOriginIsolated', true);
  vi.stubGlobal('navigator', { hardwareConcurrency: 6 });
  const { worker } = fakeWorker();
  const workerFactory = vi.fn<(_url: string) => Worker>().mockReturnValue(worker as unknown as Worker);
  const engine = new StockfishEngine({ workerFactory, preferThreaded: false });
  void engine.init().catch(() => {});
  expect(workerFactory).toHaveBeenCalledWith('/engine/stockfish-19-single.js');
  expect(workerFactory).toHaveBeenCalledTimes(1);
  engine.invalidate();
});
