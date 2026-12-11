import { describe, it, expect, beforeAll } from 'vitest';
import { loadCv } from '../../src/vision/cv';
import { sampleSquares, classify, type SquareMetrics, type BoardContext } from '../../src/vision/sampleSquares';
import { homographyFromCorners, project } from '../../src/vision/homography';
import { detectStartOrientation } from '../../src/game/boardGeometry';
import {
  boardTopdown, boardPerspective, startCells, emptyCells, meanRgbAt, IDX,
  HIGHLIGHT_ON_LIGHT, HIGHLIGHT_ON_DARK, TOPDOWN_CORNERS, SCREEN, PHYSICAL, defocus,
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

describe('sampleSquares — coordenadas de chess.com', () => {
  it('las letras a–h de la fila inferior no hacen ocupadas b1 ni g1 vacías', () => {
    const cells = startCells();
    cells[IDX.g1] = 'empty';
    cells[IDX.f3] = 'light';
    cells[IDX.b1] = 'empty';
    cells[IDX.c3] = 'light';
    const { frame, corners } = boardTopdown(cells); // con coordenadas dibujadas
    const grid = sampleSquares(frame, corners, 'screen');
    expect(grid[IDX.g1].cell).toBe('empty');
    expect(grid[IDX.b1].cell).toBe('empty');
    expect(grid[IDX.g1].confidence).toBeGreaterThanOrEqual(0.8);
    expect(grid[IDX.b1].confidence).toBeGreaterThanOrEqual(0.8);
    expect(mismatches(grid, cells)).toEqual([]);
  });
});

describe('sampleSquares — confianza del color', () => {
  it('peón crema sobre e4 resaltada (más clara que el peón) no se da por oscuro con seguridad', () => {
    const cream = { ...SCREEN, whitePiece: [196, 190, 175] as [number, number, number] };
    const cells = startCells();
    cells[IDX.e2] = 'empty';
    cells[IDX.e4] = 'light';
    const highlights = [
      { idx: IDX.e2, color: HIGHLIGHT_ON_LIGHT },
      { idx: IDX.e4, color: [250, 240, 150] as [number, number, number] },
    ];
    const { frame, corners } = boardTopdown(cells, highlights, { palette: cream });
    const grid = sampleSquares(frame, corners, 'screen');
    const e4 = grid[IDX.e4];
    expect(e4.cell).not.toBe('empty');
    expect(e4.cell === 'light' || e4.confidence < 0.6, JSON.stringify(e4)).toBe(true);
    expect(grid[IDX.e2].cell).toBe('empty');
  });

  it('pieza blanca sobre casilla de destino resaltada → light', () => {
    const cells = startCells();
    cells[IDX.e2] = 'empty';
    cells[IDX.e4] = 'light';
    const highlights = [
      { idx: IDX.e2, color: HIGHLIGHT_ON_LIGHT },
      { idx: IDX.e4, color: HIGHLIGHT_ON_LIGHT },
    ];
    const { frame, corners } = boardTopdown(cells, highlights);
    const grid = sampleSquares(frame, corners, 'screen');
    expect(grid[IDX.e4].cell).toBe('light');
    expect(grid[IDX.e2].cell).toBe('empty');
  });

  it('el cuerpo blanco de la pieza de delante no vuelve "light" a un peón negro detrás', () => {
    const cells = emptyCells();
    cells[IDX.e2] = 'light';
    cells[IDX.e3] = 'dark';
    const { frame, corners } = boardPerspective(cells, { [IDX.e2]: 0.65 });
    const e3 = sampleSquares(frame, corners, 'physical')[IDX.e3];
    expect(e3.cell === 'dark' || e3.confidence < 0.6, JSON.stringify(e3)).toBe(true);
  });
});

describe('sampleSquares — sin pruebas no hay "vacía" segura', () => {
  it('pieza oscura casi del color de la casilla oscura (sin bordes) → no es vacía segura', () => {
    const dd = { ...PHYSICAL, blackPiece: [150, 100, 62] as [number, number, number] };
    const cells = emptyCells();
    cells[IDX.d2] = 'dark'; // d2 es casilla oscura
    const { frame, corners } = boardPerspective(cells, undefined, { palette: dd });
    const d2 = sampleSquares(frame, corners, 'physical')[IDX.d2];
    expect(d2.cell !== 'empty' || d2.confidence <= 0.4, JSON.stringify(d2)).toBe(true);
  });

  it('cámara desenfocada: ninguna casilla ocupada se da por vacía con seguridad', () => {
    const { frame, corners } = boardPerspective();
    const grid = sampleSquares(defocus(frame, 21), corners, 'physical');
    const expected = startCells();
    const bad = grid
      .map((o, i) => ({ o, i }))
      .filter(({ o, i }) => expected[i] !== 'empty' && o.cell === 'empty' && o.confidence > 0.4);
    expect(bad.map(({ o, i }) => `${i}:${o.confidence.toFixed(2)}`)).toEqual([]);
  });

  it('bordes descartados por invasión + propios por encima del umbral → "vacía" nunca segura', () => {
    // Base parcialmente comida por el trazado de invasión: pocos bordes descartados, pero
    // propios + descartados superan 0.08. Antes salía vacía con confianza 1.
    const ctx: BoardContext = { lightLum: 210, darkLum: 125 };
    const m: SquareMetrics = {
      density: 0.055, spillDensity: 0.03, bg: 125, pieceDiff: NaN, meanDiff: 0,
      fgFraction: 0, bgSpread: 0, lowDetail: false,
    };
    const o = classify(m, ctx);
    expect(o.cell).toBe('empty');
    expect(o.confidence).toBeLessThanOrEqual(0.5);
  });
});
