import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { getCv, loadCv, matFromFrame, MatScope } from '../../src/vision/cv';
import { detectBoard } from '../../src/vision/detectBoard';
import { sampleSquares } from '../../src/vision/sampleSquares';
import { boardPerspective, boardTopdown, noiseFrames } from '../fixtures/make';

beforeAll(async () => {
  await loadCv();
}, 60_000);

/**
 * Instrumenta OpenCV: cuenta cada objeto reservado (Mat, MatVector, Mat.ones, matFromArray y
 * los Mat que devuelve MatVector.get) y cuántas veces se borra. Puede hacer fallar la reserva
 * número `failAlloc` (sin crear nada, como un fallo de memoria) o una operación de OpenCV.
 */
function instrument(opts: { failAlloc?: number; failOp?: string } = {}) {
  const cv = getCv() as any;
  const deletes = new Map<object, number>();
  let allocs = 0;
  const saved: [string, unknown][] = [];
  const patch = (name: string, value: unknown) => {
    saved.push([name, cv[name]]);
    cv[name] = value;
  };
  const before = () => {
    allocs++;
    if (allocs === opts.failAlloc) throw new Error('reserva fallida (inyectada)');
  };
  const track = <T extends object>(obj: T): T => {
    if (deletes.has(obj)) return obj;
    deletes.set(obj, 0);
    const original = (obj as any).delete.bind(obj);
    (obj as any).delete = () => {
      deletes.set(obj, deletes.get(obj)! + 1);
      original();
    };
    if (typeof (obj as any).get === 'function' && typeof (obj as any).size === 'function') {
      const get = (obj as any).get.bind(obj);
      (obj as any).get = (i: number) => {
        before();
        return track(get(i));
      };
    }
    return obj;
  };
  const wrapClass = (Real: any) =>
    new Proxy(Real, {
      construct(target, args) {
        before();
        return track(Reflect.construct(target, args));
      },
      get(target, prop, receiver) {
        const value = Reflect.get(target, prop, receiver);
        if (prop === 'ones' || prop === 'zeros' || prop === 'eye') {
          return (...args: unknown[]) => {
            before();
            return track(value.apply(target, args));
          };
        }
        return value;
      },
    });
  patch('Mat', wrapClass(cv.Mat));
  patch('MatVector', wrapClass(cv.MatVector));
  const matFromArray = cv.matFromArray;
  patch('matFromArray', (...args: unknown[]) => {
    before();
    return track(matFromArray(...args));
  });
  if (opts.failOp) {
    patch(opts.failOp, () => {
      throw new Error(`${opts.failOp} falló (inyectado)`);
    });
  }
  return {
    get allocs() {
      return allocs;
    },
    /** Objetos reservados que no se borraron exactamente una vez. */
    leaks: () => [...deletes.values()].filter((n) => n !== 1).length,
    tracked: () => deletes.size,
    restore: () => {
      for (const [name, value] of saved.reverse()) cv[name] = value;
    },
  };
}

let active: ReturnType<typeof instrument> | null = null;
afterEach(() => {
  active?.restore();
  active = null;
});
const run = (opts: Parameters<typeof instrument>[0]) => (active = instrument(opts));

describe('limpieza de Mat en los caminos de excepción (I5)', () => {
  let frame: ReturnType<typeof boardTopdown>['frame'];
  let corners: ReturnType<typeof boardTopdown>['corners'];
  beforeAll(() => {
    ({ frame, corners } = boardTopdown());
  });

  it('matFromFrame rechaza un búfer de longitud incorrecta antes de reservar nada', () => {
    const t = run({});
    const scope = new MatScope();
    expect(() => matFromFrame(getCv(), { ...frame, data: frame.data.subarray(4) }, scope)).toThrow(/bytes/);
    expect(t.allocs).toBe(0);
    scope.release();
  });

  it('releases a cluttered frame before wrapping individual native contours', () => {
    const noisy = noiseFrames(640, 360).next().value;
    const t = run({});
    expect(detectBoard(noisy, null)).toBeNull();
    expect(t.tracked()).toBeLessThan(10);
    expect(t.leaks()).toBe(0);
  });

  it('sin fallos cada objeto reservado se borra una vez', () => {
    const t = run({});
    expect(detectBoard(frame, null)).not.toBeNull();
    sampleSquares(frame, corners, 'screen');
    expect(t.tracked()).toBeGreaterThan(5);
    expect(t.leaks()).toBe(0);
  });

  it('detectBoard: una reserva que falla en cualquier punto no deja nada sin borrar', () => {
    const perspective = boardPerspective().frame;
    const probe = run({});
    detectBoard(perspective, null);
    const total = probe.allocs;
    probe.restore();
    active = null;
    const points = [...new Set([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, Math.floor(total / 2), total - 1, total])];
    for (const n of points) {
      const t = run({ failAlloc: n });
      expect(() => detectBoard(perspective, null), `reserva ${n}/${total}`).toThrow(/inyectada/);
      expect(t.leaks(), `reserva ${n}/${total}`).toBe(0);
      t.restore();
      active = null;
    }
  });

  it.each(['cvtColor', 'Canny', 'findContours', 'convexHull', 'approxPolyDP', 'warpPerspective'])(
    'detectBoard: si %s lanza, cada objeto reservado se borra una vez',
    (op) => {
      const t = run({ failOp: op });
      expect(() => detectBoard(frame, null)).toThrow(/inyectado/);
      expect(t.tracked()).toBeGreaterThan(0);
      expect(t.leaks()).toBe(0);
    },
  );

  it('sampleSquares: una reserva que falla en cualquier punto no deja nada sin borrar', () => {
    const probe = run({});
    sampleSquares(frame, corners, 'physical');
    const total = probe.allocs;
    probe.restore();
    active = null;
    for (let n = 1; n <= total; n++) {
      const t = run({ failAlloc: n });
      expect(() => sampleSquares(frame, corners, 'physical'), `reserva ${n}/${total}`).toThrow(/inyectada/);
      expect(t.leaks(), `reserva ${n}/${total}`).toBe(0);
      t.restore();
      active = null;
    }
  });

  it.each(['cvtColor', 'warpPerspective', 'GaussianBlur', 'Canny'])('sampleSquares: si %s lanza, se borra todo', (op) => {
    const t = run({ failOp: op });
    expect(() => sampleSquares(frame, corners, 'screen')).toThrow(/inyectado/);
    expect(t.leaks()).toBe(0);
  });
});
