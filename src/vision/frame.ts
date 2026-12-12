/**
 * Fotograma RGBA con forma de ImageData. En el navegador se pasa un ImageData real;
 * en Node (pruebas) basta un objeto con la misma forma.
 */
export interface Frame {
  data: Uint8ClampedArray;
  width: number;
  height: number;
}

/** Bound capture and contour extraction in either camera orientation. */
export function processingSize(videoWidth: number, videoHeight: number) {
  const scale = Math.min(1, 640 / Math.max(videoWidth, videoHeight));
  return {
    width: Math.max(1, Math.round(videoWidth * scale)),
    height: Math.max(1, Math.round(videoHeight * scale)),
  };
}
