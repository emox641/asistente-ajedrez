import './ui/styles.css';
import './app.css';
import { CameraKeeper, FrameWatchdog } from './camera';
import { StockfishEngine } from './engine/StockfishEngine';
import { GameSession, type SessionState } from './game/GameSession';
import { BoardLoop, boardPresentAt, trackPin, GuardedEngine } from './loop';
import { CornerSmoother } from './overlay/CornerSmoother';
import { drawGrid, drawHandles, drawOverlay, nearestCorner } from './overlay/drawOverlay';
import { fitTransform, toFrame, type FitTransform } from './overlay/viewport';
import type { Color, Corners, Mode } from './types';
import { MiniBoard } from './ui/miniBoard';
import { showSetup } from './ui/setupScreen';
import { StatusBar } from './ui/statusBar';
import { loadCv } from './vision/cv';
import { detectBoard } from './vision/detectBoard';
import type { Frame } from './vision/frame';
import { angleOk, homographyFromCorners } from './vision/homography';
import { sampleSquares } from './vision/sampleSquares';
import { StabilityDetector } from './vision/stability';

/** Ancho al que se reduce cada fotograma antes de cualquier llamada de visión. */
const FRAME_W = 640;
/** Radio de las asas de las esquinas y distancia para agarrarlas (CSS px). */
const HANDLE_RADIUS = 14;
const HANDLE_GRAB = 36;

// ---------- DOM ----------
const app = document.querySelector<HTMLDivElement>('#app')!;
app.innerHTML = `
  <div class="app">
    <div class="app-camera">
      <video class="app-video" playsinline muted autoplay></video>
      <canvas class="app-overlay"></canvas>
    </div>
    <div class="app-panel">
      <p class="app-error" role="alert" hidden></p>
      <div class="app-status"></div>
      <p class="app-hint" role="status" hidden></p>
      <div class="app-correction chess-panel chess-actions" hidden>
        <button type="button">No se movió nada</button>
      </div>
      <div class="app-board" hidden></div>
    </div>
    <div class="app-setup"></div>
  </div>`;
const $ = <T extends HTMLElement>(sel: string) => app.querySelector<T>(sel)!;
const video = $<HTMLVideoElement>('.app-video');
const canvas = $<HTMLCanvasElement>('.app-overlay');
const errorEl = $<HTMLParagraphElement>('.app-error');
const statusRoot = $<HTMLDivElement>('.app-status');
const hintEl = $<HTMLParagraphElement>('.app-hint');
const correctionBar = $<HTMLDivElement>('.app-correction');
const boardRoot = $<HTMLDivElement>('.app-board');
const setupRoot = $<HTMLDivElement>('.app-setup');

const errors = new Set<string>();
function renderErrors(): void {
  errorEl.textContent = [...errors].join(' · ');
  errorEl.hidden = errors.size === 0;
}
function showError(message: string): void {
  errors.add(message);
  renderErrors();
}
function clearError(message: string): void {
  if (errors.delete(message)) renderErrors();
}

/** Avisos pasajeros bajo el estado (reflejo, reconexión de la cámara). */
const hints = new Set<string>();
function setHint(message: string, on: boolean): void {
  if (on) hints.add(message);
  else hints.delete(message);
  hintEl.textContent = [...hints].join(' · ');
  hintEl.hidden = hints.size === 0;
}
const ENGINE_ERROR = 'No se pudo cargar el motor';
const GLARE_HINT = 'Hay un reflejo o algo tapa el tablero';
const RECONNECTING = 'Reconectando la cámara…';

// ---------- Motor y visión (se cargan mientras el usuario elige) ----------
const stockfish = new StockfishEngine();
// Lo que recibe GameSession: si una búsqueda falla o no responde, reinicia el motor una vez;
// así nunca se queda en "Pensando…" sin aviso.
const engine = new GuardedEngine(stockfish, {
  onRecovered: () => {
    clearError(ENGINE_ERROR);
    loop.rearm(); // la sesión vuelve a pedir la jugada con la siguiente rejilla estable
  },
  onDead: () => showError(ENGINE_ERROR),
});
const engineReady = stockfish.init().then(
  () => true,
  (err) => {
    console.error(err);
    showError(ENGINE_ERROR);
    return false;
  },
);
const cvReady = loadCv().then(
  () => true,
  (err) => {
    console.error(err);
    showError('No se pudo cargar la visión');
    return false;
  },
);

