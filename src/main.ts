import './ui/styles.css';
import './app.css';
import { Chess } from 'chess.js';
import type { UciMove } from './types';
import { CameraKeeper, FrameWatchdog } from './camera';
import { StockfishEngine } from './engine/StockfishEngine';
import { STOCKFISH_NPM_VERSION } from './engine/version';
import { GameSession, type SessionState } from './game/GameSession';
import { BoardLoop, afterStep, boardPresentAt, forwardGrid, trackPin, GuardedEngine } from './loop';
import { CornerSmoother } from './overlay/CornerSmoother';
import { drawGrid, drawHandles, drawOverlay, nearestCorner } from './overlay/drawOverlay';
import { fitTransform, toFrame, type FitTransform } from './overlay/viewport';
import type { Color, Corners, Mode } from './types';
import { MiniBoard } from './ui/miniBoard';
import { choosePromotion } from './ui/promotionPicker';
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
      <p class="app-engine" role="status" hidden></p>
      <button type="button" class="app-engine-retry" hidden>Reintentar la carga del motor</button>
      <div class="app-status"></div>
      <div class="app-decision" aria-live="polite"></div>
      <p class="app-hint" role="status" hidden></p>
      <div class="app-correction chess-panel chess-actions" hidden>
        <button type="button">No se movió nada</button>
      </div>
      <div class="app-board" hidden></div>
      <details class="app-about">
        <summary>Acerca de</summary>
        <p>Motor: Stockfish 19 (GPL-3.0), paquete npm <code>stockfish</code> ${STOCKFISH_NPM_VERSION} (Stockfish.js).</p>
        <ul>
          <li><a href="https://github.com/official-stockfish/Stockfish" target="_blank" rel="noopener">Stockfish (código fuente)</a></li>
          <li><a href="https://github.com/nmrugg/stockfish.js" target="_blank" rel="noopener">Stockfish.js (código fuente de la versión para el navegador)</a></li>
          <li><a href="https://www.npmjs.com/package/stockfish/v/${STOCKFISH_NPM_VERSION}" target="_blank" rel="noopener">Paquete npm stockfish ${STOCKFISH_NPM_VERSION}</a></li>
          <li><a href="/engine/Copying.txt" target="_blank">Licencia (GPL-3.0)</a></li>
        </ul>
      </details>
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
const decision = $<HTMLDivElement>('.app-decision');
const engineStatus = $<HTMLParagraphElement>('.app-engine');
const engineRetry = $<HTMLButtonElement>('.app-engine-retry');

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
/** Sin progreso de descarga durante este tiempo se ofrece reintentar (la descarga sigue). */
const ENGINE_STALL_MS = 8000;
let engineStall: ReturnType<typeof setTimeout> | undefined;
function engineProgress(fraction: number): void {
  clearTimeout(engineStall);
  engineStatus.hidden = false;
  engineStatus.textContent = `Descargando el motor… ${Math.round(fraction * 100)} %`;
  engineRetry.hidden = true;
  engineStall = setTimeout(() => {
    engineStatus.textContent += ' (la descarga va lenta)';
    engineRetry.hidden = false;
  }, ENGINE_STALL_MS);
}
function engineReady(): void {
  clearTimeout(engineStall);
  engineStatus.hidden = true;
  engineRetry.hidden = true;
  clearError(ENGINE_ERROR);
}
function engineDead(): void {
  clearTimeout(engineStall);
  engineStatus.hidden = true;
  engineRetry.hidden = false;
  showError(ENGINE_ERROR);
}
/** Identifica la versión publicada en el registro de arranque. */
const BUILD_ID = '12dic-d';

/** Deja constancia del paso de arranque (ver el diagnóstico de index.html). */
function bootStep(step: string): void {
  (window as unknown as { __bootStep?: (s: string) => void }).__bootStep?.(step);
}

