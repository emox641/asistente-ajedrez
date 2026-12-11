import type { Engine, UciMove } from '../types';
import { parseBestMove } from './uci';

type WorkerFactory = (url: string) => Worker;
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
  private ready = false;
  private active?: Search;
  private queued?: Search;
  // UCI has no request IDs. A stopped go still owns the next bestmove.
  private draining = false;

  constructor({ workerFactory = url => new Worker(url) }: { workerFactory?: WorkerFactory } = {}) {
    this.workerFactory = workerFactory;
  }

  init(): Promise<void> {
    if (this.initialization) return this.initialization;
    const threaded = globalThis.crossOriginIsolated === true;
    this.initialization = new Promise<void>((resolve, reject) => {
      const worker = this.workerFactory(threaded ? '/engine/stockfish-19.js' : '/engine/stockfish-19-single.js');
      this.worker = worker;
      let phase: 'uci' | 'ready' | 'done' = 'uci';
      worker.onmessage = ({ data }) => {
        if (typeof data !== 'string') return;
        const line = data.trim();
        if (phase === 'uci' && line === 'uciok') {
          phase = 'ready';
          if (threaded) {
            const threads = Math.max(1, Math.min((navigator.hardwareConcurrency || 1) - 1, 4));
            worker.postMessage('setoption name Threads value ' + threads);
          }
          worker.postMessage('setoption name Hash value 64');
          worker.postMessage('isready');
        } else if (phase === 'ready' && line === 'readyok') {
          phase = 'done';
          this.ready = true;
          resolve();
        } else if (/^bestmove\b/.test(line)) {
          this.finishSearch(line);
        }
      };
      worker.onerror = event => {
        const error = new Error(event.message || 'Stockfish worker failed');
        reject(error);
        this.active?.reject(error);
        this.queued?.reject(error);
        worker.terminate();
        this.active = this.queued = this.worker = undefined;
        this.ready = this.draining = false;
        this.initialization = undefined;
      };
      worker.postMessage('uci');
    });
    return this.initialization;
  }

  bestMove(fen: string, movetimeMs: number): Promise<UciMove> {
    if (!this.ready) return Promise.reject(new Error('Stockfish is not ready'));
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
