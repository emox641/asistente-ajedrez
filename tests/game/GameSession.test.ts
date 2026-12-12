import { describe, expect, it } from 'vitest';
import { Chess } from 'chess.js';
import { GameSession, type SessionState } from '../../src/game/GameSession';
import { START_FEN, boardToGridCell, expectedCells } from '../../src/game/boardGeometry';
import type { Cell, Engine, GridObservation, Orientation, UciMove } from '../../src/types';

class FakeEngine implements Engine {
  calls: string[] = [];
  stops = 0;
  constructor(public move: UciMove = { from: 'e2', to: 'e4' }) {}
  async init() {}
  async bestMove(fen: string): Promise<UciMove> {
    this.calls.push(fen);
    return this.move;
  }
  stop() {
    this.stops++;
  }
}

class DeferredEngine extends FakeEngine {
  resolvers: ((m: UciMove) => void)[] = [];
  override bestMove(fen: string): Promise<UciMove> {
    this.calls.push(fen);
    return new Promise((res) => this.resolvers.push(res));
  }
}

function gridFromCells(cells: Cell[], o: Orientation = 'white-bottom', confidence = 0.9): GridObservation {
  const grid: GridObservation = new Array(64);
  for (let idx = 0; idx < 64; idx++) {
    const { row, col } = boardToGridCell(idx, o);
    grid[row * 8 + col] = { cell: cells[idx], confidence };
  }
  return grid;
}

const gridFromFen = (fen: string, o: Orientation = 'white-bottom') => gridFromCells(expectedCells(fen), o);

function play(fen: string, ...ucis: string[]): string {
  const c = new Chess(fen);
  for (const u of ucis) c.move({ from: u.slice(0, 2), to: u.slice(2, 4), promotion: u[4] });
  return c.fen();
}

function track(session: GameSession): SessionState[] {
  const seen: SessionState[] = [];
  session.onChange((s) => seen.push(s));
  return seen;
}

const names = (seen: SessionState[]) => seen.map((s) => s.s);

