import type { Color, Mode } from '../types';
import './styles.css';

export function showSetup(root: HTMLElement): Promise<{ player: Color; mode: Mode }> {
  const panel = document.createElement('section');
  panel.className = 'chess-panel chess-setup';
  root.replaceChildren(panel);

  return new Promise(resolve => {
    let player: Color | undefined;
    let mode: Mode | undefined;

    function group<T extends string>(title: string, choices: [string, T][], select: (value: T) => void) {
      const field = document.createElement('fieldset');
      const legend = document.createElement('legend');
      legend.textContent = title;
      field.append(legend);
      for (const [label, value] of choices) {
        const button = document.createElement('button');
        button.type = 'button';
        button.textContent = label;
        button.setAttribute('aria-pressed', 'false');
        button.onclick = () => {
          for (const option of field.querySelectorAll('button')) {
            option.setAttribute('aria-pressed', String(option === button));
          }
          select(value);
          if (player && mode) {
            panel.remove();
            resolve({ player, mode });
          }
        };
        field.append(button);
      }
      panel.append(field);
    }

    group<Color>('¿Con qué color juegas?', [['Blancas', 'w'], ['Negras', 'b']], value => { player = value; });
    group<Mode>('¿Dónde está el tablero?', [['Físico', 'physical'], ['Pantalla', 'screen']], value => { mode = value; });
  });
}
