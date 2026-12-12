export type Color = 'w' | 'b';
export type Mode = 'physical' | 'screen';
/** Índice 0..63: idx = rank * 8 + file, a1 = 0, h1 = 7, a8 = 56, h8 = 63. */
export type SquareIdx = number;
export type Cell = 'empty' | 'light' | 'dark';
/** Celda observada con confianza 0..1. Array de 64 en índices SquareIdx. */
export interface ObservedCell { cell: Cell; confidence: number }
export type Observation = ObservedCell[];
/** Rejilla rectificada tal como sale de la imagen: fila 0 = arriba de la imagen. */
export type GridObservation = ObservedCell[]; // 64, idx = row * 8 + col
export type Orientation = 'white-bottom' | 'white-top';
export interface UciMove { from: string; to: string; promotion?: 'q' | 'r' | 'b' | 'n' } // 'e2','e4'
export interface Point { x: number; y: number }
export type Corners = [Point, Point, Point, Point]; // TL, TR, BR, BL en la imagen
export interface Engine {
  /** false mientras el motor se descarga o reinicia (opcional: sin él se da por listo). */
  readonly ready?: boolean;
  /** Descarta el worker actual (colgado o roto); el siguiente `init()` arranca uno nuevo. */
  invalidate?(): void;
  init(): Promise<void>;
  bestMove(fen: string, movetimeMs: number): Promise<UciMove>;
  stop(): void;
}

export const promotionNames = { q: 'Dama', r: 'Torre', b: 'Alfil', n: 'Caballo' } as const;
