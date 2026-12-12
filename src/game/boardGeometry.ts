import { Chess } from 'chess.js';
import type { Cell, GridObservation, Observation, Orientation, SquareIdx } from '../types';

export const START_FEN = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';

const FILES = 'abcdefgh';

export function squareName(idx: SquareIdx): string {
  return FILES[idx % 8] + String(Math.floor(idx / 8) + 1);
}

export function squareIdx(name: string): SquareIdx {
  return (Number(name[1]) - 1) * 8 + FILES.indexOf(name[0]);
}

/** Posición en la rejilla de la imagen (fila 0 = arriba) de una casilla. */
export function boardToGridCell(idx: SquareIdx, o: Orientation): { row: number; col: number } {
  const rank = Math.floor(idx / 8);
  const file = idx % 8;
  return o === 'white-bottom'
    ? { row: 7 - rank, col: file }
    : { row: rank, col: 7 - file };
}

export function gridToBoard(grid: GridObservation, o: Orientation): Observation {
  const board: Observation = new Array(64);
  for (let idx = 0; idx < 64; idx++) {
    const { row, col } = boardToGridCell(idx, o);
    board[idx] = grid[row * 8 + col];
  }
  return board;
}

export function expectedCells(fen: string): Cell[] {
  const chess = new Chess(fen);
  const cells: Cell[] = new Array(64).fill('empty');
  for (const rowPieces of chess.board()) {
    for (const p of rowPieces) {
      if (p) cells[squareIdx(p.square)] = p.color === 'w' ? 'light' : 'dark';
    }
  }
  return cells;
}

const MIN_CONF = 0.6;

export function detectStartOrientation(grid: GridObservation): Orientation | null {
  if (grid.length !== 64) return null;
  const confident = grid.filter((c) => c.confidence >= MIN_CONF).length;
  if (confident < 60) return null;
  const rowCells = (row: number) => grid.slice(row * 8, row * 8 + 8);
  for (const row of [0, 1, 6, 7]) {
    if (rowCells(row).some((c) => c.cell === 'empty')) return null;
  }
  for (const row of [2, 3, 4, 5]) {
    if (rowCells(row).some((c) => c.cell !== 'empty')) return null;
  }
  const lightShare = (rows: number[]) => {
    const cells = rows.flatMap(rowCells).filter(c => c.confidence >= MIN_CONF);
    return cells.filter((c) => c.cell === 'light').length / cells.length;
  };
  const top = lightShare([0, 1]);
  const bottom = lightShare([6, 7]);
  if (bottom >= 0.7 && top <= 0.3) return 'white-bottom';
  if (top >= 0.7 && bottom <= 0.3) return 'white-top';
  return null;
}
