import { describe, expect, it } from 'vitest';
import { fitTransform, toFrame, toView } from '../../src/overlay/viewport';

describe('fitTransform', () => {
  it('cover: escala para llenar y centra lo que sobra', () => {
    // Fotograma 640×360 (16:9) en una vista vertical 390×844.
    const t = fitTransform(640, 360, 390, 844, 'cover');
    expect(t.scale).toBeCloseTo(844 / 360, 6);
    expect(t.offsetY).toBeCloseTo(0, 6);
    expect(t.offsetX).toBeCloseTo((390 - 640 * (844 / 360)) / 2, 6);
  });

  it('contain: escala para caber y centra con bandas', () => {
    const t = fitTransform(640, 360, 390, 844, 'contain');
    expect(t.scale).toBeCloseTo(390 / 640, 6);
    expect(t.offsetX).toBeCloseTo(0, 6);
    expect(t.offsetY).toBeCloseTo((844 - 360 * (390 / 640)) / 2, 6);
  });

  it('toView y toFrame son inversas', () => {
    const t = fitTransform(640, 480, 390, 844, 'cover');
    const p = { x: 123.5, y: 321.25 };
    const back = toFrame(t, toView(t, p));
    expect(back.x).toBeCloseTo(p.x, 9);
    expect(back.y).toBeCloseTo(p.y, 9);
  });
});
