import type { Point } from '../types';

/** Transformación de coordenadas del fotograma a CSS px de la vista: v = p · scale + offset. */
export interface FitTransform {
  scale: number;
  offsetX: number;
  offsetY: number;
}

/**
 * Cómo se ve un contenido de `srcW`×`srcH` dentro de una caja de `viewW`×`viewH` con
 * `object-fit: cover` (recorta lo que sobra) o `contain` (deja bandas). El fotograma de
 * 640 px tiene la misma proporción que el vídeo, así que sirve para ambos.
 */
export function fitTransform(
  srcW: number,
  srcH: number,
  viewW: number,
  viewH: number,
  fit: 'cover' | 'contain',
): FitTransform {
  const sx = viewW / srcW;
  const sy = viewH / srcH;
  const scale = fit === 'cover' ? Math.max(sx, sy) : Math.min(sx, sy);
  return { scale, offsetX: (viewW - srcW * scale) / 2, offsetY: (viewH - srcH * scale) / 2 };
}

export function toView(t: FitTransform, p: Point): Point {
  return { x: p.x * t.scale + t.offsetX, y: p.y * t.scale + t.offsetY };
}

export function toFrame(t: FitTransform, p: Point): Point {
  return { x: (p.x - t.offsetX) / t.scale, y: (p.y - t.offsetY) / t.scale };
}