// ---------- Estado ----------
let player: Color = 'w';
let mode: Mode = 'physical';
let session!: GameSession;
let paused = true;
let processingReady = false;

const status = new StatusBar(statusRoot, {
  onUndo: () => {
    session.undo();
    if (picking) dismissPick(); // Sin historial, undo no cambia el estado ni cierra el selector.
    else loop.rearm();
  },
  onReset: () => {
    loop.unpin();
    session.reset();
    setHint(GLARE_HINT, false);
    loop.rearm();
  },
  onChangeColor: () => void chooseSetup(),
});
let board = new MiniBoard(boardRoot);

const stability = new StabilityDetector();
const loop = new BoardLoop<Frame>({
  detect: detectBoard,
  present: boardPresentAt,
  trackPin,
  sample: (f, c) => sampleSquares(f, c, mode),
  stable: (f, c) => stability.push(f, c),
  onStableGrid: (g) => session.onStableGrid(g),
  smoother: new CornerSmoother(),
  resetStable: () => stability.reset(),
});

// ---------- Corrección ----------
let pickToken = 0;
let picking = false;

function openPick(candidates: Extract<SessionState, { s: 'needs-correction' }>['candidates']): void {
  const token = ++pickToken;
  const s = session;
  picking = true;
  loop.freeze(true); // la sesión sigue en needs-correction hasta que el usuario conteste
  boardRoot.hidden = false;
  correctionBar.hidden = false;
  board.render(s.fen, undefined, player === 'b'); // fija la orientación que usará pickMove
  void board.pickMove(s.fen, candidates.slice(0, 3)).then((moves) => {
    if (token !== pickToken) return;
    picking = false;
    loop.freeze(false);
    correctionBar.hidden = true;
    void loop.exclusive(() => s.applyCorrection(moves)).then(() => loop.rearm());
  });
}

/** Cierra una corrección pendiente: MiniBoard no tiene cancelación, así que se rehace. */
function cancelPick(): void {
  pickToken++;
  picking = false;
  loop.freeze(false);
  correctionBar.hidden = true;
  board = new MiniBoard(boardRoot);
}

function dismissPick(): void {
  if (!picking) return;
  const s = session;
  cancelPick();
  // applyCorrection([]) no aplica ninguna jugada y vuelve al turno actual (rival o tú).
  void loop.exclusive(() => s.applyCorrection([])).then(() => loop.rearm());
}
correctionBar.querySelector('button')!.onclick = dismissPick;

function onState(st: SessionState): void {
  status.show(st);
  canvas.classList.toggle('is-editable', st.s === 'waiting-start');
  loop.setAutoUnpin(st.s !== 'waiting-start');
  if (st.s === 'needs-correction') {
    if (!picking) openPick(st.candidates);
    return;
  }
  if (picking) cancelPick();
  boardRoot.hidden = st.s === 'waiting-start' || st.s === 'board-lost';
  board.render(session.fen, st.s === 'your-turn' ? st.best : undefined, player === 'b');
}

function newSession(): void {
  const s = new GameSession(player, engine);
  s.onChange((st) => {
    if (s === session) onState(st);
  });
  session = s;
  onState(s.state);
}

async function chooseSetup(): Promise<void> {
  paused = true;
  setupRoot.hidden = false;
  const choice = await showSetup(setupRoot);
  setupRoot.hidden = true;
  player = choice.player;
  mode = choice.mode;
  if (session) {
    if (picking) cancelPick();
    session.reset(); // detiene el motor si estaba pensando
  }
  loop.unpin();
  newSession();
  loop.rearm();
  setHint(GLARE_HINT, false);
  paused = false;
}

