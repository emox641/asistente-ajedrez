import { expect, it } from 'vitest';
import { processingSize } from '../../src/vision/frame';

it.each([
  [720, 1280, 360, 640],
  [1280, 720, 640, 360],
  [640, 480, 640, 480],
  [240, 320, 240, 320],
])('bounds a %ix%i camera readback to %ix%i', (w, h, width, height) => {
  expect(processingSize(w, h)).toEqual({ width, height });
});
