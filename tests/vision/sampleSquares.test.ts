import { describe, it, expect, beforeAll } from 'vitest';
import { loadCv } from '../../src/vision/cv';
import { sampleSquares } from '../../src/vision/sampleSquares';
import { homographyFromCorners, project } from '../../src/vision/homography';
import { detectStartOrientation } from '../../src/game/boardGeometry';
import {
  boardTopdown, boardPerspective, startCells, emptyCells, meanRgbAt, IDX,
  HIGHLIGHT_ON_LIGHT, HIGHLIGHT_ON_DARK, TOPDOWN_CORNERS,
} from '../fixtures/make';
import type { Cell, GridObservation } from '../../src/types';

beforeAll(async () => {
  await loadCv();
}, 60_000);

function mismatches(grid: GridObservation, expected: Cell[]): string[] {
  const out: string[] = [];
  grid.forEach((o, i) => {
    if (o.cell !== expected[i]) out.push(`idx ${i}: ${o.cell} (conf ${o.confidence.toFixed(2)}) ≠ ${expected[i]}`);
  });
  return out;
}

describe('sampleSquares — posición inicial', () => {
  it('chess.com cenital → 64/64 correctas y orientación detectable', () => {
    const { frame, corners } = boardTopdown();
    const grid = sampleSquares(frame, corners, 'screen');
    expect(grid).toHaveLength(64);
    expect(mismatches(grid, startCells())).toEqual([]);
    for (const o of grid) {
      expect(o.confidence).toBeGreaterThanOrEqual(0);
      expect(o.confidence).toBeLessThanOrEqual(1);
    }
    expect(detectStartOrientation(grid)).toBe('white-bottom');
  });

  it('tablero físico en perspectiva → 64/64 correctas y orientación detectable', () => {
    const { frame, corners } = boardPerspective();
    const grid = sampleSquares(frame, corners, 'physical');
    expect(mismatches(grid, startCells())).toEqual([]);
    expect(detectStartOrientation(grid)).toBe('white-bottom');
  });

  it('tablero vacío → 64 vacías con confianza alta', () => {
    const { frame, corners } = boardPerspective(emptyCells());
    const grid = sampleSquares(frame, corners, 'physical');
    expect(mismatches(grid, emptyCells())).toEqual([]);
    expect(Math.min(...grid.map((o) => o.confidence))).toBeGreaterThanOrEqual(0.8);
  });
});

describe('sampleSquares — resaltado de chess.com (Review Focus 3)', () => {
  it('tras 1.e4 con e2 y e4 en amarillo: e2 sigue empty, e4 light', () => {
    const cells = startCells();
    cells[IDX.e2] = 'empty';
    cells[IDX.e4] = 'light';
    const highlights = [
      { idx: IDX.e2, color: HIGHLIGHT_ON_LIGHT },
      { idx: IDX.e4, color: HIGHLIGHT_ON_LIGHT },
    ];
    const { frame, corners } = boardTopdown(cells, highlights);
    // La imagen de prueba sí tiene el resaltado: e2 se ve distinta de una casilla clara normal.
    const h = homographyFromCorners(TOPDOWN_CORNERS);
    const e2 = meanRgbAt(frame, project(h, { x: 4.5, y: 6.5 }));
    const d3 = meanRgbAt(frame, project(h, { x: 3.5, y: 5.5 })); // casilla clara sin resaltar
    expect(Math.abs(e2[2] - d3[2])).toBeGreaterThan(50);

    const grid = sampleSquares(frame, corners, 'screen');
    expect(grid[IDX.e2].cell).toBe('empty');
    expect(grid[IDX.e4].cell).toBe('light');
    expect(mismatches(grid, cells)).toEqual([]);
  });

  it('tras 1.Nf3 con g1 (casilla oscura) resaltada y vacía → g1 sigue empty', () => {
    const cells = startCells();
    cells[IDX.g1] = 'empty';
    cells[IDX.f3] = 'light';
    const highlights = [
      { idx: IDX.g1, color: HIGHLIGHT_ON_DARK },
      { idx: IDX.f3, color: HIGHLIGHT_ON_LIGHT },
    ];
    const { frame, corners } = boardTopdown(cells, highlights);
    const grid = sampleSquares(frame, corners, 'screen');
    expect(grid[IDX.g1].cell).toBe('empty');
    expect(grid[IDX.g1].confidence).toBeGreaterThanOrEqual(0.8);
    expect(mismatches(grid, cells)).toEqual([]);
  });
});

describe('sampleSquares — pieza alta en perspectiva', () => {
  it('una pieza alta en e2 invade e3 en la imagen, pero e3 sigue empty', () => {
    const cells = emptyCells();
    cells[IDX.e2] = 'light';
    const { frame, corners } = boardPerspective(cells, { [IDX.e2]: 1.2 });
    const grid = sampleSquares(frame, corners, 'physical');
    expect(grid[IDX.e2].cell).toBe('light');
    expect(grid[IDX.e3].cell).toBe('empty');
    expect(mismatches(grid, cells)).toEqual([]);
  });

  it('si la pieza alta tapa la base de un peón negro en e3, e3 no se da por vacía con seguridad', () => {
    const cells = emptyCells();
    cells[IDX.e2] = 'light';
    cells[IDX.e3] = 'dark';
    const { frame, corners } = boardPerspective(cells, { [IDX.e2]: 1.2 });
    const grid = sampleSquares(frame, corners, 'physical');
    expect(grid[IDX.e2].cell).toBe('light');
    const e3 = grid[IDX.e3];
    // O la ve (oscura), o duda: nunca "vacía" con confianza ≥ 0.6.
    expect(e3.cell === 'dark' || (e3.cell === 'empty' && e3.confidence < 0.6), JSON.stringify(e3)).toBe(true);
  });
});
