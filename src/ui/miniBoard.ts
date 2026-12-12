import { Chess, type PieceSymbol, type Square } from 'chess.js';
import type { UciMove } from '../types';
import './styles.css';

const glyphs = {
  w: { k: '♔', q: '♕', r: '♖', b: '♗', n: '♘', p: '♙' },
  b: { k: '♚', q: '♛', r: '♜', b: '♝', n: '♞', p: '♟' },
};
const pieces: Record<PieceSymbol, string> = {
  k: 'Rey', q: 'Dama', r: 'Torre', b: 'Alfil', n: 'Caballo', p: 'Peón',
};

export class MiniBoard {
  private grid = document.createElement('div');
  private controls = document.createElement('div');
  private flipped = false;
  private tap?: (square: Square) => void;
  private selected?: Square;

  constructor(root: HTMLElement) {
    const panel = document.createElement('section');
    panel.className = 'chess-panel chess-mini';
    this.grid.className = 'chess-grid';
    this.grid.setAttribute('role', 'group');
    this.grid.setAttribute('aria-label', 'Tablero');
    this.controls.className = 'chess-actions';
    panel.append(this.grid, this.controls);
    root.replaceChildren(panel);
  }

  render(fen: string, highlight?: UciMove, flipped = false): void {
    this.flipped = flipped;
    const game = new Chess(fen);
    const ranks = flipped ? '12345678' : '87654321';
    const files = flipped ? 'hgfedcba' : 'abcdefgh';
    const cells = document.createDocumentFragment();
    for (const rank of ranks) {
      for (const file of files) {
        const square = (file + rank) as Square;
        const piece = game.get(square);
        const cell = document.createElement('button');
        cell.type = 'button';
        cell.className = 'chess-cell ' + game.squareColor(square);
        cell.dataset.square = square;
        cell.disabled = !this.tap;
        cell.textContent = piece ? glyphs[piece.color][piece.type] : '';
        const description = piece ? pieces[piece.type] + (piece.color === 'w' ? ', blancas' : ', negras') : 'vacía';
        cell.setAttribute('aria-label', square + ', ' + description);
        if (this.tap) cell.setAttribute('aria-pressed', String(square === this.selected));
        if (square === highlight?.from) cell.dataset.highlight = 'from';
        if (square === highlight?.to) cell.dataset.highlight = 'to';
        cell.onclick = () => this.tap?.(square);
        cells.append(cell);
      }
    }
    this.grid.replaceChildren(cells);
  }

  private option(label: string, choose: () => void): void {
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = label;
    button.onclick = choose;
    this.controls.append(button);
  }

  pickMove(fen: string, candidates: UciMove[][] = [], cancellable = false): Promise<UciMove[]> {
    const game = new Chess(fen);
    const legal = game.moves({ verbose: true });
    this.selected = undefined;
    this.tap = undefined;
    this.controls.replaceChildren();
    this.render(fen, undefined, this.flipped);

    return new Promise(resolve => {
      let cancel: HTMLButtonElement | undefined;
      const finish = (moves: UciMove[]) => {
        cancel?.remove();
        this.tap = undefined;
        this.selected = undefined;
        this.controls.replaceChildren();
        this.render(fen, undefined, this.flipped);
        resolve(moves);
      };
      const manual = () => {
        this.controls.textContent = 'Toca la casilla de origen';
        this.tap = square => {
          const moves = legal.filter(m => m.from === this.selected && m.to === square);
          if (moves.length) {
            const { from, to } = moves[0];
            if (!moves[0].promotion) {
              finish([{ from, to }]);
              return;
            }
            this.tap = undefined;
            this.controls.textContent = 'Elige la pieza de promoción';
            for (const promotion of ['q', 'r', 'b', 'n'] as const) {
              this.option(pieces[promotion], () => finish([{ from, to, promotion }]));
            }
            this.render(fen, { from, to }, this.flipped);
          } else if (legal.some(m => m.from === square)) {
            this.selected = square;
            this.controls.textContent = 'Toca la casilla de destino';
            for (const cell of this.grid.querySelectorAll('button')) {
              cell.setAttribute('aria-pressed', String(cell.dataset.square === square));
            }
          }
        };
        this.render(fen, undefined, this.flipped);
      };

      for (const sequence of candidates) {
        if (!sequence.length) continue;
        const line = new Chess(fen);
        try {
          const label = sequence.map(move => line.move(move).san).join(' ');
          this.option(label, () => finish(sequence));
        } catch {
          // A candidate from an older position may no longer be legal.
        }
      }
      if (this.controls.childElementCount) this.option('Otra jugada', manual);
      else manual();
      if (cancellable) {
        cancel = document.createElement('button');
        cancel.type = 'button';
        cancel.textContent = 'Cancelar';
        cancel.onclick = () => finish([]);
        this.controls.after(cancel);
      }
    });
  }
}
