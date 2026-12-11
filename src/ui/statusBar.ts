import type { SessionState } from '../game/GameSession';
import './styles.css';

const messages: Record<SessionState['s'], string> = {
  'waiting-start': 'Apunta al tablero en la posición inicial',
  'board-lost': 'No veo el tablero',
  'opponent-turn': 'Esperando la jugada del bot',
  thinking: 'Pensando…',
  'your-turn': 'Tu turno',
  'needs-correction': 'No estoy seguro: toca la jugada que se hizo',
  'game-over': 'Partida terminada',
};
const results = { checkmate: 'Jaque mate', stalemate: 'Ahogado', draw: 'Tablas' };

export class StatusBar {
  private message = document.createElement('strong');
  private result = document.createElement('small');
  private hint = document.createElement('p');

  constructor(root: HTMLElement, h: { onUndo(): void; onReset(): void; onChangeColor(): void }) {
    const panel = document.createElement('section');
    panel.className = 'chess-panel chess-status';
    this.message.setAttribute('role', 'status');
    this.result.setAttribute('aria-live', 'polite');
    this.hint.textContent = 'Levanta más el celular';
    this.showAngleHint(false);
    const actions = document.createElement('div');
    actions.className = 'chess-actions';
    for (const [text, handler] of [
      ['Deshacer', () => h.onUndo()], ['Reiniciar', () => h.onReset()], ['Cambiar color', () => h.onChangeColor()],
    ] as const) {
      const button = document.createElement('button');
      button.type = 'button';
      button.textContent = text;
      button.onclick = handler;
      actions.append(button);
    }
    panel.append(this.message, this.result, this.hint, actions);
    root.replaceChildren(panel);
    this.show({ s: 'waiting-start' });
  }

  show(state: SessionState): void {
    this.message.textContent = messages[state.s];
    this.result.hidden = state.s !== 'game-over';
    this.result.textContent = state.s === 'game-over' ? results[state.result] : '';
  }

  showAngleHint(visible: boolean): void {
    this.hint.hidden = !visible;
  }
}
