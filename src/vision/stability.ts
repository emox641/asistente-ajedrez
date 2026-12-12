import type { Corners } from '../types';
import type { Frame } from './frame';
import { homographyFromCorners, project } from './homography';

/**
 * Residuo máximo (gris 0–255, media absoluta por casilla) entre fotogramas seguidos, una
 * vez compensado el temblor del registro (ver `StabilityDetector`).
 */
export const STABLE_DIFF = 4;
/**
 * Residuo máximo por casilla respecto al primer fotograma de la ventana quieta. Atrapa
 * movimientos lentos (una pieza que se arrastra despacio cambia poco entre fotogramas pero
 * acumula mucho); 6 deja margen al ruido del sensor y queda muy por debajo de lo que
 * cambia una casilla al entrar, salir o atravesarla una pieza (decenas de niveles).
 */
export const DRIFT_DIFF = 6;
/** Fotogramas quietos seguidos necesarios (≈ 0.5 s a 30 fps). */
export const STABLE_FRAMES = 15;
/** Desplazamiento máximo (px de imagen) que se busca al realinear una casilla. */
export const MAX_ALIGN_PX = 4;

/** Muestras por lado de la ventana de cada casilla (24 × 24). */
const G = 24;
/** Submuestras por lado de cada muestra (media de área 2 × 2 de su celda). */
const SUB = 2;
/** Pasadas del suavizado binomial [1 2 1] sobre la rejilla de cada casilla. */
const SMOOTH = 2;
/** Margen interior de la ventana (fracción de casilla): lejos de las líneas entre casillas. */
const INSET = 0.1;
const PER_SQUARE = G * G;
/** Paso de la rejilla en unidades de tablero (casilla = 1). */
const CELL = (1 - 2 * INSET) / G;
/**
 * Textura mínima (determinante de la matriz de gradientes de la rejilla) para estimar el
 * desplazamiento de una casilla. Por debajo (casilla vacía con solo ruido de sensor, que
 * da desplazamientos aleatorios) la casilla no entra en el ajuste del temblor común.
 */
const MIN_TEXTURE = 1000;
/** Una casilla cuyo desplazamiento se aparta del campo común más de esto (px) es un outlier. */
const OUTLIER_PX = 0.75;

/**
 * Detector de imagen quieta medido sobre el propio tablero, casilla a casilla.
 *
 * 1. Registro: cada fotograma se rectifica con las esquinas actuales (compensa que el
 *    celular se mueva en la mano).
 * 2. Muestreo con media de área: de cada casilla, rejilla de 24×24 muestras de la ventana
 *    interior [0.1, 0.9]²; cada muestra promedia 2×2 lecturas bilineales de su celda y la
 *    rejilla se suaviza (binomial, dos pasadas). Así las lecturas no saltan con un
 *    desplazamiento subpíxel (sin aliasing de los contornos finos) y el desplazamiento
 *    se puede compensar por interpolación.
 * 3. Temblor del registro: las esquinas de `detectBoard` (aun suavizadas) tiemblan ±0.2–1 px
 *    por fotograma. Ese temblor desplaza el contenido de todas las casillas según un campo
 *    proyectivo: el error de las cuatro esquinas equivale a una homografía casi identidad
 *    en el tablero rectificado. Se estima el desplazamiento de cada casilla con textura
 *    (Lucas–Kanade, hasta 4 px) y se ajusta esa perturbación proyectiva de 8 parámetros
 *    a todo el tablero (ajuste robusto: se repite sin las casillas que se apartan más de
 *    0.75 px). El
 *    residuo de cada casilla se mide tras desplazarla según el campo común, no según su
 *    propio desplazamiento: así una pieza que se mueve, aunque sea 2 px sobre un fondo
 *    liso, no se "explica" como temblor.
 *
 * Es estable cuando, durante 15 fotogramas seguidos, el mayor residuo por casilla respecto
 * al fotograma anterior es < 4 y respecto al primer fotograma de la ventana es < 6. El
 * primer fotograma cuenta como 1; un fotograma que no cumple, un cambio de tamaño o unas
 * esquinas nulas reinician la cuenta. Sin OpenCV ni asignaciones grandes por fotograma.
 */
export class StabilityDetector {
  private prev = new Float32Array(64 * PER_SQUARE);
  private cur = new Float32Array(64 * PER_SQUARE);
  private ref = new Float32Array(64 * PER_SQUARE);
  /** Paso de la rejilla en px de imagen (por casilla). */
  private spacing = new Float32Array(64);
  private shiftX = new Float64Array(64);
  private shiftY = new Float64Array(64);
  private textured = new Uint8Array(64);
  private hasPrev = false;
  private width = 0;
  private height = 0;
  private count = 0;

