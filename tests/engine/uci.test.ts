// @vitest-environment node
import { expect, it } from 'vitest';
import { parseBestMove } from '../../src/engine/uci';

it('ignores the ponder move', () => {
  expect(parseBestMove('bestmove e2e4 ponder e7e5')).toEqual({ from: 'e2', to: 'e4' });
});
it.each(['q', 'r', 'b', 'n'])('parses promotion to %s', promotion => {
  expect(parseBestMove('bestmove e7e8' + promotion)).toEqual({ from: 'e7', to: 'e8', promotion });
});
it.each(['info depth 10', 'bestmove (none)', 'bestmove e2e9', 'bestmove e7e8k'])(
  'returns null for %s', line => expect(parseBestMove(line)).toBeNull(),
);
