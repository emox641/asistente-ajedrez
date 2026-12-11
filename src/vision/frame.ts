/**
 * Fotograma RGBA con forma de ImageData. En el navegador se pasa un ImageData real;
 * en Node (pruebas) basta un objeto con la misma forma.
 */
export interface Frame {
  data: Uint8ClampedArray;
  width: number;
  height: number;
}