describe('GameSession', () => {
  it('empieza en waiting-start e ignora rejillas que no son la posición inicial', async () => {
    const s = new GameSession('w', new FakeEngine());
    expect(s.state).toEqual({ s: 'waiting-start' });
    await s.onStableGrid(null);
    await s.onStableGrid(gridFromFen(play(START_FEN, 'e2e4')));
    expect(s.state).toEqual({ s: 'waiting-start' });
    expect(s.orientation).toBeNull();
  });

  it('jugador blancas: posición inicial -> thinking -> your-turn con la jugada del motor', async () => {
    const engine = new FakeEngine({ from: 'd2', to: 'd4' });
    const s = new GameSession('w', engine, 700);
    const seen = track(s);
    await s.onStableGrid(gridFromFen(START_FEN));
    expect(names(seen)).toEqual(['thinking', 'your-turn']);
    expect(s.state).toEqual({ s: 'your-turn', best: { from: 'd2', to: 'd4' } });
    expect(s.orientation).toBe('white-bottom');
    expect(engine.calls).toEqual([START_FEN]);
  });

  it('jugador negras: opponent-turn hasta ver la primera jugada de blancas', async () => {
    const engine = new FakeEngine({ from: 'e7', to: 'e5' });
    const s = new GameSession('b', engine);
    await s.onStableGrid(gridFromFen(START_FEN, 'white-top'));
    expect(s.state).toEqual({ s: 'opponent-turn' });
    expect(s.orientation).toBe('white-top');
    expect(engine.calls).toHaveLength(0);
    await s.onStableGrid(gridFromFen(play(START_FEN, 'e2e4'), 'white-top'));
    expect(s.state).toEqual({ s: 'your-turn', best: { from: 'e7', to: 'e5' } });
    expect(s.fen).toBe(play(START_FEN, 'e2e4'));
  });

  it('el usuario juega una jugada distinta a la recomendada: fen refleja la real', async () => {
    const s = new GameSession('w', new FakeEngine({ from: 'e2', to: 'e4' }));
    await s.onStableGrid(gridFromFen(START_FEN));
    await s.onStableGrid(gridFromFen(play(START_FEN, 'd2d4')));
    expect(s.fen).toBe(play(START_FEN, 'd2d4'));
    expect(s.state).toEqual({ s: 'opponent-turn' });
  });

  it('dos jugadas de una vez (tuya + bot) avanza ambas y vuelve a your-turn', async () => {
    const engine = new FakeEngine({ from: 'g1', to: 'f3' });
    const s = new GameSession('w', engine);
    await s.onStableGrid(gridFromFen(START_FEN));
    await s.onStableGrid(gridFromFen(play(START_FEN, 'e2e4', 'e7e5')));
    expect(s.fen).toBe(play(START_FEN, 'e2e4', 'e7e5'));
    expect(s.state).toEqual({ s: 'your-turn', best: { from: 'g1', to: 'f3' } });
    expect(engine.calls).toHaveLength(2);
  });

  it('tablero perdido: vuelve al estado previo sin jugada nueva con la misma posición', async () => {
    const engine = new FakeEngine();
    const s = new GameSession('w', engine);
    await s.onStableGrid(gridFromFen(START_FEN));
    const before = s.state;
    await s.onStableGrid(null);
    expect(s.state).toEqual({ s: 'board-lost' });
    await s.onStableGrid(gridFromFen(START_FEN));
    expect(s.state).toEqual(before);
    expect(s.fen).toBe(START_FEN);
    expect(engine.calls).toHaveLength(1);
  });

  it('tablero perdido mientras piensa: al volver se pide de nuevo la jugada', async () => {
    const engine = new DeferredEngine();
    const s = new GameSession('w', engine);
    const p = s.onStableGrid(gridFromFen(START_FEN));
    await s.onStableGrid(null);
    expect(s.state).toEqual({ s: 'board-lost' });
    engine.resolvers[0]({ from: 'a2', to: 'a3' }); // resultado tardío: se descarta
    await p;
    expect(s.state).toEqual({ s: 'board-lost' });
    const back = s.onStableGrid(gridFromFen(START_FEN));
    expect(s.state).toEqual({ s: 'thinking' });
    engine.resolvers[1]({ from: 'e2', to: 'e4' });
    await back;
    expect(s.state).toEqual({ s: 'your-turn', best: { from: 'e2', to: 'e4' } });
  });

  it('ambiguous -> needs-correction; applyCorrection aplica y continúa', async () => {
    const engine = new FakeEngine({ from: 'g8', to: 'f6' });
    const s = new GameSession('b', engine);
    await s.onStableGrid(gridFromFen(START_FEN));
    // e2 vacía y nada más: podría ser e2e3 o e2e4
    const cells = expectedCells(START_FEN);
    cells[12] = 'empty';
    await s.onStableGrid(gridFromCells(cells));
    expect(s.state.s).toBe('needs-correction');
    if (s.state.s !== 'needs-correction') return;
    expect(s.state.candidates.length).toBeGreaterThan(0);
    await s.applyCorrection([{ from: 'e2', to: 'e4' }]);
    expect(s.fen).toBe(play(START_FEN, 'e2e4'));
    expect(s.state).toEqual({ s: 'your-turn', best: { from: 'g8', to: 'f6' } });
  });

  it('una observación con mucho desacuerdo (12 casillas) quita la flecha hasta recuperar el tablero', async () => {
    const s = new GameSession('w', new FakeEngine());
    await s.onStableGrid(gridFromFen(START_FEN));
    const seen = track(s);
    const before = s.state;
    const cells = expectedCells(START_FEN);
    for (let i = 16; i < 28; i++) cells[i] = 'light'; // 12 casillas basura
    await s.onStableGrid(gridFromCells(cells));
    expect(s.state.s).toBe('unresolved');
    expect(seen).toHaveLength(1);
    await s.onStableGrid(gridFromFen(START_FEN));
    expect(s.state).toEqual(before);
  });

  it('applyCorrection fuera de needs-correction o con jugada ilegal se ignora', async () => {
    const s = new GameSession('w', new FakeEngine());
    await s.onStableGrid(gridFromFen(START_FEN));
    const before = s.state;
    await s.applyCorrection([{ from: 'e2', to: 'e5' }]);
    expect(s.state).toEqual(before);
    expect(s.fen).toBe(START_FEN);
  });

  it('mate tras la jugada del bot: game-over y el motor no recibe llamada', async () => {
    const engine = new FakeEngine({ from: 'e2', to: 'e4' });
    const s = new GameSession('w', engine);
    await s.onStableGrid(gridFromFen(START_FEN)); // llamada 1
    await s.onStableGrid(gridFromFen(play(START_FEN, 'f2f3')));
    await s.onStableGrid(gridFromFen(play(START_FEN, 'f2f3', 'e7e5'))); // llamada 2
    await s.onStableGrid(gridFromFen(play(START_FEN, 'f2f3', 'e7e5', 'g2g4')));
    expect(engine.calls).toHaveLength(2);
    await s.onStableGrid(gridFromFen(play(START_FEN, 'f2f3', 'e7e5', 'g2g4', 'd8h4')));
    expect(s.state).toEqual({ s: 'game-over', result: 'checkmate' });
    expect(engine.calls).toHaveLength(2);
  });

  it('undo deshace la última jugada y reset vuelve a waiting-start', async () => {
    const engine = new FakeEngine({ from: 'e2', to: 'e4' });
    const s = new GameSession('w', engine);
    await s.onStableGrid(gridFromFen(START_FEN));
    await s.onStableGrid(gridFromFen(play(START_FEN, 'd2d4')));
    expect(s.state).toEqual({ s: 'opponent-turn' });
    s.undo();
    expect(s.fen).toBe(START_FEN);
    expect(s.state.s).toBe('thinking'); // vuelve a ser tu turno: se pide jugada
    s.undo(); // sin historial: no hace nada
    expect(s.fen).toBe(START_FEN);
    s.reset();
    expect(s.state).toEqual({ s: 'waiting-start' });
    expect(s.orientation).toBeNull();
    expect(s.fen).toBe(START_FEN);
  });

  it('la orientación se mantiene hasta reset()', async () => {
    const s = new GameSession('b', new FakeEngine());
    await s.onStableGrid(gridFromFen(START_FEN, 'white-top'));
    expect(s.orientation).toBe('white-top');
    s.reset();
    await s.onStableGrid(gridFromFen(START_FEN, 'white-bottom'));
    expect(s.orientation).toBe('white-bottom');
  });

  it('reset durante thinking: un bestMove tardío no pisa el estado nuevo', async () => {
    const engine = new DeferredEngine();
    const s = new GameSession('w', engine);
    const p = s.onStableGrid(gridFromFen(START_FEN));
    expect(s.state).toEqual({ s: 'thinking' });
    s.reset();
    expect(s.state).toEqual({ s: 'waiting-start' });
    engine.resolvers[0]({ from: 'e2', to: 'e4' });
    await p;
    expect(s.state).toEqual({ s: 'waiting-start' });
  });

  it('una jugada nueva durante thinking descarta el resultado tardío', async () => {
    const engine = new DeferredEngine();
    const s = new GameSession('w', engine);
    const p = s.onStableGrid(gridFromFen(START_FEN));
    await s.onStableGrid(gridFromFen(play(START_FEN, 'd2d4')));
    expect(s.state).toEqual({ s: 'opponent-turn' });
    engine.resolvers[0]({ from: 'e2', to: 'e4' });
    await p;
    expect(s.state).toEqual({ s: 'opponent-turn' });
  });
});

