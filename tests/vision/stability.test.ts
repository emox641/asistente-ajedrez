import { describe, it, expect } from 'vitest';
import { StabilityDetector } from '../../src/vision/stability';
import { solidFrame, withHand, jitter } from '../fixtures/make';

describe('StabilityDetector', () => {
  it('14 fotogramas iguales → false; el 15.º → true', () => {
    const d = new StabilityDetector();
    const f = solidFrame(120);
    for (let i = 1; i <= 14; i++) expect(d.push(f), `fotograma ${i}`).toBe(false);
    expect(d.push(f)).toBe(true);
    expect(d.push(f)).toBe(true);
  });

  it('el ruido leve del sensor (diferencia < 4) no rompe la estabilidad', () => {
    const d = new StabilityDetector();
    const base = solidFrame(120);
    const results: boolean[] = [];
    for (let i = 1; i <= 15; i++) results.push(d.push(jitter(base, i)));
    expect(results.slice(0, 14).every((r) => !r)).toBe(true);
    expect(results[14]).toBe(true);
  });

  it('un fotograma con una "mano" reinicia la cuenta', () => {
    const d = new StabilityDetector();
    const f = solidFrame(120);
    for (let i = 0; i < 20; i++) d.push(f);
    expect(d.push(f)).toBe(true);
    expect(d.push(withHand(f))).toBe(false); // la mano entra: cambio
    // Al quitar la mano también hay cambio; desde ahí hacen falta 15 fotogramas quietos.
    for (let i = 1; i <= 14; i++) expect(d.push(f), `tras la mano ${i}`).toBe(false);
    expect(d.push(f)).toBe(true);
  });

  it('un cambio de tamaño del fotograma reinicia la cuenta', () => {
    const d = new StabilityDetector();
    for (let i = 0; i < 15; i++) d.push(solidFrame(120));
    expect(d.push(solidFrame(120, 80, 60))).toBe(false);
  });

  it('reset() vacía el historial', () => {
    const d = new StabilityDetector();
    const f = solidFrame(90);
    for (let i = 0; i < 15; i++) d.push(f);
    d.reset();
    expect(d.push(f)).toBe(false);
  });
});