/** iPhone/iPad (también iPadOS que se presenta como Mac). */
const UA = navigator.userAgent ?? '';
const IS_IOS = /iPhone|iPad|iPod/.test(UA) || (UA.includes('Macintosh') && navigator.maxTouchPoints > 1);
const stockfish = new StockfishEngine({ onProgress: engineProgress, preferThreaded: !IS_IOS });
// Lo que recibe GameSession: si una búsqueda falla o no responde, descarta el worker y arranca
// uno nuevo una vez; así nunca se queda en "Pensando…" sin aviso.
const engine = new GuardedEngine(stockfish, {
  onRecovered: () => {
    engineReady();
    loop.rearm(); // la sesión vuelve a pedir la jugada con la siguiente rejilla estable
  },
  onDead: engineDead,
});
let engineLoad = 0;
async function loadEngine(): Promise<void> {
  const id = ++engineLoad;
  try {
    await stockfish.init();
    if (id !== engineLoad) return;
    bootStep('motor listo (' + stockfish.build + ')');
    engineReady();
    loop.rearm();
  } catch (err) {
    if (id !== engineLoad) return;
    console.error(err);
    engineDead();
  }
}
engineRetry.onclick = () => {
  if (stockfish.ready) {
    engineReady();
    loop.rearm();
    return;
  }
  stockfish.invalidate(); // descarta la carga atascada y empieza otra
  void loadEngine();
};
bootStep('versión ' + BUILD_ID + (IS_IOS ? ' iOS' : '') + (navigator.serviceWorker?.controller ? ' (caché sin conexión activa)' : ' (sin caché)'));
bootStep('cargando visión');
const cvReady = loadCv().then(
  () => {
    bootStep('visión lista');
    return true;
  },
  (err) => {
    console.error(err);
    bootStep('visión falló');
    showError('No se pudo cargar la visión');
    return false;
  },
);
// El motor se carga DESPUÉS de la visión: compilar los dos a la vez dispara la memoria y
// Safari en iPhone cierra la página (pantalla en blanco).
void cvReady.then(() => {
  bootStep('cargando motor');
  return loadEngine();
});

// ---------- Estado ----------
let player: Color = 'w';
let mode: Mode = 'physical';
let session!: GameSession;
let paused = true;
let processingReady = false;

const status = new StatusBar(statusRoot, {
  onUndo: () => {
    closeModal();
    session.undo();
    onState(session.state);
    loop.rearm();
  },
  onReset: () => {
    closeModal();
    loop.unpin();
    session.reset();
    setHint(GLARE_HINT, false);
    loop.rearm();
  },
  onChangeColor: () => {
    // Conserva la partida (posición, historial y orientación); solo cambia el color asistido.
    closeModal();
    player = player === 'w' ? 'b' : 'w';
    void session.changePlayer(player);
    onState(session.state);
    loop.rearm();
  },
});
let board = new MiniBoard(boardRoot);

const stability = new StabilityDetector();
const loop: BoardLoop<Frame> = new BoardLoop<Frame>({
  detect: detectBoard,
  present: boardPresentAt,
  trackPin,
  sample: (f, c) => sampleSquares(f, c, mode),
  stable: (f, c) => stability.push(f, c),
  onStableGrid: forwardGrid(() => session, () => loop),
  smoother: new CornerSmoother(),
  resetStable: () => stability.reset(),
});

// ---------- Decisiones del usuario (corrección, promoción, confirmación) ----------
/** Hay un selector abierto: el bucle está congelado hasta que el usuario conteste o se cierre. */
let picking = false;
/** Se incrementa al abrir o cerrar un selector: las respuestas de uno ya cerrado se ignoran. */
let pickToken = 0;

function openModal(): number {
  picking = true;
  loop.freeze(true);
  return ++pickToken;
}

/** Cierra cualquier selector abierto: MiniBoard no tiene cancelación, así que se rehace. */
function closeModal(): void {
  if (!picking) return;
  pickToken++;
  picking = false;
  loop.freeze(false);
  correctionBar.hidden = true;
  decision.replaceChildren();
  board = new MiniBoard(boardRoot);
}

function button(label: string, onClick: () => void): HTMLButtonElement {
  const b = document.createElement('button');
  b.type = 'button';
  b.textContent = label;
  b.onclick = onClick;
  decision.append(b);
  return b;
}

function note(text: string): void {
  const p = document.createElement('p');
  p.textContent = text;
  decision.append(p);
}

/** Registra las jugadas elegidas por el usuario (en exclusiva con el bucle) y reanuda. */
function finish(token: number, action: () => Promise<unknown>): void {
  if (token !== pickToken) return;
  closeModal();
  void loop.exclusive(async () => { await action(); }).then(() => {
    onState(session.state);
    loop.rearm();
  });
}

/** Pide la pieza de cada promoción de `moves` (dama preseleccionada) y luego `then(elegidas)`. */
function withPromotions(token: number, moves: UciMove[], then: (moves: UciMove[]) => void): void {
  if (!moves.some((m) => m.promotion)) {
    then(moves);
    return;
  }
  const s = session;
  void choosePromotion(decision, moves, line => s.canApplyLine(line), () => {
    if (token === pickToken) manualLine(s.state.s === 'confirm-position');
  }).then((chosen) => {
    if (token === pickToken) then(chosen);
  });
}

