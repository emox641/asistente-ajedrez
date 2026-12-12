import * as opencvNs from '@techstark/opencv-js';

/**
 * Envoltorio para la importación dinámica de OpenCV. El espacio de nombres del paquete
 * expone `then` (el módulo de Emscripten es "thenable"), así que `await import(...)` sobre
 * el paquete directo intentaría resolverlo y lanza en producción. Exportar el espacio de
 * nombres dentro de un objeto evita que la promesa de `import()` lo trate como thenable.
 */
export const opencvBox: { ns: any } = { ns: opencvNs };
