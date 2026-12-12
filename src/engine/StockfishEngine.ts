import type { Engine, UciMove } from '../types';
import { parseBestMove } from './uci';

type WorkerFactory = (url: string) => Worker;
type Build = 'threaded' | 'single';
interface Search {
  fen: string;
  movetimeMs: number;
  resolve(move: UciMove): void;
  reject(error: Error): void;
}

export class StockfishEngine implements Engine {
  private readonly workerFactory: WorkerFactory;
  private worker?: Worker;
  private initialization?: Promise<void>;
  private activeBuild?: Build;
  private active?: Search;
  private queued?: Search;
  // UCI has no request IDs. A stopped go still owns the next bestmove.
  private draining = false;

  constructor({ workerFactory = url => new Worker(url) }: { workerFactory?: WorkerFactory } = {}) {
    this.workerFactory = workerFactory;
  }

  get build(): Build | undefined {
    return this.activeBuild;
  }

  init(): Promise<void> {
    return this.initialization ??= this.initialize().catch(error => {
      this.initialization = undefined;
      throw error;
    });
  }

  private async initialize(): Promise<void> {
    if (globalThis.crossOriginIsolated === true) {
      try {
        await this.startWorker('threaded');
        return;
      } catch {
        // Isolation allows shared memory, but pthread startup can still fail.
      }
    }
    await this.startWorker('single');
  }

  private startWorker(build: Build): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const worker = this.workerFactory(build === 'threaded' ? '/engine/stockfish-19.js' : '/engine/stockfish-19-single.js');
      this.worker = worker;
      let phase: 'uci' | 'ready' | 'done' = 'uci';
      const fail = (error: unknown) => {
        if (this.worker !== worker) return;
        clearTimeout(timer);
        worker.onmessage = worker.onerror = null;
        worker.terminate();
        this.worker = undefined;
        if (phase === 'done') {
          const reason = error instanceof Error ? error : new Error(String(error));
          this.active?.reject(reason);
          this.queued?.reject(reason);
          this.active = this.queued = this.activeBuild = undefined;
          this.draining = false;
          this.initialization = undefined;
        } else {
          reject(error);
        }
      };
      let timer = build === 'threaded'
        ? setTimeout(() => fail(new Error('Stockfish timed out waiting for uciok')), 8000)
        : undefined;
      worker.onmessage = ({ data }) => {
        if (this.worker !== worker || typeof data !== 'string') return;
        const line = data.trim();
        if (phase === 'uci' && line === 'uciok') {
          clearTimeout(timer);
          phase = 'ready';
          timer = setTimeout(() => fail(new Error('Stockfish timed out waiting for readyok')), 10000);
          try {
            if (build === 'threaded') {
              const threads = Math.max(1, Math.min((navigator.hardwareConcurrency || 1) - 1, 4));
              worker.postMessage('setoption name Threads value ' + threads);
            }
            worker.postMessage('setoption name Hash value 64');
            worker.postMessage('isready');
          } catch (error) {
            fail(error);
          }
        } else if (phase === 'ready' && line === 'readyok') {
          clearTimeout(timer);
          phase = 'done';
          this.activeBuild = build;
          resolve();
        } else if (/^bestmove\b/.test(line)) {
          this.finishSearch(line);
        }
      };
      worker.onerror = event => fail(new Error(event.message || 'Stockfish worker failed'));
      try {
        worker.postMessage('uci');
      } catch (error) {
        fail(error);
      }
    });
  }

  bestMove(fen: string, movetimeMs: number): Promise<UciMove> {
    if (!this.activeBuild) return Promise.reject(new Error('Stockfish is not ready'));
    if (this.active || this.queued) return Promise.reject(new Error('Search already pending'));
    return new Promise((resolve, reject) => {
      const search = { fen, movetimeMs, resolve, reject };
      if (this.draining) this.queued = search;
      else this.startSearch(search);
    });
  }

  stop(): void {
    const stopped = new Error('Search stopped');
    this.queued?.reject(stopped);
    this.queued = undefined;
    if (!this.active) return;
    this.active.reject(stopped);
    this.active = undefined;
    this.draining = true;
    this.worker!.postMessage('stop');
  }

  private startSearch(search: Search): void {
    this.active = search;
    this.worker!.postMessage('position fen ' + search.fen);
    this.worker!.postMessage('go movetime ' + search.movetimeMs);
  }

  private finishSearch(line: string): void {
    if (this.draining) {
      this.draining = false;
      const next = this.queued;
      this.queued = undefined;
      if (next) this.startSearch(next);
      return;
    }
    const search = this.active;
    if (!search) return;
    this.active = undefined;
    const move = parseBestMove(line);
    if (move) search.resolve(move);
    else search.reject(new Error('Stockfish returned ' + line));
  }
}
