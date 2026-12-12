import { BoardLoop, boardPresentAt, trackPin } from '../src/loop';
import { CornerSmoother } from '../src/overlay/CornerSmoother';
import type { Corners } from '../src/types';
import { getCv, loadCv } from '../src/vision/cv';
import { detectBoard } from '../src/vision/detectBoard';
import type { Frame } from '../src/vision/frame';
import { sampleSquares } from '../src/vision/sampleSquares';
import { StabilityDetector } from '../src/vision/stability';
import { jitter, noiseFrames, renderBoard, SCREEN, startCells, withHand } from '../tests/fixtures/make';

await loadCv();
const width = 640, height = 360;
const corners: Corners = [{ x: 168, y: 28 }, { x: 472, y: 28 }, { x: 472, y: 332 }, { x: 168, y: 332 }];
const rendered = renderBoard({ corners, palette: SCREEN, cells: startCells(), style: 'flat' }).frame;
const board = { width, height, data: rendered.data.slice(0, width * height * 4) };
const hand = withHand(board);
const noise = noiseFrames(width, height);
// The Mat view exposes the current wasm buffer even in builds that hide HEAP8.
const cv = getCv();
const meter = new cv.Mat(1, 1, cv.CV_8U);
const mib = (bytes: number) => (bytes / 1048576).toFixed(2);
console.log('scenario frame wasmMiB heapUsedMiB arrayBuffersMiB visible stable samples (GC at checkpoints: %s)', Boolean(global.gc));
try {
  for (const scenario of ['stable', 'absent', 'covered', 'pinned']) {
    const stability = new StabilityDetector();
    let time = 0, samples = 0, visible = 0, stable = 0;
    const loop = new BoardLoop<Frame>({
      detect: detectBoard, present: boardPresentAt, trackPin,
      sample: (f, c) => { samples++; return sampleSquares(f, c, 'screen'); },
      stable: (f, c) => stability.push(f, c), resetStable: () => stability.reset(),
      smoother: new CornerSmoother(), now: () => time,
      // Model waiting-start retries on a deterministic 15 fps clock.
      onStableGrid: async grid => { if (grid) loop.retryStable(); },
    });
    if (scenario === 'pinned') loop.pin(corners, board);
    for (let i = 1; i <= 750; i++) {
      const frame = scenario === 'absent' ? noise.next().value : jitter(scenario === 'covered' ? hand : board, i);
      time = i * 1000 / 15;
      const step = loop.step(frame);
      if (step.corners) visible++;
      if (step.stable) stable++;
      await new Promise<void>(resolve => setImmediate(resolve));
      if (i % 250 === 0) {
        global.gc?.();
        const { heapUsed, arrayBuffers } = process.memoryUsage();
        console.log(scenario, i, mib(meter.data.buffer.byteLength), mib(heapUsed), mib(arrayBuffers), visible, stable, samples);
      }
    }
  }
} finally {
  meter.delete();
}
