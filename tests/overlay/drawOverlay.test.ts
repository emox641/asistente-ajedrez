import { describe, expect, it } from 'vitest';
import { CornerSmoother } from '../../src/overlay/CornerSmoother';
import { drawOverlay } from '../../src/overlay/drawOverlay';
import { homographyFromCorners, project } from '../../src/vision/homography';
import { boardToGridCell, squareIdx } from '../../src/game/boardGeometry';
import type { Corners, Orientation, Point } from '../../src/types';

const square: Corners = [{ x: 100, y: 50 }, { x: 500, y: 50 }, { x: 500, y: 450 }, { x: 100, y: 450 }];
const tilted: Corners = [{ x: 140, y: 60 }, { x: 480, y: 70 }, { x: 540, y: 430 }, { x: 90, y: 420 }];

describe('CornerSmoother', () => {
  it('converge a una entrada constante', () => {
    const s = new CornerSmoother();
    s.push(square);
    let out = s.push(tilted);
    for (let i = 0; i < 40; i++) out = s.push(tilted);
    out.forEach((p, i) => {
      expect(p.x).toBeCloseTo(tilted[i].x, 3);
      expect(p.y).toBeCloseTo(tilted[i].y, 3);
    });
  });

  it('la primera entrada se devuelve tal cual', () => {
    expect(new CornerSmoother().push(tilted)).toEqual(tilted);
  });

  it('amortigua un salto de 20 px a menos de 10 px en un paso', () => {
    const s = new CornerSmoother();
    for (let i = 0; i < 5; i++) s.push(square);
    const jumped = square.map((p) => ({ x: p.x + 20, y: p.y })) as Corners;
    const out = s.push(jumped);
    out.forEach((p, i) => {
      const moved = p.x - square[i].x;
      expect(moved).toBeGreaterThan(0);
      expect(moved).toBeLessThan(10);
    });
  });

  it('reset olvida el historial', () => {
    const s = new CornerSmoother();
    s.push(square);
    s.reset();
    expect(s.push(tilted)).toEqual(tilted);
  });
});

/** Ctx falso: registra cada trazado entre beginPath y fill/stroke. */
function fakeCtx() {
  const paths: { op: 'fill' | 'stroke'; pts: Point[]; style: string }[] = [];
  let cur: Point[] = [];
  const ctx: any = {
    fillStyle: '',
    strokeStyle: '',
    lineWidth: 1,
    lineCap: 'butt',
    lineJoin: 'miter',
    save() {},
    restore() {},
    beginPath() { cur = []; },
    moveTo(x: number, y: number) { cur.push({ x, y }); },
    lineTo(x: number, y: number) { cur.push({ x, y }); },
    closePath() {},
    texts: [] as string[],
    fillText(text: string) { ctx.texts.push(text); },
    fill() { paths.push({ op: 'fill', pts: cur, style: ctx.fillStyle }); },
    stroke() { paths.push({ op: 'stroke', pts: cur, style: ctx.strokeStyle }); },
  };
  return { ctx: ctx as CanvasRenderingContext2D, paths };
}

function squarePolygon(h: number[], name: string, o: Orientation): Point[] {
  const { row, col } = boardToGridCell(squareIdx(name), o);
  return [
    project(h, { x: col, y: row }),
    project(h, { x: col + 1, y: row }),
    project(h, { x: col + 1, y: row + 1 }),
    project(h, { x: col, y: row + 1 }),
  ];
}

function expectSamePoints(a: Point[], b: Point[]) {
  expect(a).toHaveLength(b.length);
  a.forEach((p, i) => {
    expect(p.x).toBeCloseTo(b[i].x, 6);
    expect(p.y).toBeCloseTo(b[i].y, 6);
  });
}

describe('drawOverlay', () => {
  const h = homographyFromCorners(tilted);
  for (const o of ['white-bottom', 'white-top'] as Orientation[]) {
    it(`dibuja origen y destino en las casillas correctas (${o})`, () => {
      const { ctx, paths } = fakeCtx();
      drawOverlay(ctx, h, { from: 'e2', to: 'e4' }, o);
      const fills = paths.filter((p) => p.op === 'fill');
      expect(fills).toHaveLength(2);
      expectSamePoints(fills[0].pts, squarePolygon(h, 'e2', o));
      expectSamePoints(fills[1].pts, squarePolygon(h, 'e4', o));
      expect(fills[0].style).toMatch(/rgba\(\s*\d+,\s*\d+,\s*\d+,\s*0?\.\d+\)/);
      expect(fills[0].style).not.toBe(fills[1].style);
    });
  }

  it('rotula la pieza de una promoción recomendada (C2)', () => {
    const { ctx } = fakeCtx();
    drawOverlay(ctx, h, { from: 'a7', to: 'a8', promotion: 'n' }, 'white-bottom');
    expect((ctx as any).texts).toEqual(['Caballo']);
    const plain = fakeCtx();
    drawOverlay(plain.ctx, h, { from: 'e2', to: 'e4' }, 'white-bottom');
    expect((plain.ctx as any).texts).toEqual([]);
  });

  it('el origen es verde y el destino azul, ambos translúcidos', () => {
    const { ctx, paths } = fakeCtx();
    drawOverlay(ctx, h, { from: 'g1', to: 'f3' }, 'white-bottom');
    const [from, to] = paths.filter((p) => p.op === 'fill').map((p) => p.style.match(/[\d.]+/g)!.map(Number));
    expect(from[1]).toBeGreaterThan(from[0]);
    expect(from[1]).toBeGreaterThan(from[2]);
    expect(to[2]).toBeGreaterThan(to[0]);
    expect(to[2]).toBeGreaterThan(to[1]);
    expect(from[3]).toBeLessThan(1);
    expect(to[3]).toBeLessThan(1);
  });

  it('traza una flecha del centro del origen al centro del destino', () => {
    const o: Orientation = 'white-top';
    const { ctx, paths } = fakeCtx();
    drawOverlay(ctx, h, { from: 'b8', to: 'c6' }, o);
    const centre = (name: string) => {
      const { row, col } = boardToGridCell(squareIdx(name), o);
      return project(h, { x: col + 0.5, y: row + 0.5 });
    };
    const strokes = paths.filter((p) => p.op === 'stroke');
    expect(strokes.length).toBeGreaterThanOrEqual(1);
    const shaft = strokes[0].pts;
    expectSamePoints([shaft[0]], [centre('b8')]);
    expectSamePoints([shaft[shaft.length - 1]], [centre('c6')]);
    // La punta de la flecha toca el centro del destino.
    const tip = strokes.flatMap((s) => s.pts).filter((p) => Math.hypot(p.x - centre('c6').x, p.y - centre('c6').y) < 1e-6);
    expect(tip.length).toBeGreaterThanOrEqual(2);
  });
});