// ---------- Fotogramas ----------
type Ctx2D = CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D;
let grabCanvas: OffscreenCanvas | HTMLCanvasElement | null = null;
let grabCtx: Ctx2D | null = null;
let frameW = 0;
let frameH = 0;

/** Fotograma actual reducido a 640 px de ancho (misma proporción). Un solo lienzo reutilizado. */
function grabFrame(): Frame | null {
  const vw = video.videoWidth;
  const vh = video.videoHeight;
  if (!vw || !vh) return null;
  const h = Math.round((vh * FRAME_W) / vw);
  if (!grabCanvas) {
    grabCanvas = typeof OffscreenCanvas !== 'undefined' ? new OffscreenCanvas(FRAME_W, h) : document.createElement('canvas');
    grabCtx = grabCanvas.getContext('2d', { willReadFrequently: true }) as Ctx2D | null;
  }
  if (!grabCtx) return null;
  if (grabCanvas.width !== FRAME_W || grabCanvas.height !== h) {
    grabCanvas.width = FRAME_W;
    grabCanvas.height = h;
  }
  frameW = FRAME_W;
  frameH = h;
  grabCtx.drawImage(video, 0, 0, FRAME_W, h);
  return grabCtx.getImageData(0, 0, FRAME_W, h);
}

// ---------- Superposición ----------
const overlayCtx = canvas.getContext('2d')!;
let view: FitTransform | null = null;
/** Esquinas mientras el usuario arrastra una asa. */
let dragCorners: Corners | null = null;
let dragIndex = -1;

function defaultCorners(): Corners {
  const s = Math.min(frameW, frameH) * 0.6;
  const x = (frameW - s) / 2;
  const y = (frameH - s) / 2;
  return [{ x, y }, { x: x + s, y }, { x: x + s, y: y + s }, { x, y: y + s }];
}

/** Esquinas que se pueden editar ahora (detectadas o, si no hay, un cuadrado inicial). */
function editableCorners(): Corners | null {
  if (!frameW) return null;
  return dragCorners ?? loop.corners ?? loop.editablePin ?? defaultCorners();
}

function draw(): void {
  const dpr = window.devicePixelRatio || 1;
  const cw = canvas.clientWidth;
  const ch = canvas.clientHeight;
  const pw = Math.round(cw * dpr);
  const ph = Math.round(ch * dpr);
  if (canvas.width !== pw || canvas.height !== ph) {
    canvas.width = pw;
    canvas.height = ph;
  }
  overlayCtx.setTransform(1, 0, 0, 1, 0, 0);
  overlayCtx.clearRect(0, 0, pw, ph);
  if (!frameW || !cw || !ch) return;
  // El fotograma de 640 px tiene la proporción del vídeo, que se ve con object-fit: cover.
  view = fitTransform(frameW, frameH, cw, ch, 'cover');
  const k = dpr * view.scale;
  overlayCtx.setTransform(k, 0, 0, k, dpr * view.offsetX, dpr * view.offsetY);
  const unit = 1 / view.scale; // 1 CSS px en coordenadas del fotograma

  const st = session.state;
  const corners = st.s === 'waiting-start' ? editableCorners() : loop.corners;
  if (!corners) return;
  let h: number[];
  try {
    h = homographyFromCorners(corners);
  } catch {
    return; // esquinas degeneradas (p. ej. arrastradas una encima de otra)
  }
  if (st.s === 'waiting-start') {
    drawGrid(overlayCtx as CanvasRenderingContext2D, h, unit);
    drawHandles(overlayCtx as CanvasRenderingContext2D, corners, HANDLE_RADIUS * unit, unit);
  } else if (st.s === 'your-turn' && session.orientation) {
    drawOverlay(overlayCtx as CanvasRenderingContext2D, h, st.best, session.orientation);
  }
}

function pointerToFrame(e: PointerEvent) {
  const r = canvas.getBoundingClientRect();
  return toFrame(view!, { x: e.clientX - r.left, y: e.clientY - r.top });
}

