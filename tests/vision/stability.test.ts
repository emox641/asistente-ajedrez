import { describe, it, expect, beforeAll } from 'vitest';
import { loadCv } from '../../src/vision/cv';
import { StabilityDetector, DRIFT_DIFF, STABLE_DIFF } from '../../src/vision/stability';
import { solidFrame, withHand, jitter, boardTopdown, startCells, IDX, TOPDOWN_CORNERS } from '../fixtures/make';
import type { Corners } from '../../src/types';
import type { Frame } from '../../src/vision/frame';

beforeAll(async () => {
  await loadCv(); // solo para generar los fotogramas del tablero; el detector no usa OpenCV
}, 60_000);

/** Esquinas que cubren casi todo un fotograma liso de 160×120. */
const FULL: Corners = [{ x: 10, y: 5 }, { x: 150, y: 5 }, { x: 150, y: 115 }, { x: 10, y: 115 }];

/** Posición tras quitar el peón de e2, con un peón blanco dibujado en la fila (fraccionaria) `row`. */
function slideFrame(row: number): Frame {
  const cells = startCells();
  cells[IDX.e2] = 'empty';
  return boardTopdown(cells, undefined, { floating: [{ col: 4, row, cell: 'light' }] }).frame;
}

describe('StabilityDetector', () => {
  it('umbrales documentados', () => {
    expect(STABLE_DIFF).toBe(4);
    expect(DRIFT_DIFF).toBe(6);
  });

  it('14 fotogramas iguales → false; el 15.º → true', () => {
    const d = new StabilityDetector();
    const f = solidFrame(120);
    for (let i = 1; i <= 14; i++) expect(d.push(f, FULL), `fotograma ${i}`).toBe(false);
    expect(d.push(f, FULL)).toBe(true);
    expect(d.push(f, FULL)).toBe(true);
  });

  it('el ruido leve del sensor (diferencia < 4) no rompe la estabilidad', () => {
    const d = new StabilityDetector();
    const base = solidFrame(120);
    const results: boolean[] = [];
    for (let i = 1; i <= 15; i++) results.push(d.push(jitter(base, i), FULL));
    expect(results.slice(0, 14).every((r) => !r)).toBe(true);
    expect(results[14]).toBe(true);
  });

  it('un fotograma con una "mano" reinicia la cuenta', () => {
    const d = new StabilityDetector();
    const f = solidFrame(120);
    for (let i = 0; i < 20; i++) d.push(f, FULL);
    expect(d.push(f, FULL)).toBe(true);
    expect(d.push(withHand(f), FULL)).toBe(false); // la mano entra: cambio
    // Al quitar la mano también hay cambio; desde ahí hacen falta 15 fotogramas quietos.
    for (let i = 1; i <= 14; i++) expect(d.push(f, FULL), `tras la mano ${i}`).toBe(false);
    expect(d.push(f, FULL)).toBe(true);
  });

  it('una mano quieta sobre el tablero durante 15 fotogramas sí es "estable" (el muestreo decide luego)', () => {
    const d = new StabilityDetector();
    const hand = withHand(solidFrame(120));
    const r: boolean[] = [];
    for (let i = 0; i < 15; i++) r.push(d.push(hand, FULL));
    expect(r.slice(0, 14).some(Boolean)).toBe(false);
    expect(r[14]).toBe(true);
  });

  it('un cambio de tamaño del fotograma reinicia la cuenta', () => {
    const d = new StabilityDetector();
    for (let i = 0; i < 15; i++) d.push(solidFrame(120), FULL);
    expect(d.push(solidFrame(120, 80, 60), FULL)).toBe(false);
  });

  it('sin esquinas (tablero perdido) → false y reinicia la cuenta', () => {
    const d = new StabilityDetector();
    const f = solidFrame(120);
    for (let i = 0; i < 15; i++) d.push(f, FULL);
    expect(d.push(f, null)).toBe(false);
    for (let i = 1; i <= 14; i++) expect(d.push(f, FULL)).toBe(false);
    expect(d.push(f, FULL)).toBe(true);
  });

  it('reset() vacía el historial', () => {
    const d = new StabilityDetector();
    const f = solidFrame(90);
    for (let i = 0; i < 15; i++) d.push(f, FULL);
    d.reset();
    expect(d.push(f, FULL)).toBe(false);
  });

  it('un cambio local (dos casillas) cuenta aunque la media de toda la imagen apenas varíe', () => {
    const d = new StabilityDetector();
    const start = slideFrame(6);
    for (let i = 0; i < 15; i++) d.push(start, TOPDOWN_CORNERS);
    expect(d.push(start, TOPDOWN_CORNERS)).toBe(true);
    expect(d.push(slideFrame(5.5), TOPDOWN_CORNERS)).toBe(false);
  });

  for (const [label, step] of [['rápido', 0.25], ['lento', 0.05]] as const) {
    it(`un peón deslizándose e2→e4 (${label}) nunca da "estable" a mitad de camino`, () => {
      const d = new StabilityDetector();
      const start = slideFrame(6);
      for (let i = 0; i < 20; i++) d.push(start, TOPDOWN_CORNERS);
      expect(d.push(start, TOPDOWN_CORNERS)).toBe(true);
      for (let row = 6 - step; row > 4 + 1e-9; row -= step) {
        expect(d.push(slideFrame(row), TOPDOWN_CORNERS), `fila ${row.toFixed(2)}`).toBe(false);
      }
      // Llega a e4 y se queda quieto: como mucho 15 fotogramas después vuelve a ser estable
      // (en el lento, los últimos pasos ya pueden contar como quietos).
      const end = slideFrame(4);
      const r: boolean[] = [];
      for (let i = 0; i < 15; i++) r.push(d.push(end, TOPDOWN_CORNERS));
      if (step >= 0.25) expect(r.slice(0, 14).some(Boolean)).toBe(false);
      expect(r[14]).toBe(true);
    }, 60_000);
  }
});