function openPick(candidates: Extract<SessionState, { s: 'needs-correction' }>['candidates']): void {
  const token = openModal();
  const s = session;
  boardRoot.hidden = false;
  correctionBar.hidden = false;
  board.render(s.fen, undefined, player === 'b'); // fija la orientación que usará pickMove
  void board.pickMove(s.fen, candidates.slice(0, 3)).then((moves) => {
    if (token !== pickToken) return;
    correctionBar.hidden = true;
    // Una candidata con promoción viene con dama: se pregunta la pieza antes de registrarla.
    // Con "Otra jugada" MiniBoard ya preguntó la pieza: no se vuelve a preguntar.
    const fromCandidates = candidates.some((c) => c.length === moves.length
      && c.every((m, i) => m.from === moves[i].from && m.to === moves[i].to && m.promotion === moves[i].promotion));
    const record = (chosen: UciMove[]) => finish(token, () => s.applyCorrection(chosen));
    if (fromCandidates) withPromotions(token, moves, record);
    else record(moves);
  });
}

correctionBar.querySelector('button')!.onclick = () => {
  if (!picking) return;
  const s = session;
  // applyCorrection([]) no aplica ninguna jugada y vuelve al turno actual (rival o tú).
  finish(pickToken, () => s.applyCorrection([]));
};

function askPromotion(moves: UciMove[]): void {
  const token = openModal();
  const s = session;
  withPromotions(token, moves, (chosen) => finish(token, () => s.applyCorrection(chosen)));
}

function san(fen: string, moves: UciMove[]): string {
  const c = new Chess(fen);
  try {
    return moves.map((m) => c.move(m).san).join(' ');
  } catch {
    return '';
  }
}

/**
 * Selector manual de jugadas desde la posición conocida. `continuity`: tras perder la
 * continuidad (cualquier número de jugadas y el turno); si no, el tablero sin resolver (hasta 2).
 */
function manualLine(continuity: boolean): void {
  const token = openModal();
  const s = session;
  const line: UciMove[] = [];
  boardRoot.hidden = false;
  const menu = (message = '') => {
    if (token !== pickToken) return;
    const preview = new Chess(s.fen);
    for (const m of line) preview.move(m);
    decision.replaceChildren();
    board.render(preview.fen(), undefined, player === 'b');
    note(line.length ? `Jugadas: ${san(s.fen, line)}` : 'Toca "Añadir jugada" por cada jugada que se hizo.');
    if (message) note(message);
    if (continuity || line.length < 2) {
      button('Añadir jugada', () => {
        decision.replaceChildren();
        void board.pickMove(preview.fen(), [], true).then(([m]) => {
          if (token !== pickToken) return;
          if (m) line.push(m);
          menu();
        });
      });
    }
    if (line.length) button('Quitar la última', () => { line.pop(); menu(); });
    if (continuity) {
      const confirmTurn = (turn: 'w' | 'b') => {
        void loop.exclusive(async () => {
          const ok = await s.confirmPosition(line, turn);
          if (token !== pickToken) return;
          if (ok) {
            closeModal();
            onState(s.state);
            loop.rearm();
          } else menu('Eso no coincide con lo que ve la cámara: revisa las jugadas.');
        });
      };
      button('Juegan blancas', () => confirmTurn('w'));
      button('Juegan negras', () => confirmTurn('b'));
    } else {
      button(line.length ? 'Confirmar jugadas' : 'No se movió nada', () => finish(token, () => s.applyCorrection(line)));
    }
    button('Cancelar', () => {
      closeModal();
      onState(s.state);
      loop.rearm();
    });
  };
  menu();
}

function confirmSeen(moves: UciMove[]): void {
  const token = openModal();
  const s = session;
  withPromotions(token, moves, (chosen) => {
    void loop.exclusive(async () => {
      const ok = await s.confirmPosition(chosen);
      if (token !== pickToken) return;
      closeModal();
      onState(s.state);
      if (!ok) note('Eso no coincide con lo que ve la cámara: usa "Corregir".');
      loop.rearm();
    });
  });
}