  push(frame: Frame, corners: Corners | null): boolean {
    if (!corners) {
      this.reset();
      return false;
    }
    if (frame.width !== this.width || frame.height !== this.height) {
      this.reset();
      this.width = frame.width;
      this.height = frame.height;
    }
    sampleBoard(frame, corners, this.cur, this.spacing);
    if (!this.hasPrev) {
      this.count = 1;
      this.ref.set(this.cur);
    } else if (
      this.maxResidual(this.prev, this.cur) < STABLE_DIFF &&
      this.maxResidual(this.ref, this.cur) < DRIFT_DIFF
    ) {
      this.count++;
    } else {
      this.count = 1;
      this.ref.set(this.cur);
    }
    const t = this.prev;
    this.prev = this.cur;
    this.cur = t;
    this.hasPrev = true;
    return this.count >= STABLE_FRAMES;
  }

  reset(): void {
    this.hasPrev = false;
    this.count = 0;
    this.width = 0;
    this.height = 0;
  }

  /** Mayor residuo por casilla entre `a` y `b` tras compensar el temblor común del registro. */
  private maxResidual(a: Float32Array, b: Float32Array): number {
    // Desplazamiento propio de cada casilla con textura, en unidades de tablero (casilla = 1).
    for (let k = 0; k < 64; k++) {
      const s = lkShift(a, b, k * PER_SQUARE, MAX_ALIGN_PX / this.spacing[k]);
      this.textured[k] = s.ok ? 1 : 0;
      this.shiftX[k] = s.tx * CELL;
      this.shiftY[k] = s.ty * CELL;
    }
    let field = fitPerturbation(this.shiftX, this.shiftY, this.textured);
    // Segunda pasada sin las casillas que no siguen el campo (piezas que se mueven).
    let changed = false;
    for (let k = 0; k < 64; k++) {
      if (!this.textured[k]) continue;
      const f = evalPerturbation(field, k);
      const off = Math.hypot(this.shiftX[k] - f.x, this.shiftY[k] - f.y);
      if (off > (OUTLIER_PX * CELL) / this.spacing[k]) {
        this.textured[k] = 0;
        changed = true;
      }
    }
    if (changed) field = fitPerturbation(this.shiftX, this.shiftY, this.textured);

    let worst = 0;
    for (let k = 0; k < 64; k++) {
      const f = evalPerturbation(field, k);
      const r = residualAt(a, b, k * PER_SQUARE, f.x / CELL, f.y / CELL);
      if (r > worst) worst = r;
    }
    return worst;
  }
}

/** Rejilla de muestras (media de área, suavizada) de la ventana interior de cada casilla. */
function sampleBoard(frame: Frame, corners: Corners, out: Float32Array, spacing: Float32Array): void {
  const h = homographyFromCorners(corners);
  const { data, width, height } = frame;
  const maxX = width - 1.001;
  const maxY = height - 1.001;
  const stride = width * 4;
  const FINE = G * SUB;
  const sub = CELL / SUB;
  const inv = 1 / (SUB * SUB);
  for (let row = 0; row < 8; row++) {
    for (let col = 0; col < 8; col++) {
      const k = row * 8 + col;
      const a = project(h, { x: col + INSET, y: row + 0.5 });
      const b = project(h, { x: col + 1 - INSET, y: row + 0.5 });
      const c = project(h, { x: col + 0.5, y: row + INSET });
      const d = project(h, { x: col + 0.5, y: row + 1 - INSET });
      const extent = (Math.hypot(b.x - a.x, b.y - a.y) + Math.hypot(d.x - c.x, d.y - c.y)) / 2;
      spacing[k] = Math.max(0.5, extent / G);
      const base = k * PER_SQUARE;
      out.fill(0, base, base + PER_SQUARE);
      // Lecturas finas (G·SUB por lado), fila a fila con la homografía incremental en x.
      for (let fj = 0; fj < FINE; fj++) {
        const by = row + INSET + (fj + 0.5) * sub;
        const bx0 = col + INSET + 0.5 * sub;
        let nx = h[0] * bx0 + h[1] * by + h[2];
        let ny = h[3] * bx0 + h[4] * by + h[5];
        let nw = h[6] * bx0 + h[7] * by + h[8];
        const rowBase = base + ((fj / SUB) | 0) * G;
        for (let fi = 0; fi < FINE; fi++) {
          let x = nx / nw;
          let y = ny / nw;
          nx += h[0] * sub;
          ny += h[3] * sub;
          nw += h[6] * sub;
          x = x < 0 ? 0 : x > maxX ? maxX : x;
          y = y < 0 ? 0 : y > maxY ? maxY : y;
          const x0 = x | 0;
          const y0 = y | 0;
          const fx = x - x0;
          const fy = y - y0;
          const i00 = (y0 * width + x0) * 4;
          const i10 = i00 + 4;
          const i01 = i00 + stride;
          const i11 = i01 + 4;
          const g00 = 0.299 * data[i00] + 0.587 * data[i00 + 1] + 0.114 * data[i00 + 2];
          const g10 = 0.299 * data[i10] + 0.587 * data[i10 + 1] + 0.114 * data[i10 + 2];
          const g01 = 0.299 * data[i01] + 0.587 * data[i01 + 1] + 0.114 * data[i01 + 2];
          const g11 = 0.299 * data[i11] + 0.587 * data[i11 + 1] + 0.114 * data[i11 + 2];
          out[rowBase + ((fi / SUB) | 0)] +=
            ((1 - fy) * ((1 - fx) * g00 + fx * g10) + fy * ((1 - fx) * g01 + fx * g11)) * inv;
        }
      }
      for (let p = 0; p < SMOOTH; p++) smoothGrid(out, base);
    }
  }
}

