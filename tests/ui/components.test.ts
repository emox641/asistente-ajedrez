// @vitest-environment jsdom
import { beforeEach, expect, it, vi } from 'vitest';
import { DEFAULT_POSITION } from 'chess.js';
import { showSetup } from '../../src/ui/setupScreen';
import { MiniBoard } from '../../src/ui/miniBoard';
import { StatusBar } from '../../src/ui/statusBar';
import { choosePromotion } from '../../src/ui/promotionPicker';
import type { SessionState } from '../../src/game/GameSession';

let root: HTMLElement;
beforeEach(() => {
  root = document.createElement('main');
  document.body.replaceChildren(root);
});
const button = (label: string) =>
  [...root.querySelectorAll('button')].find(b => b.textContent === label)!;
const square = (name: string) => root.querySelector<HTMLElement>(`[data-square="${name}"]`)!;
const e4 = { from: 'e2', to: 'e4' };
const e5 = { from: 'e7', to: 'e5' };

it('resolves setup after choosing a color and a board', async () => {
  const setup = showSetup(root);
  button('Negras').click();
  button('Pantalla').click();
  expect(await setup).toEqual({ player: 'b', mode: 'screen', movetimeMs: 1500 });
});

it('renders pieces, both move highlights and both orientations', () => {
  const board = new MiniBoard(root);
  board.render(DEFAULT_POSITION, e4);
  expect(root.querySelectorAll('[data-square]')).toHaveLength(64);
  expect(root.querySelector('[data-square]')).toBe(square('a8'));
  expect(square('e2').textContent).toBe('♙');
  expect(square('e8').textContent).toBe('♚');
  expect(square('e2').dataset.highlight).toBe('from');
  expect(square('e4').dataset.highlight).toBe('to');
  board.render(DEFAULT_POSITION, undefined, true);
  expect(root.querySelector('[data-square]')).toBe(square('h1'));
  expect(root.querySelector('[data-highlight]')).toBeNull();
});

it('accepts legal taps and ignores an illegal destination', async () => {
  const pick = new MiniBoard(root).pickMove(DEFAULT_POSITION);
  square('e2').click();
  square('e5').click();
  square('e4').click();
  expect(await pick).toEqual([e4]);
});

it('N6: cancelar tras elegir origen devuelve el tablero sin jugada', async () => {
  const board = new MiniBoard(root);
  const picked = board.pickMove(DEFAULT_POSITION, [], true);
  square('e2').click();
  button('Cancelar').click();
  expect(await picked).toEqual([]);
  expect(square('e2').textContent).toBe('♙');
  expect(square('e2').hasAttribute('disabled')).toBe(true);
  expect(button('Cancelar')).toBeUndefined();
});

it('offers SAN sequences and preserves their move order', async () => {
  const pick = new MiniBoard(root).pickMove(DEFAULT_POSITION, [[e4], [e4, e5], [{ from: 'g1', to: 'f3' }]]);
  expect(button('e4')).toBeDefined();
  expect(button('Nf3')).toBeDefined();
  button('e4 e5').click();
  expect(await pick).toEqual([e4, e5]);
});

it('switches from candidates to manual promotion with black at the bottom', async () => {
  const board = new MiniBoard(root);
  const fen = '7k/P7/8/8/8/8/8/K7 w - - 0 1';
  board.render(fen, undefined, true);
  const pick = board.pickMove(fen, [[{ from: 'a7', to: 'a8', promotion: 'q' }]]);
  button('Otra jugada').click();
  expect(root.querySelector('[data-square]')).toBe(square('h1'));
  square('a7').click();
  square('a8').click();
  for (const name of ['Dama', 'Torre', 'Alfil', 'Caballo']) expect(button(name)).toBeDefined();
  button('Caballo').click();
  expect(await pick).toEqual([{ from: 'a7', to: 'a8', promotion: 'n' }]);
});

