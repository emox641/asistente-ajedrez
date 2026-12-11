import { describe, it, expect } from 'vitest';
import {
  START_FEN, squareName, squareIdx, gridToBoard, boardToGridCell,
  expectedCells, detectStartOrientation,
} from '../../src/game/boardGeometry';
import type { Cell, GridObservation, Orientation } from '../../src/types';

const obs = (cell: Cell, confidence = 1) => ({ cell, confidence });

/** Rejilla de posición inicial vista con blancas abajo. */
function startGrid(): GridObservation {
  const g: GridObservation = [];
  for (let row = 0; row < 8; row++) {
    for (let col = 0; col < 8; col++) {
      g.push(obs(row <= 1 ? 'dark' : row >= 6 ? 'light' : 'empty'));
    }
  }
  return g;
}
function flip(g: GridObservation): GridObservation {
  return [...g].reverse();
}

describe('squareName / squareIdx', () => {
  it('convierte índices y nombres', () => {
    expect(squareName(0)).toBe('a1');
    expect(squareName(63)).toBe('h8');
    expect(squareIdx('e4')).toBe(28);
  });
});

describe('gridToBoard / boardToGridCell', () => {
  it('white-bottom: fila 7 col 4 -> e1', () => {
    const grid: GridObservation = Array.from({ length: 64 }, () => obs('empty'));
    grid[7 * 8 + 4] = obs('light', 0.9);
    const board = gridToBoard(grid, 'white-bottom');
    expect(board[squareIdx('e1')]).toEqual(obs('light', 0.9));
  });
  it('white-top: fila 0 col 3 -> e1', () => {
    const grid: GridObservation = Array.from({ length: 64 }, () => obs('empty'));
    grid[0 * 8 + 3] = obs('dark', 0.8);
    const board = gridToBoard(grid, 'white-top');
    expect(board[squareIdx('e1')]).toEqual(obs('dark', 0.8));
  });
  it('boardToGridCell es inversa de gridToBoard', () => {
    for (const o of ['white-bottom', 'white-top'] as Orientation[]) {
      for (let idx = 0; idx < 64; idx++) {
        const { row, col } = boardToGridCell(idx, o);
        const grid: GridObservation = Array.from({ length: 64 }, () => obs('empty'));
        grid[row * 8 + col] = obs('light', 0.5);
        expect(gridToBoard(grid, o)[idx].confidence).toBe(0.5);
      }
    }
  });
});

describe('expectedCells', () => {
  it('posición inicial', () => {
    const cells = expectedCells(START_FEN);
    expect(cells[squareIdx('e2')]).toBe('light');
    expect(cells[squareIdx('e7')]).toBe('dark');
    expect(cells[squareIdx('e4')]).toBe('empty');
  });
});

describe('detectStartOrientation', () => {
  it('blancas abajo', () => {
    expect(detectStartOrientation(startGrid())).toBe('white-bottom');
  });
  it('volteada', () => {
    expect(detectStartOrientation(flip(startGrid()))).toBe('white-top');
  });
  it('partida empezada (e4 ocupada) -> null', () => {
    const g = startGrid();
    g[4 * 8 + 4] = obs('light');
    expect(detectStartOrientation(g)).toBeNull();
  });
});