const tmp = new Float32Array(PER_SQUARE);

/** Suavizado binomial [1 2 1]/4 en cada eje sobre la rejilla de una casilla. */
function smoothGrid(a: Float32Array, base: number): void {
  for (let j = 0; j < G; j++) {
    for (let i = 0; i < G; i++) {
      const l = a[base + j * G + Math.max(0, i - 1)];
      const r = a[base + j * G + Math.min(G - 1, i + 1)];
      tmp[j * G + i] = (l + 2 * a[base + j * G + i] + r) / 4;
    }
  }
  for (let j = 0; j < G; j++) {
    for (let i = 0; i < G; i++) {
      const u = tmp[Math.max(0, j - 1) * G + i];
      const d = tmp[Math.min(G - 1, j + 1) * G + i];
      a[base + j * G + i] = (u + 2 * tmp[j * G + i] + d) / 4;
    }
  }
}

/** Lectura bilineal de la rejilla de una casilla (bordes replicados). */
function gridAt(a: Float32Array, base: number, x: number, y: number): number {
  const cx = Math.min(Math.max(x, 0), G - 1.001);
  const cy = Math.min(Math.max(y, 0), G - 1.001);
  const x0 = Math.floor(cx);
  const y0 = Math.floor(cy);
  const fx = cx - x0;
  const fy = cy - y0;
  const i = base + y0 * G + x0;
  return (1 - fy) * ((1 - fx) * a[i] + fx * a[i + 1]) + fy * ((1 - fx) * a[i + G] + fx * a[i + G + 1]);
}

const gradX = new Float32Array(PER_SQUARE);
const gradY = new Float32Array(PER_SQUARE);

/**
 * Desplazamiento (en muestras) que lleva la casilla de `a` a la de `b`: Lucas–Kanade
 * iterativo con los gradientes de `a` tomados una sola vez en la rejilla (el temblor es
 * de pocas muestras y la rejilla está suavizada), |t| ≤ `maxShift`. `ok` = la casilla
 * tiene textura suficiente en las dos direcciones para estimarlo.
 */
function lkShift(a: Float32Array, b: Float32Array, base: number, maxShift: number): { tx: number; ty: number; ok: boolean } {
  let sxx = 0;
  let sxy = 0;
  let syy = 0;
  for (let j = 1; j < G - 1; j++) {
    for (let i = 1; i < G - 1; i++) {
      const o = base + j * G + i;
      const gx = (a[o + 1] - a[o - 1]) / 2;
      const gy = (a[o + G] - a[o - G]) / 2;
      gradX[j * G + i] = gx;
      gradY[j * G + i] = gy;
      sxx += gx * gx;
      sxy += gx * gy;
      syy += gy * gy;
    }
  }
  const det = sxx * syy - sxy * sxy;
  if (det < MIN_TEXTURE) return { tx: 0, ty: 0, ok: false };
  let tx = 0;
  let ty = 0;
  for (let iter = 0; iter < 5; iter++) {
    let sxe = 0;
    let sye = 0;
    for (let j = 1; j < G - 1; j++) {
      for (let i = 1; i < G - 1; i++) {
        const e = b[base + j * G + i] - gridAt(a, base, i + tx, j + ty);
        sxe += gradX[j * G + i] * e;
        sye += gradY[j * G + i] * e;
      }
    }
    const dx = (syy * sxe - sxy * sye) / det;
    const dy = (sxx * sye - sxy * sxe) / det;
    tx += dx;
    ty += dy;
    const n = Math.hypot(tx, ty);
    if (n > maxShift) {
      tx *= maxShift / n;
      ty *= maxShift / n;
    }
    if (Math.abs(dx) < 0.01 && Math.abs(dy) < 0.01) break;
  }
  return { tx, ty, ok: true };
}

