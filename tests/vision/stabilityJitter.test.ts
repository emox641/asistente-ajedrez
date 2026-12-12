import { describe, it, expect, beforeAll } from 'vitest';
import { loadCv } from '../../src/vision/cv';
import { StabilityDetector } from '../../src/vision/stability';
import { detectBoard } from '../../src/vision/detectBoard';
import { boardTopdown, boardPerspective, jitter } from '../fixtures/make';
import type { Corners } from '../../src/types';

beforeAll(async () => {
  await loadCv();
}, 60_000);

function rng(seed: number) {
  let s = seed;
  return () => {
    s = (s * 16807) % 2147483647;
    return s / 2147483647 - 0.5; // [-0.5, 0.5)
  };
}

const scenes = { 'chess.com cenital': boardTopdown, 'físico en perspectiva': boardPerspective } as const;

describe('StabilityDetector — temblor de las esquinas (tablero quieto)', () => {
  for (const [name, make] of Object.entries(scenes)) {
    for (const amp of [0.2, 0.5, 1.0]) {
      it(`${name}: esquinas ±${amp} px por fotograma + ruido ±2 → estable a los 15–20 fotogramas`, () => {
        const sc = make();
        const d = new StabilityDetector();
        const rnd = rng(12345);
        const r: boolean[] = [];
        for (let i = 0; i < 40; i++) {
          const c = sc.corners.map((p) => ({ x: p.x + 2 * amp * rnd(), y: p.y + 2 * amp * rnd() })) as Corners;
          r.push(d.push(jitter(sc.frame, i + 1), c));
        }
        expect(r.slice(0, 14).some(Boolean)).toBe(false);
        expect(r.slice(14, 20).some(Boolean), r.map(Number).join('')).toBe(true);
        expect(r.slice(20).every(Boolean), r.map(Number).join('')).toBe(true);
      }, 60_000);
    }

    it(`${name}: esquinas de detectBoard suavizadas (α = 0.4, como la Tarea 7) → estable`, () => {
      const sc = make();
      const d = new StabilityDetector();
      let smooth: Corners | null = null;
      const r: boolean[] = [];
      for (let i = 0; i < 30; i++) {
        const f = jitter(sc.frame, i + 1);
        const found = detectBoard(f, smooth);
        if (found) {
          smooth = smooth
            ? (smooth.map((p, k) => ({ x: p.x + 0.4 * (found[k].x - p.x), y: p.y + 0.4 * (found[k].y - p.y) })) as Corners)
            : found;
        }
        r.push(d.push(f, smooth));
      }
      expect(r.slice(0, 20).some(Boolean), r.map(Number).join('')).toBe(true);
      expect(r.slice(20).every(Boolean), r.map(Number).join('')).toBe(true);
    }, 120_000);
  }
});
