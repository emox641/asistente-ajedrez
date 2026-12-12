import type { UciMove } from '../types';

export function parseBestMove(line: string): UciMove | null {
  const match = /^bestmove\s+([a-h][1-8])([a-h][1-8])([qrbn])?(?=\s|$)/.exec(line.trim());
  if (!match) return null;

  const [, from, to, promotion] = match;
  if (promotion) return { from, to, promotion: promotion as UciMove['promotion'] };
  return { from, to };
}
