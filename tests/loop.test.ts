import { describe, expect, it, vi } from 'vitest';
import { BoardLoop, LOST_FRAMES, MIN_CONFIDENT_SQUARES, isObstructed } from '../src/loop';
import type { Corners, GridObservation } from '../src/types';

const C: Corners = [{ x: 10, y: 10 }, { x: 110, y: 10 }, { x: 110, y: 110 }, { x: 10, y: 110 }];
const shift = (c: Corners, d: number) => c.map((p) => ({ x: p.x + d, y: p.y + d })) as Corners;

function grid(confident: number): GridObservation {
  return Array.from({ length: 64 }, (_, i) => ({ cell: 'empty' as const, confidence: i < confident ? 0.5 : 0.49 }));
}

/** Entre fotogramas reales pasa una tarea completa: deja terminar las llamadas resueltas. */
const tick = () => new Promise((r) => setTimeout(r, 0));

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => (resolve = r));
  return { promise, resolve };
}

function setup(opts: { detect?: (prev: Corners | null) => Corners | null; confident?: number } = {}) {
  let stable = false;
  const calls: (GridObservation | null)[] = [];
  let pending: ReturnType<typeof deferred> | null = null;
  const deps = {
    detect: vi.fn((_f: unknown, prev: Corners | null) => (opts.detect ? opts.detect(prev) : C)),
    sample: vi.fn(() => grid(opts.confident ?? 64)),
    stable: vi.fn((_f: unknown, c: Corners | null) => stable && c !== null),
    onStableGrid: vi.fn((g: GridObservation | null) => {
      calls.push(g);
      return pending ? pending.promise : Promise.resolve();
    }),
    smoother: { push: vi.fn((c: Corners) => c), reset: vi.fn() },
  };
  const loop = new BoardLoop<number>(deps);
  return {
    loop,
    deps,
    calls,
    setStable: (v: boolean) => (stable = v),
    block: () => (pending = deferred()),
    release: async () => {
      const p = pending!;
      pending = null;
      p.resolve();
      await new Promise((r) => setTimeout(r, 0));
    },
  };
}

describe('isObstructed', () => {
  it(`exige al menos ${MIN_CONFIDENT_SQUARES} casillas con confianza ≥ 0.5`, () => {
    expect(MIN_CONFIDENT_SQUARES).toBe(48);
    expect(isObstructed(grid(47))).toBe(true);
    expect(isObstructed(grid(48))).toBe(false);
  });
});