/** Residuo medio absoluto (interior de la rejilla) entre `b` y `a` desplazada (tx, ty) muestras. */
function residualAt(a: Float32Array, b: Float32Array, base: number, tx: number, ty: number): number {
  let sum = 0;
  for (let j = 1; j < G - 1; j++) {
    for (let i = 1; i < G - 1; i++) {
      sum += Math.abs(b[base + j * G + i] - gridAt(a, base, i + tx, j + ty));
    }
  }
  return sum / ((G - 2) * (G - 2));
}

/** Coordenadas normalizadas ([-1, 1]) del centro de la casilla `k`. */
function centre(k: number): { x: number; y: number } {
  return { x: ((k & 7) + 0.5 - 4) / 4, y: ((k >> 3) + 0.5 - 4) / 4 };
}

/**
 * Perturbación proyectiva pequeña (8 parámetros, linealizada) que mejor explica los
 * desplazamientos medidos: un error en las cuatro esquinas desplaza el contenido del
 * tablero rectificado exactamente según una homografía cercana a la identidad, cuyo
 * desplazamiento, a primer orden y en coordenadas normalizadas, es
 *   dx = p0·x + p1·y + p2 − x·(p6·x + p7·y)
 *   dy = p3·x + p4·y + p5 − y·(p6·x + p7·y).
 * Mínimos cuadrados sobre las casillas marcadas; con menos de 5, solo la traslación
 * media; sin ninguna, cero. Los desplazamientos van en unidades de tablero (casilla = 1),
 * que equivalen a 4 unidades normalizadas por cada 1 (por eso el factor 4).
 */
function fitPerturbation(sx: Float64Array, sy: Float64Array, use: Uint8Array): number[] {
  const p = [0, 0, 0, 0, 0, 0, 0, 0];
  let n = 0;
  let mx = 0;
  let my = 0;
  for (let k = 0; k < 64; k++) {
    if (!use[k]) continue;
    n++;
    mx += sx[k];
    my += sy[k];
  }
  if (n === 0) return p;
  if (n < 5) {
    p[2] = mx / n / 4;
    p[5] = my / n / 4;
    return p;
  }
  const m: number[][] = Array.from({ length: 8 }, () => new Array<number>(9).fill(0));
  const add = (row: number[], rhs: number) => {
    for (let i = 0; i < 8; i++) {
      if (row[i] === 0) continue;
      for (let j = 0; j < 8; j++) m[i][j] += row[i] * row[j];
      m[i][8] += row[i] * rhs;
    }
  };
  for (let k = 0; k < 64; k++) {
    if (!use[k]) continue;
    const { x, y } = centre(k);
    add([x, y, 1, 0, 0, 0, -x * x, -x * y], sx[k] / 4);
    add([0, 0, 0, x, y, 1, -x * y, -y * y], sy[k] / 4);
  }
  for (let col = 0; col < 8; col++) {
    let piv = col;
    for (let r = col + 1; r < 8; r++) if (Math.abs(m[r][col]) > Math.abs(m[piv][col])) piv = r;
    if (Math.abs(m[piv][col]) < 1e-9) {
      // Casillas casi alineadas: no hay información para el modelo completo.
      p[2] = mx / n / 4;
      p[5] = my / n / 4;
      return p;
    }
    [m[col], m[piv]] = [m[piv], m[col]];
    for (let r = 0; r < 8; r++) {
      if (r === col) continue;
      const f = m[r][col] / m[col][col];
      for (let q = col; q <= 8; q++) m[r][q] -= f * m[col][q];
    }
  }
  for (let i = 0; i < 8; i++) p[i] = m[i][8] / m[i][i];
  return p;
}

/** Desplazamiento (unidades de tablero) que predice la perturbación en el centro de `k`. */
function evalPerturbation(p: number[], k: number): { x: number; y: number } {
  const { x, y } = centre(k);
  const w = p[6] * x + p[7] * y;
  return {
    x: 4 * (p[0] * x + p[1] * y + p[2] - x * w),
    y: 4 * (p[3] * x + p[4] * y + p[5] - y * w),
  };
}
