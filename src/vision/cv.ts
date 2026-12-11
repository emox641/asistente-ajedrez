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
      const mod: any = await import('@techstark/opencv-js');
      let cv: any = mod.default ?? mod;
      if (cv && typeof cv.then === 'function') {
        cv = await cv;
      } else if (!cv?.Mat) {
        await new Promise<void>((resolve) => {
          cv.onRuntimeInitialized = () => resolve();
        });
      }
      instance = cv as CV;
    })().catch((err) => {
      loading = null;
      throw err;
    });
  }
  return loading;
}

/** OpenCV ya cargado; lanza si aún no se llamó (y esperó) a `loadCv()`. */
export function getCv(): CV {
  if (!instance) throw new Error('OpenCV no está cargado: espera a loadCv() antes de usar la visión');
  return instance;
}

/** Mat RGBA (CV_8UC4) con los píxeles del fotograma. Quien la recibe debe llamar a `.delete()`. */
export function matFromFrame(cv: CV, frame: Frame): CvNamespace.Mat {
  const mat = new cv.Mat(frame.height, frame.width, cv.CV_8UC4);
  mat.data.set(frame.data);
  return mat;
}
