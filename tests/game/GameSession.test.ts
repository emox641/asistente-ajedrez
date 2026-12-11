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

  it('una observación con mucho desacuerdo (12 casillas) se trata como obstrucción: no cambia el estado', async () => {
    const s = new GameSession('w', new FakeEngine());
    await s.onStableGrid(gridFromFen(START_FEN));
    const seen = track(s);
    const before = s.state;
    const cells = expectedCells(START_FEN);
    for (let i = 16; i < 28; i++) cells[i] = 'light'; // 12 casillas basura
    await s.onStableGrid(gridFromCells(cells));
    expect(s.state).toEqual(before);
    expect(seen).toHaveLength(0);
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