function clock() {
  const c = { now: 0, fn: () => c.now };
  return c;
}

describe('continuidad tras perder el tablero (C1)', () => {
  it('1.e3 Cf6 2.e4 Cg8 fuera de vista: no aconseja y propone e4 con negras; el usuario corrige el turno', async () => {
    const t = clock();
    const engine = new FakeEngine();
    const s = new GameSession('w', engine, 1500, t.fn);
    await s.onStableGrid(gridFromFen(START_FEN));
    const calls = engine.calls.length;
    await s.onStableGrid(null);
    t.now = 3001;
    const after = play(START_FEN, 'e2e3', 'g8f6', 'e3e4', 'f6g8');
    await s.onStableGrid(gridFromFen(after));
    expect(s.state).toEqual({ s: 'confirm-position', turn: 'b', moves: [{ from: 'e2', to: 'e4' }] });
    expect(s.fen).toBe(START_FEN);
    expect(engine.calls).toHaveLength(calls); // sin consejo hasta confirmar
    // "Corregir": e4 y juegan blancas.
    expect(await s.confirmPosition([{ from: 'e2', to: 'e4' }], 'w')).toBe(true);
    expect(s.fen.split(' ').slice(0, 2)).toEqual(after.split(' ').slice(0, 2));
    expect(s.state.s).toBe('your-turn');
    expect(engine.calls.at(-1)!.split(' ')[1]).toBe('w');
  });

  it('una pérdida breve (< 3 s) no pide confirmación', async () => {
    const t = clock();
    const s = new GameSession('w', new FakeEngine(), 1500, t.fn);
    await s.onStableGrid(gridFromFen(START_FEN));
    await s.onStableGrid(gridFromFen(play(START_FEN, 'e2e4')));
    expect(s.state).toEqual({ s: 'opponent-turn' });
    t.now = 1000;
    await s.onStableGrid(null);
    t.now = 2900;
    await s.onStableGrid(gridFromFen(play(START_FEN, 'e2e4', 'e7e5')));
    expect(s.fen).toBe(play(START_FEN, 'e2e4', 'e7e5'));
    expect(s.state.s).toBe('your-turn');
  });

  it('una interrupción de la cámara sin jugadas exige confirmar; "Correcto" reanuda', async () => {
    const engine = new FakeEngine();
    const s = new GameSession('w', engine);
    await s.onStableGrid(gridFromFen(START_FEN));
    s.interrupt();
    expect(s.state).toEqual({ s: 'board-lost' });
    await s.onStableGrid(gridFromFen(START_FEN));
    expect(s.state).toEqual({ s: 'confirm-position', turn: 'w', moves: [] });
    const calls = engine.calls.length;
    expect(await s.confirmPosition([])).toBe(true);
    expect(s.state.s).toBe('your-turn');
    expect(engine.calls).toHaveLength(calls + 1);
  });

  it('rechaza confirmar una posición que contradice la cámara', async () => {
    const s = new GameSession('w', new FakeEngine());
    await s.onStableGrid(gridFromFen(START_FEN));
    s.interrupt();
    await s.onStableGrid(gridFromFen(play(START_FEN, 'e2e4')));
    expect(await s.confirmPosition([])).toBe(false);
    expect(s.fen).toBe(START_FEN);
    expect(s.state.s).toBe('confirm-position');
  });

  it('confirmar varias jugadas conserva el historial (se pueden deshacer)', async () => {
    const s = new GameSession('w', new FakeEngine());
    await s.onStableGrid(gridFromFen(START_FEN));
    s.interrupt();
    const line = ['e2e4', 'e7e5', 'g1f3'];
    await s.onStableGrid(gridFromFen(play(START_FEN, ...line)));
    const moves = line.map((u) => ({ from: u.slice(0, 2), to: u.slice(2, 4) }));
    expect(await s.confirmPosition(moves)).toBe(true);
    expect(s.state).toEqual({ s: 'opponent-turn' });
    s.undo();
    expect(s.fen).toBe(play(START_FEN, 'e2e4', 'e7e5'));
  });
});

