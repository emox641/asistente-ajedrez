import type * as CvNamespace from '@techstark/opencv-js';
import type { Frame } from './frame';

/** API de OpenCV.js ya inicializada. */
export type CV = typeof CvNamespace;

let instance: CV | null = null;
let loading: Promise<void> | null = null;

/**
 * Carga OpenCV.js una sola vez (idempotente; llamadas concurrentes comparten la misma
 * promesa). Según la versión, el paquete exporta una promesa del módulo, el módulo ya
 * listo o un módulo que avisa con `onRuntimeInitialized`: se aceptan las tres formas.
 */
export function loadCv(): Promise<void> {
  if (instance) return Promise.resolve();
  if (!loading) {
    loading = (async () => {
      const { opencvBox } = await import('./cvModule');
      const mod: any = opencvBox.ns;
      instance = (await resolveCvModule(mod.default ?? mod)).cv as CV;
    })().catch((err) => {
      loading = null;
      throw err;
    });
  }
  return loading;
}

/**
 * Espera a que el módulo de OpenCV esté listo SIN usar `await` sobre él: el módulo de
 * Emscripten es "thenable" y en la compilación de producción su `then` lanza
 * "Promise.prototype.then called on incompatible receiver". Se acepta una promesa real
 * del módulo, un módulo ya listo o uno que avisa con `onRuntimeInitialized` (con sondeo
 * de `Mat` como respaldo por si el aviso ya pasó). Devuelve `{ cv }` porque resolver una
 * promesa con el módulo volvería a llamar a su `then`.
 */
export async function resolveCvModule(cv: any, timeoutMs = 120_000): Promise<{ cv: any }> {
  if (cv instanceof Promise) cv = await cv;
  if (cv?.Mat) return { cv };
  if (!cv) throw new Error('OpenCV no se pudo importar');
  await new Promise<void>((resolve, reject) => {
    const start = Date.now();
    const prev = cv.onRuntimeInitialized;
    let timer: ReturnType<typeof setInterval> | undefined;
    const done = () => {
      if (timer !== undefined) clearInterval(timer);
      resolve();
    };
    cv.onRuntimeInitialized = () => {
      if (typeof prev === 'function') prev();
      done();
    };
    timer = setInterval(() => {
      if (cv.Mat) done();
      else if (Date.now() - start > timeoutMs) {
        clearInterval(timer);
        reject(new Error('OpenCV tardó demasiado en iniciarse'));
      }
    }, 50);
  });
  return { cv };
}

/** OpenCV ya cargado; lanza si aún no se llamó (y esperó) a `loadCv()`. */
export function getCv(): CV {
  if (!instance) throw new Error('OpenCV no está cargado: espera a loadCv() antes de usar la visión');
  return instance;
}

/** Algo que se libera con `.delete()` (Mat, MatVector…). */
export interface Deletable {
  delete(): void;
}

/**
 * Ámbito de propiedad de objetos de OpenCV: cada objeto se registra justo al crearlo
 * (`scope.add(new cv.Mat())`) y `release()` (en un `finally`) los borra todos una sola vez,
 * aunque una operación o una reserva posterior lance a medio camino.
 */
export class MatScope {
  private owned: Deletable[] = [];

  add<T extends Deletable>(obj: T): T {
    this.owned.push(obj);
    return obj;
  }

  release(): void {
    const owned = this.owned;
    this.owned = [];
    let first: unknown = null;
    for (let i = owned.length - 1; i >= 0; i--) {
      try {
        owned[i].delete();
      } catch (err) {
        first ??= err;
      }
    }
    if (first) throw first;
  }
}

/**
 * Mat RGBA (CV_8UC4) con los píxeles del fotograma, registrada en `scope` (que la borrará).
 * Comprueba antes de reservar que el búfer tiene exactamente ancho·alto·4 bytes.
 */
export function matFromFrame(cv: CV, frame: Frame, scope: MatScope): CvNamespace.Mat {
  const { width, height, data } = frame;
  if (!(Number.isInteger(width) && Number.isInteger(height) && width > 0 && height > 0)) {
    throw new Error(`Fotograma con tamaño inválido: ${width}x${height}`);
  }
  if (data.length !== width * height * 4) {
    throw new Error(`Fotograma de ${width}x${height} con ${data.length} bytes (se esperaban ${width * height * 4})`);
  }
  const mat = scope.add(new cv.Mat(height, width, cv.CV_8UC4));
  mat.data.set(data);
  return mat;
}