canvas.addEventListener('pointerdown', (e) => {
  if (session.state.s !== 'waiting-start' || !view) return;
  const corners = editableCorners();
  if (!corners) return;
  const i = nearestCorner(corners, pointerToFrame(e), HANDLE_GRAB / view.scale);
  if (i < 0) return;
  e.preventDefault();
  canvas.setPointerCapture(e.pointerId);
  dragIndex = i;
  dragCorners = corners.map((p) => ({ ...p })) as Corners;
});
canvas.addEventListener('pointermove', (e) => {
  if (dragIndex < 0 || !dragCorners || !view) return;
  e.preventDefault();
  const p = pointerToFrame(e);
  dragCorners[dragIndex] = {
    x: Math.min(Math.max(p.x, 0), frameW),
    y: Math.min(Math.max(p.y, 0), frameH),
  };
});
const endDrag = () => {
  if (dragIndex < 0 || !dragCorners) return;
  loop.pin(dragCorners, grabFrame()); // fijadas: se usan como prev del seguimiento
  dragIndex = -1;
  dragCorners = null;
};
canvas.addEventListener('pointerup', endDrag);
canvas.addEventListener('pointercancel', endDrag);

// ---------- Bucle ----------
const watchdog = new FrameWatchdog();
/** Generación de la cadena de fotogramas: al relanzarla, las llamadas viejas se ignoran. */
let chain = 0;
let lastVideoTime = -1;

function onFrame(gen: number): void {
  if (gen !== chain) return;
  watchdog.frame(performance.now());
  if (processingReady && !paused && dragIndex < 0) {
    const frame = grabFrame();
    if (frame) {
      const r = loop.step(frame);
      status.showAngleHint(r.corners !== null && !angleOk(r.corners));
      if (r.event === 'obstructed') setHint(GLARE_HINT, true);
      else if (r.event === 'grid' || r.event === 'lost') setHint(GLARE_HINT, false);
    }
  }
  draw();
  scheduleFrame(gen);
}

function scheduleFrame(gen: number): void {
  if (typeof video.requestVideoFrameCallback === 'function') video.requestVideoFrameCallback(() => onFrame(gen));
  else requestAnimationFrame(() => {
    if (gen !== chain) return;
    if (video.readyState < HTMLMediaElement.HAVE_CURRENT_DATA || video.currentTime === lastVideoTime) {
      scheduleFrame(gen);
      return;
    }
    lastVideoTime = video.currentTime;
    onFrame(gen);
  });
}

/** Empieza (o relanza) la cadena de fotogramas; la anterior queda muerta. */
function restartChain(): void {
  chain++;
  void video.play().catch(() => {});
  scheduleFrame(chain);
}

const camera = new CameraKeeper(video, {
  onAttached: () => watchdog.watchFrames(performance.now()),
  onReconnecting: () => {
    chain++;
    setHint(RECONNECTING, true);
    watchdog.pause();
  },
  onReconnected: () => {
    watchdog.armRetry(performance.now());
    setHint(RECONNECTING, false);
    clearError('No se pudo abrir la cámara');
    loop.rearm();
    restartChain();
  },
  onError: (err) => {
    watchdog.armRetry(performance.now());
    console.error(err);
    setHint(RECONNECTING, false);
    showError('No se pudo abrir la cámara');
  },
});

/** Vigilante en cada rAF: si no llegan fotogramas, relanza la cadena o reabre la cámara. */
function watch(): void {
  if (document.visibilityState === 'visible' && !camera.waitingForUnmute) {
    const action = watchdog.check(performance.now());
    if (action === 'kick') restartChain();
    else if (action === 'restart') void camera.restart();
  }
  requestAnimationFrame(watch);
}

// ---------- Arranque ----------
async function main(): Promise<void> {
  await chooseSetup();
  requestAnimationFrame(watch);
  try {
    await camera.start();
    watchdog.frame(performance.now());
    restartChain();
  } catch (err) {
    console.error(err);
    showError('No se pudo abrir la cámara');
    watchdog.armRetry(performance.now());
  }
  [processingReady] = await Promise.all([cvReady, engineReady]);
}

void main();