describe('promoción (C2)', () => {
  it.each([
    ['8/P6k/8/8/8/8/8/6K1 w - - 0 1', ['a7a8n']],
    ['8/P6k/8/8/8/8/8/6K1 w - - 0 1', ['a7a8n', 'h7g6']],
    ['7k/8/8/8/8/8/p7/7K w - - 0 1', ['h1g2', 'a2a1n']],
  ] as const)('desde %s tras %j pregunta la pieza antes de registrar nada', async (fen, moves) => {
    const s = new GameSession('w', new FakeEngine());
    await s.onStableGrid(gridFromFen(START_FEN));
    s['chess'] = new Chess(fen);
    await s.onStableGrid(gridFromFen(play(fen, ...moves)));
    expect(s.fen).toBe(fen);
    expect(s.state.s).toBe('promotion');
    if (s.state.s !== 'promotion') return;
    expect(s.state.moves.filter((m) => m.promotion).every((m) => m.promotion === 'q')).toBe(true);
    const chosen = s.state.moves.map((m) => (m.promotion ? { ...m, promotion: 'n' as const } : m));
    await s.applyCorrection(chosen);
    expect(s.fen).toBe(play(fen, ...moves));
  });

  it('N2: permite volver a elegir si el caballo impide la respuesta del rey', async () => {
    const s = new GameSession('w', new FakeEngine());
    await s.onStableGrid(gridFromFen(START_FEN));
    const fen = '8/P7/2k5/8/8/8/8/6K1 w - - 0 1';
    s['chess'] = new Chess(fen);
    const after = play(fen, 'a7a8q', 'c6b6');
    await s.onStableGrid(gridFromFen(after));
    expect(s.state.s).toBe('promotion');
    if (s.state.s !== 'promotion') return;
    const line = s.state.moves;
    const invalid = [{ ...line[0], promotion: 'n' as const }, line[1]];
    expect(s.canApplyLine(invalid)).toBe(false);
    await s.applyCorrection(invalid);
    expect(s.fen).toBe(fen);
    expect(s.state).toEqual({ s: 'promotion', moves: line });
    expect(s.canApplyLine(line)).toBe(true);
    await s.applyCorrection(line);
    expect(s.fen).toBe(after);
  });

  it('a8=C deja tablas por material insuficiente', async () => {
    const s = new GameSession('w', new FakeEngine());
    await s.onStableGrid(gridFromFen(START_FEN));
    const fen = '8/P6k/8/8/8/8/8/6K1 w - - 0 1';
    s['chess'] = new Chess(fen);
    await s.onStableGrid(gridFromFen(play(fen, 'a7a8n')));
    await s.applyCorrection([{ from: 'a7', to: 'a8', promotion: 'n' }]);
    expect(s.state).toEqual({ s: 'game-over', result: 'draw' });
  });
});

