import { describe, expect, it, vi } from 'vitest';
import { BoardLoop, afterStep, forwardGrid, boardPresentAt, trackPin, GATED_RETRY_MS, GuardedEngine, LOST_FRAMES, MIN_CONFIDENT_SQUARES, isObstructed } from '../src/loop';
import { CornerSmoother } from '../src/overlay/CornerSmoother';
import { loadCv } from '../src/vision/cv';
import { sampleSquares } from '../src/vision/sampleSquares';
import type { Frame } from '../src/vision/frame';
import type { Engine, UciMove } from '../src/types';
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
  let clock = 0;
  const calls: (GridObservation | null)[] = [];
  let pending: ReturnType<typeof deferred> | null = null;
  const deps = {
    detect: vi.fn((_f: unknown, prev: Corners | null) => (opts.detect ? opts.detect(prev) : C)),
    trackPin: vi.fn((_previous: unknown, _current: unknown, corners: Corners): Corners | null => corners),
    sample: vi.fn(() => grid(opts.confident ?? 64)),
    present: vi.fn(() => true),
    stable: vi.fn((_f: unknown, c: Corners | null) => stable && c !== null),
    onStableGrid: vi.fn((g: GridObservation | null) => {
      calls.push(g);
      return pending ? pending.promise : Promise.resolve();
    }),
    smoother: { push: vi.fn((c: Corners) => c), reset: vi.fn() },
    resetStable: vi.fn(),
    now: () => clock,
  };
  const loop = new BoardLoop<number>(deps);
  return {
    loop,
    deps,
    calls,
    setStable: (v: boolean) => (stable = v),
    setNow: (ms: number) => (clock = ms),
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

  it('salta los fotogramas obstruidos (menos de 48 casillas seguras) y vuelve a muestrear cada segundo', () => {
    let confident = 47;
    const t = setup();
    t.deps.sample.mockImplementation(() => grid(confident));
    t.setStable(true);
    const r = t.loop.step(0);
    expect(r.event).toBe('obstructed');
    t.setNow(GATED_RETRY_MS - 1);
    expect(t.loop.step(1).event).toBeNull();
    expect(t.deps.sample).toHaveBeenCalledTimes(1);
    t.setNow(GATED_RETRY_MS);
    expect(t.loop.step(2).event).toBe('obstructed');
    expect(t.deps.sample).toHaveBeenCalledTimes(2);
    expect(t.calls).toHaveLength(0);
    confident = 64; // el reflejo desaparece sin que nada se mueva
    t.setNow(2 * GATED_RETRY_MS);
    expect(t.loop.step(3).event).toBe('grid');
    expect(t.calls).toHaveLength(1);
    t.setNow(5 * GATED_RETRY_MS);
    t.loop.step(4);
    expect(t.calls).toHaveLength(1); // aceptada: no se repite en el mismo periodo
  });

  it('rearm vuelve a enviar la rejilla del periodo estable y reinicia la estabilidad', async () => {
    const t = setup();
    t.setStable(true);
    t.loop.step(0);
    t.loop.step(1);
    expect(t.calls).toHaveLength(1);
    await tick();
    t.loop.rearm();
    expect(t.deps.resetStable).toHaveBeenCalledTimes(1);
    t.loop.step(2);
    expect(t.calls).toHaveLength(2);
  });

  it('congelado (corrección abierta) no detecta ni da el tablero por perdido', () => {
    const t = setup({ detect: () => null });
    t.loop.step(0);
    t.loop.freeze(true);
    for (let i = 0; i < LOST_FRAMES * 3; i++) {
      const r = t.loop.step(i);
      expect(r.event).toBeNull();
    }
    expect(t.deps.detect).toHaveBeenCalledTimes(1); // solo el primer paso
    expect(t.calls).toHaveLength(0);
    t.loop.freeze(false);
    for (let i = 0; i < LOST_FRAMES; i++) t.loop.step(i);
    expect(t.calls).toEqual([null]);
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
    t.deps.trackPin.mockReturnValue(null);
    for (let i = 1; i < LOST_FRAMES; i++) {
      t.loop.step(i);
      expect(t.loop.corners).toBeNull();
      expect(t.deps.stable).toHaveBeenLastCalledWith(i, null);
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
    t.deps.trackPin.mockReturnValue(null);
    for (let i = 1; i <= LOST_FRAMES; i++) t.loop.step(i);
    expect(t.calls).toHaveLength(1);
    await t.release();
    expect(t.calls).toHaveLength(2);
    expect(t.calls[1]).toBeNull();
  });

  it(`las esquinas fijadas se usan como prev; tras ${LOST_FRAMES} fallos el tablero se pierde y se sueltan`, () => {
    const pinned = shift(C, 7);
    let found: Corners | null = null;
    const t = setup({ detect: () => found });
    t.deps.present.mockReturnValue(false);
    t.loop.setAutoUnpin(true);
    t.loop.pin(pinned, 0);
    expect(t.loop.corners).toEqual(pinned);
    for (let i = 0; i < LOST_FRAMES - 1; i++) t.loop.step(i);
    expect(t.deps.detect.mock.calls.every((c) => c[1] !== null)).toBe(true);
    expect(t.deps.detect.mock.calls[0][1]).toEqual(pinned);
    expect(t.loop.corners).toBeNull();
    expect(t.calls).toHaveLength(0);
    t.loop.step(LOST_FRAMES);
    expect(t.calls).toEqual([null]);
    expect(t.loop.corners).toBeNull();
    expect(t.loop.isPinned).toBe(false);
    // Re-adquisición normal (sin prev).
    found = shift(C, 40);
    t.deps.present.mockReturnValue(true);
    t.deps.detect.mockClear();
    t.loop.step(100);
    expect(t.deps.detect).toHaveBeenCalledWith(100, null);
    expect(t.loop.corners).toEqual(shift(C, 40));
  });

  it.each([{ detection: null }, { detection: shift(C, 30) }])('mantiene la rejilla manual sobre un tablero sin borde con detección $detection', async ({ detection }) => {
    const frame = { width: 120, height: 120, data: new Uint8ClampedArray(120 * 120 * 4) };
    for (let y = 10; y < 110; y++) {
      for (let x = 10; x < 110; x++) {
        const light = (Math.floor((x - 10) / 12.5) + Math.floor((y - 10) / 12.5)) % 2;
        const i = (y * frame.width + x) * 4;
        frame.data.fill(light ? 200 : 40, i, i + 3);
      }
    }
    const t = setup({ detect: () => detection });
    const loop = new BoardLoop({ ...t.deps, present: boardPresentAt });
    loop.pin(C, frame);
    for (let period = 0; period < 3; period++) {
      t.setStable(false);
      loop.step(frame);
      t.setStable(true);
      for (let i = 0; i < 4 * LOST_FRAMES; i++) loop.step(frame);
      await tick();
      expect(loop.corners).toEqual(C);
      expect(loop.isPinned).toBe(true);
      expect(t.calls).toEqual(Array(period + 1).fill(grid(64)));
      loop.setAutoUnpin(true);
    }
    frame.data.fill(128);
    t.deps.trackPin.mockReturnValue(null);
    for (let i = 1; i < LOST_FRAMES; i++) expect(loop.step(frame).event).toBeNull();
    expect(loop.step(frame).event).toBe('lost');
    expect(loop.isPinned).toBe(false);
  });

  it('conserva las esquinas editables durante una pérdida real en waiting-start', async () => {
    let detection: Corners | null = null;
    const t = setup({ detect: () => detection });
    t.loop.pin(C, 0);
    t.deps.trackPin.mockReturnValue(null);
    for (let i = 0; i < 2 * LOST_FRAMES; i++) t.loop.step(i);
    expect(t.calls).toEqual([null]);
    expect(t.loop.isPinned).toBe(true);
    expect(t.loop.editablePin).toEqual(C);
    await tick();
    const attempts = t.deps.trackPin.mock.calls.length;
    t.loop.step(29);
    expect(t.deps.trackPin).toHaveBeenCalledTimes(attempts);
    detection = C;
    t.setStable(true);
    expect(t.loop.step(30).event).toBe('grid');
  });

  it('fuera de waiting-start suelta las esquinas en cuanto una detección coincide', () => {
    let next: Corners = shift(C, 30);
    const t = setup({ detect: () => next });
    t.loop.pin(C, 0);
    t.loop.setAutoUnpin(true);
    t.loop.step(0);
    expect(t.loop.isPinned).toBe(true); // no coincide: sigue fijada
    next = shift(C, 1);
    t.loop.step(1);
    expect(t.loop.isPinned).toBe(false);
    expect(t.loop.corners).toEqual(shift(C, 1));
  });

  it('con esquinas fijadas sigue el pulso pero no salta a otro cuadrilátero', () => {
    // C mide 100 px de lado: casilla de 12.5 px, umbral 0.2 casillas = 2.5 px.
    let next: Corners = shift(C, 6); // 6 px: otro cuadrilátero (p. ej. el marco)
    const t = setup({ detect: () => next });
    t.loop.pin(C, 0);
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
    t.loop.pin(shift(C, 3), 0);
    expect(t.deps.smoother.reset).toHaveBeenCalled();
    t.loop.step(1);
    expect(t.calls).toHaveLength(2);
  });

  const manual: Corners = [{ x: 30, y: 30 }, { x: 110, y: 30 }, { x: 110, y: 110 }, { x: 30, y: 110 }];
  function board(dx: number, covered = false, firstCoveredFile = 0) {
    const width = 160;
    const data = new Uint8ClampedArray(width * width * 4).fill(128);
    for (let y = 0; y < 80; y++) {
      for (let x = 0; x < 80; x++) {
        const col = Math.floor(x / 10);
        const row = Math.floor(y / 10);
        const piece = (row < 2 || row > 5) && Math.hypot(x % 10 - 5, y % 10 - 5) < 3;
        const value = covered && col >= firstCoveredFile && col < firstCoveredFile + 4 ? 128 : piece ? (row < 2 ? 8 : 248) : (row + col) % 2 ? 40 : 200;
        const i = ((30 + y) * width + 30 + dx + x) * 4;
        data.fill(value, i, i + 3);
      }
    }
    return { width, height: width, data };
  }

  it.each([10, 20])('tracks a horizontal shift of %i px before sampling or drawing', dx => {
    const t = setup({ detect: () => null });
    const loop = new BoardLoop({ ...t.deps, present: boardPresentAt, trackPin });
    loop.pin(manual, board(0));
    loop.step(board(0));
    t.setStable(true);
    const frame = board(dx);
    expect(loop.step(frame).event).toBe('grid');
    const moved = manual.map(p => ({ x: p.x + dx, y: p.y }));
    expect(loop.corners).toEqual(moved);
    expect(t.deps.sample).toHaveBeenCalledWith(frame, moved);
  });

  it.each([10, 20])('verifies a %i px shift on the first miss after auto-unpin', async dx => {
    await loadCv();
    let detected: Corners | null = manual;
    const t = setup({ detect: () => detected });
    const sample = vi.fn((f: Frame, c: Corners) => sampleSquares(f, c, 'screen'));
    const loop = new BoardLoop({ ...t.deps, present: boardPresentAt, trackPin, sample });
    loop.pin(manual, board(0));
    loop.setAutoUnpin(true);
    loop.step(board(0));
    expect(loop.isPinned).toBe(false);
    detected = null;
    t.setStable(true);
    const frame = board(dx);
    const moved = manual.map(p => ({ x: p.x + dx, y: p.y })) as Corners;
    const result = loop.step(frame);
    expect(sample).not.toHaveBeenCalledWith(frame, manual);
    if (result.corners) {
      expect(result.corners).toEqual(moved);
      expect(sample).toHaveBeenCalledWith(frame, moved);
      expect(t.calls).toEqual([sampleSquares(frame, moved, 'screen')]);
    } else {
      expect(sample).not.toHaveBeenCalled();
      expect(t.calls).toEqual([]);
    }
  });

  function motionProbe() {
    let detection: Corners | null = manual;
    const t = setup({ detect: () => detection });
    const sample = vi.fn((frame: Frame, corners: Corners) => sampleSquares(frame, corners, 'screen'));
    const loop = new BoardLoop({ ...t.deps, present: boardPresentAt, trackPin, sample, smoother: new CornerSmoother() });
    loop.pin(manual, board(0));
    loop.setAutoUnpin(true);
    loop.step(board(0));
    expect(loop.isPinned).toBe(false);
    loop.step(board(0)); // Seed the contour smoother before the outage.
    detection = null;
    return { ...t, loop, sample, detectAt: (c: Corners) => { detection = c; } };
  }

  it('draws and samples the reacquired contour at x=48 after nine tracked frames', async () => {
    await loadCv();
    const t = motionProbe();
    for (let dx = 2; dx <= 18; dx += 2) {
      expect(t.loop.step(board(dx)).corners?.[0].x).toBeCloseTo(30 + dx);
    }
    const moved = manual.map(p => ({ x: p.x + 18, y: p.y })) as Corners;
    t.detectAt(moved);
    t.setStable(true);
    const frame = board(18);
    const result = t.loop.step(frame);
    expect(result.corners).toEqual(moved);
    expect(t.sample).toHaveBeenCalledWith(frame, moved);
    expect(result.event).toBe('grid');
  });

  it('keeps tracking cycling translations throughout a contour outage', async () => {
    await loadCv();
    const t = motionProbe();
    for (let i = 1; i <= 2 * LOST_FRAMES; i++) {
      const dx = i % 3;
      expect(t.loop.step(board(dx)).corners?.[0].x).toBe(30 + dx);
    }
    t.setStable(true);
    expect(t.loop.step(board(0)).event).toBe('grid');
    expect(t.calls).toHaveLength(1);
  });

  it('serves the visible dark-piece cluster with an exact contour', async () => {
    await loadCv();
    const frame = board(0);
    for (let y = 0; y < 20; y++) {
      for (let x = 40; x < 80; x++) {
        const col = Math.floor(x / 10), row = Math.floor(y / 10);
        const occupied = row === 1 || col === 5 || col === 6;
        const disc = occupied && Math.hypot(x % 10 - 5, y % 10 - 5) < 4.4;
        const offset = 4 * ((30 + y) * frame.width + 30 + x);
        frame.data.fill(disc ? 8 : (row + col) % 2 ? 40 : 200, offset, offset + 3);
      }
    }
    const t = setup({ detect: () => manual });
    const loop = new BoardLoop({ ...t.deps, present: boardPresentAt,
      sample: (f: Frame, c: Corners) => sampleSquares(f, c, 'screen') });
    t.setStable(true);
    for (let i = 0; i <= LOST_FRAMES; i++) loop.step(frame);
    expect(t.calls).toEqual([sampleSquares(frame, manual, 'screen')]);
    expect(loop.corners).toEqual(manual);
  });

  it('suppresses sampling during localized glare and resumes when it clears', async () => {
    const wood = board(0);
    const glare = board(0);
    for (let y = 0; y < 80; y++) {
      for (let x = 0; x < 80; x++) {
        const offset = 4 * ((30 + y) * wood.width + 30 + x);
        const grain = wood.data[offset] + 12 * Math.sin(x / 4 + y / 12);
        wood.data.fill(grain, offset, offset + 3);
        const spot = 480 * Math.exp(-((x - 20) ** 2 + (y - 20) ** 2) / (2 * 20 ** 2));
        glare.data.fill(grain + spot, offset, offset + 3);
      }
    }
    const t = setup({ detect: () => manual });
    const loop = new BoardLoop({ ...t.deps, present: boardPresentAt });
    t.setStable(true);
    expect(loop.step(wood).event).toBe('grid');
    await tick();
    for (let i = 0; i <= LOST_FRAMES; i++) {
      expect(loop.step(glare)).toMatchObject({ corners: manual, event: 'obstructed' });
    }
    expect(t.deps.sample).toHaveBeenCalledTimes(1);
    expect(loop.step(wood).event).toBe('grid');
    expect(t.calls).toEqual([grid(64), grid(64)]);
  });

  it.each([[0, 0], [4, 0], [0, 4], [4, 4]])('rejects a gray quadrant at file %i, rank %i', (col, row) => {
    const frame = board(0);
    for (let y = 30 + 10 * row; y < 70 + 10 * row; y++) {
      const start = 4 * (frame.width * y + 30 + 10 * col);
      frame.data.fill(128, start, start + 40 * 4);
    }
    const t = setup({ detect: () => manual });
    const loop = new BoardLoop({ ...t.deps, present: boardPresentAt, trackPin });
    loop.pin(manual, board(0));
    t.setStable(true);
    for (let i = 0; i <= LOST_FRAMES; i++) {
      expect(loop.step(frame)).toMatchObject({ corners: manual, event: 'obstructed' });
      expect(t.calls).toEqual([]);
    }
    expect(t.deps.sample).not.toHaveBeenCalled();
    expect(t.calls).toEqual([]);
  });

  it('tracks motion between releasing a handle and processing the next frame', () => {
    const t = setup({ detect: () => null });
    const loop = new BoardLoop({ ...t.deps, present: boardPresentAt, trackPin });
    loop.pin(manual, board(0));
    t.setStable(true);
    const frame = board(-20);
    const moved = manual.map(p => ({ x: p.x - 20, y: p.y }));
    expect(loop.step(frame).corners).toEqual(moved);
    expect(t.deps.sample).toHaveBeenCalledWith(frame, moved);
  });

  it.each([0, 1, 2, 3, 4])('rejects four covered files starting at file %i after auto-unpin', first => {
    let detected: Corners | null = manual;
    const t = setup({ detect: () => detected });
    const loop = new BoardLoop({ ...t.deps, present: boardPresentAt, trackPin });
    loop.pin(manual, board(0));
    loop.setAutoUnpin(true);
    loop.step(board(0));
    expect(loop.isPinned).toBe(false);
    detected = null;
    t.setStable(true);
    const frame = board(0, true, first);
    expect(boardPresentAt(frame, manual)).toBe(false);
    loop.step(frame);
    expect(t.calls).toEqual([]);
    expect(loop.corners).toBeNull();
  });

  it.each([{ detection: null }, { detection: manual }])('blocks a four-file cover with pieces even with detection $detection', ({ detection }) => {
    const t = setup({ detect: () => detection });
    const loop = new BoardLoop({ ...t.deps, present: boardPresentAt, trackPin });
    loop.pin(manual, board(0));
    loop.step(board(0));
    loop.setAutoUnpin(true);
    t.setStable(true);
    for (let i = 0; i < LOST_FRAMES + 2; i++) {
      expect(boardPresentAt(board(0, true), manual)).toBe(false);
      loop.step(board(0, true));
      expect(loop.corners).toEqual(detection);
    }
    expect(t.deps.sample).not.toHaveBeenCalled();
    expect(t.calls).toEqual(detection ? [] : [null]);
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

describe('GuardedEngine', () => {
  const move: UciMove = { from: 'e2', to: 'e4' };
  function fakeEngine() {
    return {
      init: vi.fn<() => Promise<void>>(() => Promise.resolve()),
      bestMove: vi.fn<(f: string, t: number) => Promise<UciMove>>(() => Promise.resolve(move)),
      stop: vi.fn(),
    } satisfies Engine;
  }
  function guard(inner: ReturnType<typeof fakeEngine>) {
    const events: string[] = [];
    const g = new GuardedEngine(inner, {
      onFailure: () => events.push('failure'),
      onRecovered: () => events.push('recovered'),
      onDead: () => events.push('dead'),
    });
    return { g, events };
  }

  it('declares a stalled recovery dead once and reports a late successful init as recovered (N3)', async () => {
    vi.useFakeTimers();
    try {
      const pending = deferred();
      const inner = fakeEngine();
      inner.bestMove.mockRejectedValue(new Error('worker died'));
      inner.init.mockReturnValue(pending.promise);
      const { g, events } = guard(inner);
      await expect(g.bestMove('fen', 100)).rejects.toThrow();
      await vi.advanceTimersByTimeAsync(20000);
      expect(events).toEqual(['failure', 'dead']);
      pending.resolve();
      await vi.advanceTimersByTimeAsync(0);
      // El motor sí arrancó: se quita el aviso de error (una sola vez).
      expect(events).toEqual(['failure', 'dead', 'recovered']);
      inner.bestMove.mockResolvedValue(move);
      await expect(g.bestMove('fen', 100)).resolves.toEqual(move);
    } finally {
      vi.useRealTimers();
    }
  });

  it('un init tardío de un reinicio ya sustituido no anuncia recuperación', async () => {
    vi.useFakeTimers();
    try {
      const first = deferred();
      const inner = fakeEngine();
      inner.bestMove.mockRejectedValue(new Error('worker died'));
      inner.init.mockReturnValueOnce(first.promise);
      const { g, events } = guard(inner);
      await expect(g.bestMove('fen', 100)).rejects.toThrow();
      await vi.advanceTimersByTimeAsync(20000);
      expect(events).toEqual(['failure', 'dead']);
      await expect(g.bestMove('fen', 100)).rejects.toThrow(); // ya muerto: invalida el worker
      first.resolve();
      await vi.advanceTimersByTimeAsync(0);
      expect(events).not.toContain('recovered');
    } finally {
      vi.useRealTimers();
    }
  });

  it('deja pasar las búsquedas correctas', async () => {
    const inner = fakeEngine();
    const { g, events } = guard(inner);
    await expect(g.bestMove('fen', 100)).resolves.toEqual(move);
    expect(events).toEqual([]);
  });

  it('si una búsqueda falla, reinicia el motor una vez y avisa al recuperarse', async () => {
    const inner = fakeEngine();
    inner.bestMove.mockRejectedValueOnce(new Error('worker died'));
    const { g, events } = guard(inner);
    await expect(g.bestMove('fen', 100)).rejects.toThrow('worker died');
    await tick();
    expect(inner.init).toHaveBeenCalledTimes(1);
    expect(events).toEqual(['failure', 'recovered']);
  });

  it('si el reinicio falla, avisa de que el motor no está disponible', async () => {
    const inner = fakeEngine();
    inner.bestMove.mockRejectedValue(new Error('worker died'));
    inner.init.mockRejectedValue(new Error('no wasm'));
    const { g, events } = guard(inner);
    await expect(g.bestMove('fen', 100)).rejects.toThrow();
    await tick();
    expect(events).toEqual(['failure', 'dead']);
  });

  it('si vuelve a fallar justo después de recuperarse, no reintenta en bucle', async () => {
    const inner = fakeEngine();
    inner.bestMove.mockRejectedValue(new Error('worker died'));
    const { g, events } = guard(inner);
    await expect(g.bestMove('fen', 100)).rejects.toThrow();
    await tick();
    await expect(g.bestMove('fen', 100)).rejects.toThrow();
    await tick();
    expect(inner.init).toHaveBeenCalledTimes(1);
    expect(events).toEqual(['failure', 'recovered', 'failure', 'dead']);
    // Una búsqueda correcta rearma la recuperación.
    inner.bestMove.mockResolvedValueOnce(move);
    await g.bestMove('fen', 100);
    inner.bestMove.mockRejectedValueOnce(new Error('again'));
    await expect(g.bestMove('fen', 100)).rejects.toThrow();
    await tick();
    expect(inner.init).toHaveBeenCalledTimes(2);
  });

  it('una búsqueda detenida por la sesión no es un fallo', async () => {
    const inner = fakeEngine();
    let reject!: (e: Error) => void;
    inner.bestMove.mockImplementation(() => new Promise((_, r) => (reject = r)));
    inner.stop.mockImplementation(() => reject(new Error('Search stopped')));
    const { g, events } = guard(inner);
    const p = g.bestMove('fen', 100);
    g.stop();
    await expect(p).rejects.toThrow('Search stopped');
    await tick();
    expect(inner.init).not.toHaveBeenCalled();
    expect(events).toEqual([]);
  });

  it('una búsqueda que no responde se da por fallida (nunca "Pensando…" para siempre)', async () => {
    vi.useFakeTimers();
    try {
      const inner = fakeEngine();
      inner.bestMove.mockImplementation(() => new Promise(() => {}));
      const { g, events } = guard(inner);
      const p = g.bestMove('fen', 1000);
      const caught = p.catch((e: Error) => e.message);
      await vi.advanceTimersByTimeAsync(1000 + 5000);
      expect(await caught).toMatch(/no respondió/);
      expect(inner.stop).toHaveBeenCalled();
      expect(events[0]).toBe('failure');
    } finally {
      vi.useRealTimers();
    }
  });
});

it('un tablero de 320 por 80 nunca llega a inferencia', () => {
  const t = setup({ detect: () => [{x:0,y:0},{x:320,y:0},{x:320,y:80},{x:0,y:80}] });
  t.setStable(true);
  for (let i=0; i<20; i++) t.loop.step(i);
  expect(t.calls).toHaveLength(0);
});
it.each([true,false])('al saltar con o sin hueco usa una única geometría verificada (%s)', gap => {
  const t = setup();
  const loop = new BoardLoop({...t.deps, smoother: new CornerSmoother()});
  loop.step(0);
  if (gap) {
    t.deps.detect.mockReturnValue(null);
    t.deps.trackPin.mockReturnValue(null);
    loop.step(1);
  }
  const moved = shift(C,18);
  t.deps.detect.mockReturnValue(moved);
  t.setStable(true);
  expect(loop.step(2).corners).toEqual(moved);
  expect(t.deps.present).toHaveBeenLastCalledWith(2,moved);
  expect(t.deps.sample).toHaveBeenLastCalledWith(2,moved);
});

describe('seguimiento manual con giro de muñeca (I2)', () => {
  const SIZE = 240;
  const CELL = 15;
  const CENTER = 120;
  /** Tablero sin borde de 8×8 casillas girado `deg` grados sobre su centro, con piezas y un marco de madera alrededor (distractor). */
  function rotated(deg: number, dx = 0) {
    const a = (deg * Math.PI) / 180;
    const cos = Math.cos(a), sin = Math.sin(a);
    const data = new Uint8ClampedArray(SIZE * SIZE * 4);
    for (let y = 0; y < SIZE; y++) {
      for (let x = 0; x < SIZE; x++) {
        // Coordenadas del tablero (en casillas, 0..8) del píxel: giro inverso.
        const rx = x + 0.5 - CENTER - dx, ry = y + 0.5 - CENTER;
        const u = (cos * rx + sin * ry) / CELL + 4;
        const v = (-sin * rx + cos * ry) / CELL + 4;
        let value = 128;
        if (u >= 0 && u < 8 && v >= 0 && v < 8) {
          const col = Math.floor(u), row = Math.floor(v);
          const piece = (row < 2 || row > 5) && Math.hypot((u % 1) - 0.5, (v % 1) - 0.5) < 0.3;
          value = piece ? (row < 2 ? 8 : 248) : (row + col) % 2 ? 40 : 200;
        } else if (u >= -1.2 && u < 9.2 && v >= -1.2 && v < 9.2) {
          value = 90 + 10 * Math.sin(u * 3); // marco con veta
        }
        const i = (y * SIZE + x) * 4;
        data.fill(value, i, i + 3);
        data[i + 3] = 255;
      }
    }
    return { width: SIZE, height: SIZE, data };
  }
  function truth(deg: number, dx = 0): Corners {
    const a = (deg * Math.PI) / 180;
    const half = 4 * CELL;
    return ([[-half, -half], [half, -half], [half, half], [-half, half]] as const).map(([px, py]) => ({
      x: CENTER + dx + Math.cos(a) * px - Math.sin(a) * py,
      y: CENTER + Math.sin(a) * px + Math.cos(a) * py,
    })) as Corners;
  }
  const error = (a: Corners, b: Corners) => Math.max(...a.map((p, i) => Math.hypot(p.x - b[i].x, p.y - b[i].y)));

  it.each([0, 2, 3, 5, 8, 10])('un giro directo de %i° mantiene las casillas alineadas', (deg) => {
    const t = setup({ detect: () => null });
    const loop = new BoardLoop({ ...t.deps, present: boardPresentAt, trackPin });
    loop.pin(truth(0), rotated(0));
    t.setStable(true);
    const frame = rotated(deg, 3);
    const r = loop.step(frame);
    expect(r.corners).not.toBeNull();
    expect(error(r.corners!, truth(deg, 3))).toBeLessThan(0.2 * CELL);
    expect(r.event).toBe('grid');
    expect(t.deps.sample).toHaveBeenCalledWith(frame, r.corners);
  });

  it('un barrido gradual de 0 a 10° no pierde el tablero ni se desalinea', () => {
    const t = setup({ detect: () => null });
    const loop = new BoardLoop({ ...t.deps, present: boardPresentAt, trackPin });
    loop.pin(truth(0), rotated(0));
    for (let deg = 0; deg <= 10; deg += 0.5) {
      const r = loop.step(rotated(deg));
      expect(r.event, `${deg}°`).not.toBe('lost');
      expect(error(r.corners!, truth(deg)), `${deg}°`).toBeLessThan(0.2 * CELL);
    }
    expect(loop.isPinned).toBe(true);
  });
});

describe('enlace bucle ↔ sesión compartido por la app y la reproducción', () => {
  const consumer = (s: string) => ({
    state: { s },
    onStableGrid: vi.fn(async () => {}),
    invalidateVision: vi.fn(),
  });

  it('una lectura descartada en un periodo estable quita el consejo; un tapado en movimiento no', () => {
    const c = consumer('your-turn');
    afterStep(c, { event: 'obstructed', stable: false } as any);
    expect(c.invalidateVision).not.toHaveBeenCalled();
    afterStep(c, { event: 'obstructed', stable: true } as any);
    afterStep(c, { event: 'grid', stable: true } as any);
    expect(c.invalidateVision).toHaveBeenCalledTimes(1);
  });

  it('reintenta el periodo estable tras una rejilla no entendida o que aún no es la inicial', async () => {
    for (const [s, retries] of [['unresolved', 1], ['waiting-start', 1], ['your-turn', 0]] as const) {
      const c = consumer(s);
      const loop = { retryStable: vi.fn() };
      const forward = forwardGrid(() => c, () => loop);
      await forward({} as any);
      await forward(null);
      expect(c.onStableGrid).toHaveBeenCalledTimes(2);
      expect(loop.retryStable).toHaveBeenCalledTimes(retries);
    }
  });
});
