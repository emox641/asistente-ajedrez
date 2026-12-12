import type { Color, Mode } from '../types';
import './styles.css';

/** Tiempo de búsqueda por defecto (ms) y opciones; con 2 s la flecha sigue llegando en menos de 3 s. */
export const DEFAULT_SEARCH_MS = 1500;
export const SEARCH_TIMES = [500, 1000, 1500, 2000];

export function showSetup(root: HTMLElement): Promise<{ player: Color; mode: Mode; movetimeMs: number }> {
  const panel = document.createElement('section');
  panel.className = 'chess-panel chess-setup';
  root.replaceChildren(panel);

  return new Promise(resolve => {
    const label = document.createElement('label');
    label.textContent = 'Tiempo de búsqueda del motor ';
    const time = document.createElement('select');
    for (const ms of SEARCH_TIMES) time.add(new Option(`${(ms / 1000).toLocaleString('es')} s`, String(ms)));
    time.value = String(DEFAULT_SEARCH_MS);
    label.append(time);
    const note = document.createElement('small');
    note.textContent = 'Más tiempo da una jugada más fuerte, pero la recomendación tarda más en aparecer.';
    panel.append(label, note);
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
            resolve({ player, mode, movetimeMs: Number(time.value) });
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