describe('tablero sin resolver (C3)', () => {
  const garbage = () => {
    const cells = expectedCells(START_FEN);
    for (let i = 16; i < 28; i++) cells[i] = 'light';
    return gridFromCells(cells);
  };

  it('una mano quieta quita la flecha y al retirarla se recupera sin pedir corrección', async () => {
    const t = clock();
    const s = new GameSession('w', new FakeEngine(), 1500, t.fn);
    await s.onStableGrid(gridFromFen(START_FEN));
    const before = s.state;
    await s.onStableGrid(garbage());
    expect(s.state).toEqual({ s: 'unresolved', correctable: false });
    t.now = 1000;
    await s.onStableGrid(garbage()); // reintento del siguiente periodo estable
    expect(s.state).toEqual({ s: 'unresolved', correctable: false });
    await s.onStableGrid(gridFromFen(START_FEN));
    expect(s.state).toEqual(before);
  });

  it('un desplazamiento ilegal persistente ofrece corregir a los 3 s y acepta hasta 2 jugadas a mano', async () => {
    const t = clock();
    const s = new GameSession('b', new FakeEngine({ from: 'e7', to: 'e5' }), 1500, t.fn);
    await s.onStableGrid(gridFromFen(START_FEN));
    // Un caballo "saltó" a e5 y otro peón desapareció: ninguna jugada lo explica.
    const cells = expectedCells(START_FEN);
    cells[1] = 'empty'; cells[36] = 'light'; cells[8] = 'empty'; cells[9] = 'empty'; cells[44] = 'light'; cells[30] = 'dark';
    await s.onStableGrid(gridFromCells(cells));
    expect(s.state).toEqual({ s: 'unresolved', correctable: false });
    t.now = 3000;
    s.invalidateVision();
    expect(s.state).toEqual({ s: 'unresolved', correctable: true });
    await s.applyCorrection([{ from: 'e2', to: 'e4' }]);
    expect(s.fen).toBe(play(START_FEN, 'e2e4'));
    expect(s.state).toEqual({ s: 'your-turn', best: { from: 'e7', to: 'e5' } });
  });
});