function onState(st: SessionState): void {
  status.show(st);
  canvas.classList.toggle('is-editable', st.s === 'waiting-start');
  loop.setAutoUnpin(st.s !== 'waiting-start');
  if (picking) {
    // El selector abierto sigue mientras la sesión espere esa respuesta.
    if (st.s === 'needs-correction' || st.s === 'promotion' || st.s === 'confirm-position' || st.s === 'unresolved') return;
    closeModal();
  }
  decision.replaceChildren();
  boardRoot.hidden = st.s === 'waiting-start' || st.s === 'board-lost';
  board.render(session.fen, st.s === 'your-turn' ? st.best : undefined, player === 'b');
  if (st.s === 'needs-correction') openPick(st.candidates);
  else if (st.s === 'promotion') askPromotion(st.moves);
  else if (st.s === 'confirm-position') {
    if (st.moves.length) note(`La cámara ve: ${san(session.fen, st.moves)}`);
    button('Correcto', () => confirmSeen(st.moves));
    button('Corregir', () => manualLine(true));
  } else if (st.s === 'unresolved' && st.correctable) {
    button('Corregir', () => manualLine(false));
  }
}

function newSession(movetimeMs: number): void {
  const s = new GameSession(player, engine, movetimeMs);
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
  newSession(choice.movetimeMs);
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
    // En iPhone se usa un lienzo normal: Safari pierde memoria al pasar vídeo una y otra vez
    // por un OffscreenCanvas y acaba cerrando la página.
    grabCanvas = !IS_IOS && typeof OffscreenCanvas !== 'undefined' ? new OffscreenCanvas(FRAME_W, h) : document.createElement('canvas');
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
let processedCount = 0;
let cameraOpenedAt = 0;
/** Fotogramas en los que se anota el avance en el registro de arranque. */
const FRAME_LOG_AT = new Set([1, 2, 3, 5, 10, 20, 50, 100, 200]);
let lastProcessed = -Infinity;
/** Máximo de fotogramas analizados por segundo: 15 en iPhone, 30 en el resto. */
const PROCESS_INTERVAL_MS = IS_IOS ? 1000 / 15 : 1000 / 30;

function onFrame(gen: number): void {
  if (gen !== chain) return;
  const now = performance.now();
  watchdog.frame(now);
  // Limita cuántos fotogramas se analizan por segundo (la cámara puede dar 60): menos
  // memoria y calor, sobre todo en iPhone, donde Safari cierra la página si se pasa.
  const due = now - lastProcessed >= PROCESS_INTERVAL_MS;
  if (due && processingReady && !paused && dragIndex < 0) {
    lastProcessed = now;
    try {
      const frame = grabFrame();
      if (frame) {
        processedCount++;
        if (FRAME_LOG_AT.has(processedCount) || processedCount % 500 === 0) {
          bootStep('fotograma ' + processedCount + ' a los ' + Math.round((now - cameraOpenedAt) / 1000) + ' s');
        }
        const r = loop.step(frame);
        afterStep(session, r);
        status.showAngleHint(r.corners !== null && !angleOk(r.corners));
        if (r.event === 'obstructed') setHint(GLARE_HINT, true);
        else if (r.event === 'grid' || r.event === 'lost') setHint(GLARE_HINT, false);
      }
    } catch (err) {
      // Un fallo de visión (p. ej. de OpenCV) no es una pérdida de la cámara: se quita el
      // consejo y se vuelve a intentar con el siguiente fotograma.
      console.error(err);
      session.invalidateVision();
      loop.rearm();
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

/** La cámara se interrumpió (pestaña oculta, pista muda, reconexión, fotogramas parados). */
function interruptCamera(): void {
  if (!session) return;
  session.interrupt(); // al volver hay que confirmar la posición y el turno
  loop.rearm();
  draw();
}
document.addEventListener('visibilitychange', () => {
  if (document.hidden) interruptCamera();
});
const camera = new CameraKeeper(video, {
  onAttached: () => watchdog.watchFrames(performance.now()),
  onInterrupted: interruptCamera,
  onReconnecting: () => {
    interruptCamera();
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
    if (action === 'kick') { interruptCamera(); restartChain(); }
    else if (action === 'restart') void camera.restart();
  }
  requestAnimationFrame(watch);
}

// ---------- Arranque ----------
async function main(): Promise<void> {
  await chooseSetup();
  bootStep('abriendo cámara');
  requestAnimationFrame(watch);
  try {
    await camera.start();
    cameraOpenedAt = performance.now();
    bootStep('cámara abierta ' + (video.videoWidth || '?') + 'x' + (video.videoHeight || '?'));
    watchdog.frame(performance.now());
    restartChain();
  } catch (err) {
    console.error(err);
    showError('No se pudo abrir la cámara');
    watchdog.armRetry(performance.now());
  }
  processingReady = await cvReady;
}

void main();
