import type { UciMove } from '../types';
import { promotionNames } from '../types';
import './styles.css';

/**
 * Pide la pieza de cada promoción de `moves` antes de registrarlas (la cámara solo ve el
 * color de la pieza). Se preselecciona la pieza que ya trae cada jugada (dama en las inferidas);
 * "Confirmar" devuelve las jugadas con la pieza elegida. Las jugadas sin promoción se devuelven igual.
 */
export function choosePromotion(
  root: HTMLElement, moves: UciMove[], canApply?: (line: UciMove[]) => boolean, onCorrect?: () => void,
): Promise<UciMove[]> {
  const chosen = moves.map((m) => ({ ...m }));
  const panel = document.createElement('section');
  panel.className = 'chess-panel chess-promotion';
  const title = document.createElement('strong');
  title.textContent = 'Elige la pieza de promoción';
  panel.append(title);
  const feedback = document.createElement('div');
  for (const move of chosen) {
    if (!move.promotion) continue;
    const field = document.createElement('fieldset');
    const legend = document.createElement('legend');
    legend.textContent = `Promoción en ${move.to}`;
    field.append(legend);
    for (const [piece, name] of Object.entries(promotionNames) as [NonNullable<UciMove['promotion']>, string][]) {
      const button = document.createElement('button');
      button.type = 'button';
      button.textContent = name;
      button.setAttribute('aria-pressed', String(piece === move.promotion));
      button.onclick = () => {
        move.promotion = piece;
        feedback.replaceChildren();
        for (const b of field.querySelectorAll('button')) b.setAttribute('aria-pressed', String(b === button));
      };
      field.append(button);
    }
    panel.append(field);
  }
  root.replaceChildren(panel);
  return new Promise((resolve) => {
    const confirm = document.createElement('button');
    confirm.type = 'button';
    confirm.textContent = 'Confirmar';
    confirm.onclick = () => {
      if (canApply && !canApply(chosen)) {
        feedback.textContent = 'Con esa pieza la siguiente jugada no es posible. Elige otra pieza o corrige.';
        if (onCorrect) {
          const correct = document.createElement('button');
          correct.type = 'button';
          correct.textContent = 'Corregir';
          correct.onclick = onCorrect;
          feedback.append(correct);
        }
        return;
      }
      panel.remove();
      resolve(chosen);
    };
    panel.append(confirm, feedback);
  });
}