describe('tablero sin resolver tras una pérdida breve (N1)', () => {
  const garbage = () => {
    const cells = expectedCells(START_FEN);
    for (let i = 16; i < 28; i++) cells[i] = 'light';
    return gridFromCells(cells);
  };

  it('una rejilla que ninguna jugada explica tras perder el tablero < 3 s pasa a sin resolver y luego a corregible', async () => {
    const t = clock();
    const s = new GameSession('w', new FakeEngine(), 1500, t.fn);
    await s.onStableGrid(gridFromFen(START_FEN));
    const before = s.state;
    t.now = 100;
    await s.onStableGrid(null); // un brazo tapa el tablero
    expect(s.state).toEqual({ s: 'board-lost' });
    t.now = 1500;
    await s.onStableGrid(garbage()); // vuelve a verse, pero con una pieza tirada
    expect(s.state).toEqual({ s: 'unresolved', correctable: false });
    t.now = 4600;
    await s.onStableGrid(garbage()); // reintento del siguiente periodo estable
    expect(s.state).toEqual({ s: 'unresolved', correctable: true });
    await s.onStableGrid(gridFromFen(START_FEN)); // se recoloca la pieza
    expect(s.state).toEqual(before);
  });

  it('una mano quieta (lectura descartada) tras una pérdida breve muestra sin resolver, no "No veo el tablero"', async () => {
    const t = clock();
    const s = new GameSession('w', new FakeEngine(), 1500, t.fn);
    await s.onStableGrid(gridFromFen(START_FEN));
    t.now = 100;
    await s.onStableGrid(null);
    t.now = 1000;
    s.invalidateVision();
    expect(s.state).toEqual({ s: 'unresolved', correctable: false });
  });

  it('tras una pérdida larga una lectura descartada no salta la confirmación de la posición', async () => {
    const t = clock();
    const s = new GameSession('w', new FakeEngine(), 1500, t.fn);
    await s.onStableGrid(gridFromFen(START_FEN));
    t.now = 100;
    await s.onStableGrid(null);
    t.now = 5000;
    s.invalidateVision();
    expect(s.state.s).toBe('board-lost');
    t.now = 5100;
    await s.onStableGrid(gridFromFen(START_FEN));
    expect(s.state).toEqual({ s: 'confirm-position', turn: 'w', moves: [] });
  });
});

describe('cambiar color y deshacer (I6, I7)', () => {
  it('cambiar color conserva posición e historial, invalida la búsqueda y recalcula el turno', async () => {
    const engine = new DeferredEngine();
    const s = new GameSession('w', engine);
    const first = s.onStableGrid(gridFromFen(START_FEN));
    engine.resolvers[0]({ from: 'e2', to: 'e4' });
    await first;
    await s.onStableGrid(gridFromFen(play(START_FEN, 'e2e4')));
    expect(s.state).toEqual({ s: 'opponent-turn' });
    const pending = s.changePlayer('b');
    expect(s.state).toEqual({ s: 'thinking' });
    expect(s.color).toBe('b');
    expect(s.fen).toBe(play(START_FEN, 'e2e4'));
    expect(s.orientation).toBe('white-bottom');
    // Volver a blancas mientras piensa: el resultado tardío se descarta.
    await s.changePlayer('w');
    expect(s.state).toEqual({ s: 'opponent-turn' });
    engine.resolvers[1]({ from: 'e7', to: 'e5' });
    await pending;
    expect(s.state).toEqual({ s: 'opponent-turn' });
    s.undo();
    expect(s.fen).toBe(START_FEN);
  });

  it('deshacer durante la pérdida no reanuda el consejo hasta volver a ver el tablero', async () => {
    const engine = new FakeEngine();
    const s = new GameSession('w', engine);
    await s.onStableGrid(gridFromFen(START_FEN));
    await s.onStableGrid(gridFromFen(play(START_FEN, 'e2e4')));
    await s.onStableGrid(null);
    const calls = engine.calls.length;
    s.undo();
    expect(s.state).toEqual({ s: 'board-lost' });
    expect(s.fen).toBe(START_FEN);
    expect(engine.calls).toHaveLength(calls);
    await s.onStableGrid(gridFromFen(START_FEN));
    expect(s.state.s).toBe('your-turn');
    expect(engine.calls).toHaveLength(calls + 1);
  });

  it('deshacer conserva la triple repetición', async () => {
    const s = new GameSession('w', new FakeEngine());
    const c = new Chess();
    await s.onStableGrid(gridFromFen(c.fen()));
    for (const san of ['Nf3', 'Nf6', 'Ng1', 'Ng8', 'Nf3', 'Nf6', 'Ng1', 'Ne4']) {
      c.move(san);
      await s.onStableGrid(gridFromFen(c.fen()));
    }
    s.undo();
    c.undo();
    c.move('Ng8');
    await s.onStableGrid(gridFromFen(c.fen()));
    expect(s.state).toEqual({ s: 'game-over', result: 'draw' });
  });
});
