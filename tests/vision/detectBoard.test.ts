import { describe, it, expect, beforeAll } from 'vitest';
import { getCv, loadCv } from '../../src/vision/cv';
import { detectBoard } from '../../src/vision/detectBoard';
import { boardTopdown, boardPerspective, noBoard, emptyCells, noiseFrames } from '../fixtures/make';
import type { Corners } from '../../src/types';

beforeAll(async () => {
  await loadCv();
}, 60_000);

function maxCornerError(a: Corners, b: Corners): number {
  return Math.max(...a.map((p, i) => Math.hypot(p.x - b[i].x, p.y - b[i].y)));
}

describe('detectBoard', () => {
  it('tablero cenital (chess.com, posición inicial) → esquinas a < 6 px', () => {
    const { frame, corners } = boardTopdown();
    const found = detectBoard(frame, null);
    expect(found).not.toBeNull();
    expect(maxCornerError(found!, corners)).toBeLessThan(6);
  });

  it('tablero físico en perspectiva con marco (posición inicial) → esquinas a < 6 px', () => {
    const { frame, corners } = boardPerspective();
    const found = detectBoard(frame, null);
    expect(found).not.toBeNull();
    expect(maxCornerError(found!, corners)).toBeLessThan(6);
  });

  it('tablero físico vacío en perspectiva → esquinas a < 6 px', () => {
    const { frame, corners } = boardPerspective(emptyCells());
    const found = detectBoard(frame, null);
    expect(found).not.toBeNull();
    expect(maxCornerError(found!, corners)).toBeLessThan(6);
  });

  it('imagen sin tablero (con un rectángulo liso grande) → null', () => {
    expect(detectBoard(noBoard().frame, null)).toBeNull();
  });

  it('reuses the warmed wasm heap across noisy 640x360 frames', () => {
    const cv = getCv();
    const meter = new cv.Mat(1, 1, cv.CV_8U);
    const frames = noiseFrames(640, 360);
    try {
      for (let i = 0; i < 10; i++) detectBoard(frames.next().value, null);
      const capacity = meter.data.buffer.byteLength;
      for (let i = 0; i < 100; i++) expect(detectBoard(frames.next().value, null)).toBeNull();
      expect(meter.data.buffer.byteLength).toBe(capacity);
    } finally {
      meter.delete();
    }
  }, 30_000);

  it('con esquinas previas cercanas sigue al tablero', () => {
    const { frame, corners } = boardPerspective();
    const prev = corners.map((p, i) => ({ x: p.x + (i % 2 ? 7 : -6), y: p.y + (i < 2 ? 5 : -8) })) as Corners;
    const found = detectBoard(frame, prev);
    expect(found).not.toBeNull();
    expect(maxCornerError(found!, corners)).toBeLessThan(6);
  });

  it('con esquinas previas lejanas de todo tablero → null (no salta a otro sitio)', () => {
    const { frame } = boardTopdown();
    const prev: Corners = [{ x: 5, y: 5 }, { x: 60, y: 5 }, { x: 60, y: 60 }, { x: 5, y: 60 }];
    expect(detectBoard(frame, prev)).toBeNull();
  });

  it('devuelve las esquinas en orden TL, TR, BR, BL', () => {
    const found = detectBoard(boardPerspective().frame, null)!;
    const [tl, tr, br, bl] = found;
    expect(tl.x).toBeLessThan(tr.x);
    expect(bl.x).toBeLessThan(br.x);
    expect(tl.y).toBeLessThan(bl.y);
    expect(tr.y).toBeLessThan(br.y);
  });
});
