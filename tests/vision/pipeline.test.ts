import { describe, it, expect, beforeAll } from 'vitest';
import { loadCv } from '../../src/vision/cv';
import { detectBoard } from '../../src/vision/detectBoard';
import { sampleSquares } from '../../src/vision/sampleSquares';
import { angleOk } from '../../src/vision/homography';
import { boardTopdown, boardPerspective, startCells, jitter } from '../fixtures/make';
import type { Cell, GridObservation } from '../../src/types';

beforeAll(async () => {
  await loadCv();
}, 60_000);

function wrong(grid: GridObservation, expected: Cell[]): number {
  return grid.filter((o, i) => o.cell !== expected[i]).length;
}

describe('cadena detectBoard → sampleSquares (con ruido leve de sensor)', () => {
  it('chess.com: las esquinas detectadas bastan para leer 64/64', () => {
    const { frame } = boardTopdown();
    const noisy = jitter(frame, 7);
    const corners = detectBoard(noisy, null);
    expect(corners).not.toBeNull();
    expect(angleOk(corners!)).toBe(true);
    expect(wrong(sampleSquares(noisy, corners!, 'screen'), startCells())).toBe(0);
  });

  it('tablero físico en perspectiva: las esquinas detectadas bastan para leer 64/64', () => {
    const { frame } = boardPerspective();
    const noisy = jitter(frame, 11);
    const corners = detectBoard(noisy, null);
    expect(corners).not.toBeNull();
    expect(angleOk(corners!)).toBe(true);
    expect(wrong(sampleSquares(noisy, corners!, 'physical'), startCells())).toBe(0);
  });
});
