import { boardToGridCell, squareIdx } from '../game/boardGeometry';
import { project } from '../vision/homography';
import type { Corners, Orientation, Point, UciMove } from '../types';
import { promotionNames } from '../types';

/** Origen: verde translúcido. Destino: azul translúcido. */
export const FROM_FILL = 'rgba(38, 188, 98, 0.45)';
export const TO_FILL = 'rgba(45, 136, 241, 0.45)';
const ARROW = 'rgba(255, 255, 255, 0.95)';
const GRID = 'rgba(255, 214, 10, 0.9)';
const HANDLE_FILL = 'rgba(255, 214, 10, 0.35)';

/**
 * Dibuja la jugada recomendada sobre el tablero. `h` lleva el tablero rectificado [0,8]²
 * (x = columna, y = fila de la imagen) a las coordenadas del ctx; el ctx ya tiene aplicada
 * la transformación fotograma → pantalla. Dos polígonos rellenos (origen y destino) y una
 * flecha trazada (sin relleno) entre sus centros.
 */
export function drawOverlay(ctx: CanvasRenderingContext2D, h: number[], move: UciMove, o: Orientation): void {
  const from = cellOf(move.from, o);
  const to = cellOf(move.to, o);
  ctx.save();
  fillPolygon(ctx, cellPolygon(h, from), FROM_FILL);
  fillPolygon(ctx, cellPolygon(h, to), TO_FILL);

  const a = project(h, { x: from.col + 0.5, y: from.row + 0.5 });
  const b = project(h, { x: to.col + 0.5, y: to.row + 0.5 });
  const cellPx = Math.hypot(...diff(project(h, { x: to.col, y: to.row }), project(h, { x: to.col + 1, y: to.row + 1 }))) / Math.SQRT2;
  ctx.strokeStyle = ARROW;
  ctx.lineWidth = Math.max(2, cellPx * 0.12);
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  ctx.beginPath();
  ctx.moveTo(a.x, a.y);
  ctx.lineTo(b.x, b.y);
  ctx.stroke();

  // Punta: dos trazos que terminan en el centro del destino.
  const len = Math.hypot(b.x - a.x, b.y - a.y) || 1;
  const ux = (b.x - a.x) / len;
  const uy = (b.y - a.y) / len;
  const head = cellPx * 0.4;
  ctx.beginPath();
  ctx.moveTo(b.x - head * (ux - uy * 0.6), b.y - head * (uy + ux * 0.6));
  ctx.lineTo(b.x, b.y);
  ctx.lineTo(b.x - head * (ux + uy * 0.6), b.y - head * (uy - ux * 0.6));
  ctx.stroke();
  if (move.promotion) {
    // Una promoción menor no se distingue por origen y destino: se rotula la pieza.
    ctx.fillStyle = '#fff';
    ctx.font = 'bold ' + Math.max(10, cellPx * 0.3) + 'px sans-serif';
    ctx.textAlign = 'center';
    ctx.fillText(promotionNames[move.promotion], b.x, b.y);
  }
  ctx.restore();
}

/** Las 9 + 9 líneas de la cuadrícula del tablero detectado. `unit` = 1 px de pantalla en coordenadas del ctx. */
export function drawGrid(ctx: CanvasRenderingContext2D, h: number[], unit = 1): void {
  ctx.save();
  ctx.strokeStyle = GRID;
  ctx.lineWidth = 1.5 * unit;
  ctx.beginPath();
  for (let i = 0; i <= 8; i++) {
    const p = project(h, { x: i, y: 0 });
    const q = project(h, { x: i, y: 8 });
    ctx.moveTo(p.x, p.y);
    ctx.lineTo(q.x, q.y);
    const r = project(h, { x: 0, y: i });
    const s = project(h, { x: 8, y: i });
    ctx.moveTo(r.x, r.y);
    ctx.lineTo(s.x, s.y);
  }
  ctx.stroke();
  ctx.restore();
}

/** Asas arrastrables en las 4 esquinas. `radius` en coordenadas del ctx. */
export function drawHandles(ctx: CanvasRenderingContext2D, corners: Corners, radius: number, unit = 1): void {
  ctx.save();
  ctx.fillStyle = HANDLE_FILL;
  ctx.strokeStyle = GRID;
  ctx.lineWidth = 2 * unit;
  for (const p of corners) {
    ctx.beginPath();
    ctx.arc(p.x, p.y, radius, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();
  }
  ctx.restore();
}

/** Índice de la esquina más cercana a `p` a menos de `maxDist`, o -1. */
export function nearestCorner(corners: Corners, p: Point, maxDist: number): number {
  let best = -1;
  let bestD = maxDist;
  corners.forEach((c, i) => {
    const d = Math.hypot(c.x - p.x, c.y - p.y);
    if (d <= bestD) {
      bestD = d;
      best = i;
    }
  });
  return best;
}

function cellOf(square: string, o: Orientation) {
  return boardToGridCell(squareIdx(square), o);
}

function cellPolygon(h: number[], { row, col }: { row: number; col: number }): Point[] {
  return [
    project(h, { x: col, y: row }),
    project(h, { x: col + 1, y: row }),
    project(h, { x: col + 1, y: row + 1 }),
    project(h, { x: col, y: row + 1 }),
  ];
}

function fillPolygon(ctx: CanvasRenderingContext2D, pts: Point[], style: string): void {
  ctx.fillStyle = style;
  ctx.beginPath();
  ctx.moveTo(pts[0].x, pts[0].y);
  for (let i = 1; i < pts.length; i++) ctx.lineTo(pts[i].x, pts[i].y);
  ctx.closePath();
  ctx.fill();
}

function diff(a: Point, b: Point): [number, number] {
  return [b.x - a.x, b.y - a.y];
}
