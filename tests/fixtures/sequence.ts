/**
 * Secuencias de fotogramas sintéticas para probar la reproducción de una partida sin
 * vídeos: cada posición de la partida se dibuja una vez (con `boardTopdown` o
 * `boardPerspective`) y se mantiene varios fotogramas con ruido leve del sensor; entre
 * jugada y jugada se intercalan fotogramas con una "mano" encima.
 */
import { Chess } from 'chess.js';
import type { Cell } from '../../src/types';
import type { Frame } from '../../src/vision/frame';
import { boardPerspective, boardTopdown, jitter, withHand } from './make';

/** Rejilla de celdas (blancas abajo; fila 0 = rango 8) de una posición FEN. */
export function cellsFromFen(fen: string): Cell[] {
  const cells: Cell[] = [];
  for (const row of new Chess(fen).board()) {
    for (const p of row) cells.push(p ? (p.color === 'w' ? 'light' : 'dark') : 'empty');
  }
  return cells;
}

export interface SequenceOptions {
  /** Fotogramas quietos por posición (por defecto 20). */
  hold?: number;
  /** Fotogramas con la mano entre posiciones (por defecto 2). */
  handFrames?: number;
  style?: 'screen' | 'physical';
  seed?: number;
}

/** Fotogramas de las posiciones `fens[0..n]`, una tras otra. */
export async function* positionSequence(fens: string[], opts: SequenceOptions = {}): AsyncGenerator<Frame> {
  const hold = opts.hold ?? 20;
  const handFrames = opts.handFrames ?? 2;
  let seed = opts.seed ?? 1;
  for (let i = 0; i < fens.length; i++) {
    const cells = cellsFromFen(fens[i]);
    const scene = opts.style === 'physical' ? boardPerspective(cells) : boardTopdown(cells);
    for (let k = 0; k < hold; k++) yield jitter(scene.frame, seed++);
    if (i < fens.length - 1) {
      const hand = withHand(scene.frame);
      for (let k = 0; k < handFrames; k++) yield jitter(hand, seed++);
    }
  }
}