describe('BoardLoop', () => {
  it('llama a onStableGrid solo en la transición a estable', async () => {
    const t = setup();
    t.loop.step(0);
    expect(t.calls).toHaveLength(0);
    t.setStable(true);
    for (let i = 0; i < 5; i++) t.loop.step(i);
    expect(t.calls).toHaveLength(1);
    expect(t.deps.sample).toHaveBeenCalledTimes(1);
    await tick();
    t.setStable(false);
    t.loop.step(9);
    t.setStable(true);
    t.loop.step(10);
    t.loop.step(11);
    expect(t.calls).toHaveLength(2);
  });

  it('salta los fotogramas obstruidos (menos de 48 casillas seguras) sin reintentar en el mismo periodo', () => {
    const t = setup({ confident: 47 });
    t.setStable(true);
    const r = t.loop.step(0);
    t.loop.step(1);
    expect(r.event).toBe('obstructed');
    expect(t.calls).toHaveLength(0);
    expect(t.deps.sample).toHaveBeenCalledTimes(1);
  });

  it('descarta la rejilla estable mientras otra se procesa y la sirve al terminar si sigue estable', async () => {
    const t = setup();
    t.block();
    t.setStable(true);
    t.loop.step(0);
    expect(t.calls).toHaveLength(1);
    t.setStable(false);
    t.loop.step(1);
    t.setStable(true);
    const r = t.loop.step(2); // nuevo periodo, pero hay una llamada en curso
    expect(r.event).toBe('busy');
    expect(t.calls).toHaveLength(1);
    expect(t.deps.sample).toHaveBeenCalledTimes(1);
    await t.release();
    t.loop.step(3);
    expect(t.calls).toHaveLength(2);
    t.loop.step(4);
    expect(t.calls).toHaveLength(2);
  });

  it('pasa las esquinas suavizadas al detector de estabilidad y como prev', () => {
    const t = setup();
    t.deps.smoother.push.mockImplementation((c: Corners) => shift(c, 1));
    t.loop.step(0);
    t.loop.step(1);
    expect(t.deps.stable).toHaveBeenLastCalledWith(1, shift(C, 1));
    expect(t.deps.detect).toHaveBeenLastCalledWith(1, shift(C, 1));
    expect(t.loop.corners).toEqual(shift(C, 1));
  });

  it('si falla el seguimiento con prev, reintenta una vez sin prev', () => {
    const other = shift(C, 50);
    const t = setup({ detect: (prev) => (prev ? null : other) });
    t.loop.step(0); // sin prev → C? no: detect(null) → other
    expect(t.loop.corners).toEqual(other);
    t.deps.detect.mockClear();
    t.loop.step(1);
    expect(t.deps.detect).toHaveBeenCalledTimes(2);
    expect(t.deps.detect.mock.calls[0][1]).toEqual(other);
    expect(t.deps.detect.mock.calls[1][1]).toBeNull();
  });

  it(`declara el tablero perdido tras ${LOST_FRAMES} fotogramas nulos: onStableGrid(null) una vez y reinicia el suavizado`, async () => {
    let seen = true;
    const t = setup({ detect: () => (seen ? C : null) });
    t.loop.step(0);
    seen = false;
    for (let i = 1; i < LOST_FRAMES; i++) {
      t.loop.step(i);
      expect(t.loop.corners).toEqual(C); // mantiene las esquinas previas
      expect(t.deps.stable).toHaveBeenLastCalledWith(i, C);
    }
    expect(t.calls).toHaveLength(0);
    t.loop.step(LOST_FRAMES);
    expect(t.loop.corners).toBeNull();
    expect(t.deps.stable).toHaveBeenLastCalledWith(LOST_FRAMES, null);
    expect(t.calls).toEqual([null]);
    expect(t.deps.smoother.reset).toHaveBeenCalledTimes(1);
    for (let i = 0; i < 20; i++) t.loop.step(100 + i);
    expect(t.calls).toEqual([null]);
    await tick();
    seen = true;
    t.loop.step(200);
    expect(t.loop.corners).toEqual(C);
    seen = false;
    for (let i = 0; i < LOST_FRAMES; i++) t.loop.step(300 + i);
    expect(t.calls).toEqual([null, null]);
  });

  it('si el tablero se pierde con una llamada en curso, avisa al terminar', async () => {
    let seen = true;
    const t = setup({ detect: () => (seen ? C : null) });
    t.block();
    t.setStable(true);
    t.loop.step(0);
    seen = false;
    for (let i = 1; i <= LOST_FRAMES; i++) t.loop.step(i);
    expect(t.calls).toHaveLength(1);
    await t.release();
    expect(t.calls).toHaveLength(2);
    expect(t.calls[1]).toBeNull();
  });

  it('las esquinas fijadas a mano se usan como prev y nunca se pierden', () => {
    const pinned = shift(C, 7);
    const t = setup({ detect: () => null });
    t.loop.pin(pinned);
    expect(t.loop.corners).toEqual(pinned);
    for (let i = 0; i < LOST_FRAMES * 2; i++) t.loop.step(i);
    expect(t.deps.detect.mock.calls.every((c) => c[1] !== null)).toBe(true);
    expect(t.deps.detect.mock.calls[0][1]).toEqual(pinned);
    expect(t.loop.corners).toEqual(pinned);
    expect(t.calls).toHaveLength(0);
    t.loop.unpin();
    for (let i = 0; i < LOST_FRAMES; i++) t.loop.step(i);
    expect(t.calls).toEqual([null]);
  });

  it('con esquinas fijadas sigue el pulso pero no salta a otro cuadrilátero', () => {
    // C mide 100 px de lado: casilla de 12.5 px, umbral 0.2 casillas = 2.5 px.
    let next: Corners = shift(C, 6); // 6 px: otro cuadrilátero (p. ej. el marco)
    const t = setup({ detect: () => next });
    t.loop.pin(C);
    t.loop.step(0);
    expect(t.loop.corners).toEqual(C);
    next = shift(C, 1); // temblor de la mano
    t.loop.step(1);
    expect(t.loop.corners).toEqual(shift(C, 1));
    expect(t.deps.detect).toHaveBeenLastCalledWith(1, C);
    next = shift(C, 2);
    t.loop.step(2);
    expect(t.loop.corners).toEqual(shift(C, 2));
    expect(t.deps.detect).toHaveBeenLastCalledWith(2, shift(C, 1));
  });

  it('fijar reinicia el suavizado y el periodo estable', async () => {
    const t = setup();
    t.setStable(true);
    t.loop.step(0);
    expect(t.calls).toHaveLength(1);
    await tick();
    t.loop.pin(shift(C, 3));
    expect(t.deps.smoother.reset).toHaveBeenCalled();
    t.loop.step(1);
    expect(t.calls).toHaveLength(2);
  });

  it('exclusive serializa las acciones del usuario con las llamadas a la sesión', async () => {
    const t = setup();
    t.block();
    t.setStable(true);
    t.loop.step(0);
    const order: string[] = [];
    const done = t.loop.exclusive(async () => { order.push('correction'); });
    await Promise.resolve();
    expect(order).toEqual([]);
    expect(t.loop.busy).toBe(true);
    await t.release();
    await done;
    expect(order).toEqual(['correction']);
    expect(t.loop.busy).toBe(false);
  });
});
