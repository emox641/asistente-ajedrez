import { describe, it, expect } from 'vitest';
import { homographyFromCorners, project, angleOk } from '../../src/vision/homography';
import type { Corners } from '../../src/types';

const PERSP: Corners = [
  { x: 150, y: 70 }, { x: 490, y: 70 }, { x: 582, y: 420 }, { x: 58, y: 420 },
];

function dist(a: { x: number; y: number }, b: { x: number; y: number }) {
  return Math.hypot(a.x - b.x, a.y - b.y);
}

describe('homographyFromCorners + project', () => {
  it('lleva las cuatro esquinas del tablero unitario a las esquinas de la imagen', () => {
    const h = homographyFromCorners(PERSP);
    expect(h).toHaveLength(9);
    expect(dist(project(h, { x: 0, y: 0 }), PERSP[0])).toBeLessThan(0.5);
    expect(dist(project(h, { x: 8, y: 0 }), PERSP[1])).toBeLessThan(0.5);
    expect(dist(project(h, { x: 8, y: 8 }), PERSP[2])).toBeLessThan(0.5);
    expect(dist(project(h, { x: 0, y: 8 }), PERSP[3])).toBeLessThan(0.5);
  });

  it('el centro del tablero cae en el cruce de las diagonales', () => {
    const h = homographyFromCorners(PERSP);
    const c = project(h, { x: 4, y: 4 });
    // Intersección de TL–BR y TR–BL.
    const [a, b, cc, d] = PERSP;
    const den = (a.x - cc.x) * (b.y - d.y) - (a.y - cc.y) * (b.x - d.x);
    const t = ((a.x - b.x) * (b.y - d.y) - (a.y - b.y) * (b.x - d.x)) / den;
    const ix = { x: a.x + t * (cc.x - a.x), y: a.y + t * (cc.y - a.y) };
    expect(dist(c, ix)).toBeLessThan(0.5);
  });

  it('con un cuadrado alineado es una escala más traslación', () => {
    const h = homographyFromCorners([
      { x: 100, y: 50 }, { x: 420, y: 50 }, { x: 420, y: 370 }, { x: 100, y: 370 },
    ]);
    const p = project(h, { x: 2, y: 3 });
    expect(p.x).toBeCloseTo(180, 6);
    expect(p.y).toBeCloseTo(170, 6);
  });
});

describe('angleOk', () => {
  const trapezoid = (farRatio: number): Corners => {
    const near = 400;
    const far = near * farRatio;
    return [
      { x: 320 - far / 2, y: 80 }, { x: 320 + far / 2, y: 80 },
      { x: 320 + near / 2, y: 400 }, { x: 320 - near / 2, y: 400 },
    ];
  };
  it('lado lejano al 50 % del cercano → demasiado inclinado', () => {
    expect(angleOk(trapezoid(0.5))).toBe(false);
  });
  it('lado lejano al 65 % → demasiado inclinado (umbral R8: 70 %)', () => {
    expect(angleOk(trapezoid(0.65))).toBe(false);
  });
  it('lado lejano al 72 % → bien', () => {
    expect(angleOk(trapezoid(0.72))).toBe(true);
  });
  it('lado lejano al 80 % → bien', () => {
    expect(angleOk(trapezoid(0.8))).toBe(true);
  });
  it('rechaza un rectángulo de 320×80 (filas aplastadas) en ambos sentidos', () => {
    const flat: Corners = [{ x: 0, y: 0 }, { x: 320, y: 0 }, { x: 320, y: 80 }, { x: 0, y: 80 }];
    expect(angleOk(flat)).toBe(false);
    expect(angleOk(flat.map((p) => ({ x: p.y, y: p.x })) as Corners)).toBe(false);
    expect(angleOk([{ x: 0, y: 0 }, { x: 320, y: 0 }, { x: 320, y: 220 }, { x: 0, y: 220 }])).toBe(true);
  });
  it('también vale si el lado lejano es el izquierdo/derecho (celular girado)', () => {
    const t = trapezoid(0.5).map((p) => ({ x: p.y, y: p.x })) as Corners;
    expect(angleOk(t)).toBe(false);
  });
});
