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

describe('detectStartOrientation: votos fiables (I9)', () => {
  /** Baja la confianza de las primeras `n` casillas de las filas vacías (no votan color). */
  function withUnreliable(g: GridObservation, n: number): GridObservation {
    const out = g.map((c) => ({ ...c }));
    for (let k = 0; k < n; k++) out[16 + k].confidence = 0.1;
    return out;
  }
  it('60 casillas seguras bastan; 59 no', () => {
    expect(detectStartOrientation(withUnreliable(startGrid(), 4))).toBe('white-bottom');
    expect(detectStartOrientation(withUnreliable(startGrid(), 5))).toBeNull();
  });

  it('un empate de votos seguros en cada lado no decide aunque haya 60 seguras', () => {
    const g = startGrid();
    // Cada lado: 7 claras y 7 oscuras seguras + 2 votos casi nulos que darían la mayoría.
    for (const [rows, majority] of [[[0, 1], 'dark'], [[6, 7], 'light']] as const) {
      const cells = rows.flatMap((r) => [...Array(8).keys()].map((c) => r * 8 + c));
      cells.forEach((i, k) => {
        g[i] = k < 2 ? obs(majority, 0.05) : obs(k % 2 ? 'light' : 'dark');
      });
    }
    expect(g.filter((c) => c.confidence >= 0.6)).toHaveLength(60);
    expect(detectStartOrientation(g)).toBeNull();
  });
});