it('shows each state, game result, angle hint and action', () => {
  const handlers = { onUndo: vi.fn(), onReset: vi.fn(), onChangeColor: vi.fn() };
  const bar = new StatusBar(root, handlers);
  const states: [SessionState, string][] = [
    [{ s: 'waiting-start' }, 'Apunta al tablero en la posición inicial'],
    [{ s: 'board-lost' }, 'No veo el tablero'],
    [{ s: 'opponent-turn' }, 'Esperando la jugada del bot'],
    [{ s: 'thinking' }, 'Pensando…'],
    [{ s: 'your-turn', best: e4 }, 'Tu turno'],
    [{ s: 'needs-correction', candidates: [] }, 'No estoy seguro: toca la jugada que se hizo'],
    [{ s: 'confirm-position', turn: 'w', moves: [] }, '¿Sigue la misma posición? Juegan blancas'],
    [{ s: 'confirm-position', turn: 'b', moves: [e4] }, '¿Sigue la misma posición? Juegan negras'],
    [{ s: 'unresolved', correctable: false }, 'No entiendo el tablero — revisa las piezas'],
    [{ s: 'promotion', moves: [] }, 'Elige la pieza de promoción'],
    [{ s: 'your-turn', best: { from: 'a7', to: 'a8', promotion: 'r' } }, 'Tu turno · a7 → a8, promoción a Torre'],
    [{ s: 'game-over', result: 'checkmate' }, 'Partida terminada'],
  ];
  for (const [state, label] of states) {
    bar.show(state);
    expect(root.querySelector('[role=status]')?.textContent).toBe(label);
  }
  for (const [result, label] of Object.entries({ checkmate: 'Jaque mate', stalemate: 'Ahogado', draw: 'Tablas' }) as
    ['checkmate' | 'stalemate' | 'draw', string][]) {
    bar.show({ s: 'game-over', result });
    expect(root.textContent).toContain(label);
  }
  bar.show({ s: 'thinking' });
  expect(root.textContent).not.toContain('Tablas');
  for (const visible of [true, false]) {
    bar.showAngleHint(visible);
    const hint = [...root.querySelectorAll<HTMLElement>('*')].find(el => el.textContent === 'Levanta más el celular');
    expect(Boolean(hint && !hint.hidden)).toBe(visible);
  }
  button('Deshacer').click();
  button('Reiniciar').click();
  button('Cambiar color').click();
  for (const callback of Object.values(handlers)) expect(callback).toHaveBeenCalledTimes(1);
});

it('asks for the promotion piece with Dama preselected and returns the chosen line', async () => {
  const line = [{ from: 'a7', to: 'a8', promotion: 'q' as const }, { from: 'h7', to: 'g6' }];
  const picked = choosePromotion(root, line);
  expect(root.textContent).toContain('Promoción en a8');
  const pressed = () => [...root.querySelectorAll('button[aria-pressed="true"]')].map(b => b.textContent);
  expect(pressed()).toEqual(['Dama']);
  for (const name of ['Dama', 'Torre', 'Alfil', 'Caballo']) expect(button(name)).toBeDefined();
  button('Caballo').click();
  expect(pressed()).toEqual(['Caballo']);
  button('Confirmar').click();
  expect(await picked).toEqual([{ from: 'a7', to: 'a8', promotion: 'n' }, { from: 'h7', to: 'g6' }]);
  expect(line[0].promotion).toBe('q');
});

it('N2: explica la respuesta ilegal y permite corregir o elegir otra pieza', async () => {
  const line = [{ from: 'a7', to: 'a8', promotion: 'q' as const }, { from: 'c6', to: 'b6' }];
  const picked = choosePromotion(root, line, moves => moves[0].promotion !== 'n', vi.fn());
  button('Caballo').click();
  button('Confirmar').click();
  expect(root.textContent).toContain('Con esa pieza la siguiente jugada no es posible');
  expect(button('Corregir')).toBeDefined();
  button('Torre').click();
  expect(root.textContent).not.toContain('no es posible');
  button('Confirmar').click();
  expect(await picked).toEqual([{ ...line[0], promotion: 'r' }, line[1]]);
});

it('offers the search time with a Spanish label and the 1.5 s default', async () => {
  const setup = showSetup(root);
  expect(root.textContent).toContain('Tiempo de búsqueda del motor');
  const select = root.querySelector('select')!;
  expect(select.value).toBe('1500');
  select.value = '2000';
  button('Blancas').click();
  button('Físico').click();
  expect(await setup).toEqual({ player: 'w', mode: 'physical', movetimeMs: 2000 });
});

it('keeps a piece the user already chose as the preselection', async () => {
  const picked = choosePromotion(root, [{ from: 'a7', to: 'a8', promotion: 'n' }]);
  expect([...root.querySelectorAll('button[aria-pressed="true"]')].map(b => b.textContent)).toEqual(['Caballo']);
  button('Confirmar').click();
  expect(await picked).toEqual([{ from: 'a7', to: 'a8', promotion: 'n' }]);
});
