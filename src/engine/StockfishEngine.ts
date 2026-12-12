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

  private abortWorker?: (reason: Error) => void;
  private searchTimer?: ReturnType<typeof setTimeout>;
  private generation = 0;
  private progress?: (fraction: number) => void;
  private preferThreaded: boolean;

  /**
   * @param onProgress fracción descargada (0..1) del build de un hilo mientras se carga.
   * @param preferThreaded intentar primero el build multihilo (falso en iPhone/iPad: su memoria
   *   compartida, sumada a OpenCV y la cámara, hace que Safari cierre la página).
   */
  constructor({ onProgress, workerFactory = url => new Worker(url), preferThreaded = true }: { workerFactory?: WorkerFactory; onProgress?: (fraction: number) => void; preferThreaded?: boolean } = {}) {
    this.progress = onProgress;
    this.preferThreaded = preferThreaded;
    this.workerFactory = workerFactory;
  }

  get build(): Build | undefined {
    return this.activeBuild;
  }

  /** Hay un worker que completó el saludo UCI. */
  get ready(): boolean {
    return this.activeBuild !== undefined;
  }

  /**
   * Descarta el worker actual (colgado, roto o con una carga atascada): se termina, sus
   * búsquedas pendientes se rechazan y sus mensajes tardíos se ignoran. El siguiente `init()`
   * arranca y saluda a un worker nuevo.
   */
  invalidate(): void {
    this.generation++;
    const reason = new Error('Motor reiniciado');
    this.abortWorker?.(reason);
    clearTimeout(this.searchTimer);
    this.active?.reject(reason);
    this.queued?.reject(reason);
    this.active = this.queued = this.activeBuild = undefined;
    this.draining = false;
    this.initialization = undefined;
  }

  init(): Promise<void> {
    const generation = this.generation;
    return this.initialization ??= this.initialize().catch(error => {
      if (generation === this.generation) this.initialization = undefined;
      throw error;
    });
  }

  private async initialize(): Promise<void> {
    const generation = this.generation;
    if (this.preferThreaded && globalThis.crossOriginIsolated === true) {
      try {
        await this.startWorker('threaded');
        return;
      } catch {
        // Isolation allows shared memory, but pthread startup can still fail.
      }
    }
    if (generation !== this.generation) throw new Error('Carga cancelada');
    await this.startWorker('single');
  }

  private startWorker(build: Build): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const worker = this.workerFactory(build === 'threaded' ? '/engine/stockfish-19.js' : '/engine/stockfish-19-single.js');
      this.worker = worker;
      let phase: 'uci' | 'ready' | 'done' = 'uci';
      let port: MessagePort | undefined;
      const fail = (error: unknown) => {
        if (this.worker !== worker) return;
        clearTimeout(timer);
        port?.close();
        clearTimeout(this.searchTimer);
        this.abortWorker = undefined;
        worker.onmessage = worker.onerror = worker.onmessageerror = null;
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
          port?.close();
          this.activeBuild = build;
          resolve();
        } else if (/^bestmove\b/.test(line)) {
          this.finishSearch(line);
        }
      };
      this.abortWorker = fail;
      worker.onmessageerror = () => fail(new Error('Mensaje ilegible del motor'));
      worker.onerror = event => fail(new Error(event.message || 'Stockfish worker failed'));
      try {
        if (build === 'single' && this.progress) {
          const channel = new MessageChannel();
          port = channel.port1;
          port.onmessage = ({ data }) => {
            if (this.worker === worker && phase === 'uci' && typeof data?.percent === 'number') this.progress?.(data.percent);
          };
          worker.postMessage({ progressPort: channel.port2 }, [channel.port2]);
          this.progress(0);
        }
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
      this.searchTimer = setTimeout(() => this.invalidate(), movetimeMs + 5000);
      const search = { fen, movetimeMs, resolve, reject };
      if (this.draining) this.queued = search;
      else this.startSearch(search);
    });
  }

  stop(): void {
    clearTimeout(this.searchTimer);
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
    clearTimeout(this.searchTimer);
    if (move) search.resolve(move);
    else search.reject(new Error('Stockfish returned ' + line));
  }
}
