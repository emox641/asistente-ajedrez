/**
 * Reproduce una grabación (o una secuencia de fotogramas) por la tubería de visión y de
 * partida de la app y mide cuántas jugadas de un PGN se siguen bien.
 *
 *   npx tsx tools/replay.ts <video> <pgn> [--mode physical|screen] [--player w|b] [--fps 30]
 *
 * Cada fotograma pasa por el mismo BoardLoop que la app (detectBoard con re-captura,
 * suavizado de esquinas, comprobación de presencia y de ángulo, seguimiento cuando falla el
 * contorno, StabilityDetector, puerta de confianza con reintentos y transiciones estables) con
 * un reloj a la cadencia de la cámara (30 fps por defecto) y GameSession con un motor falso.
 * Las jugadas del usuario son las del PGN: la sesión sigue las dos bandas. Cuando la sesión
 * pide intervenir (corregir, elegir promoción, confirmar la posición) se responde con la
 * verdad del PGN y se cuenta aparte.
 */
/// <reference types="node" />
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Chess } from 'chess.js';
import type { Color, Engine, Mode, UciMove } from '../src/types';
import type { Frame } from '../src/vision/frame';
import { loadCv } from '../src/vision/cv';
import { detectBoard } from '../src/vision/detectBoard';
import { sampleSquares } from '../src/vision/sampleSquares';
import { StabilityDetector } from '../src/vision/stability';
import { GameSession } from '../src/game/GameSession';
import { BoardLoop, afterStep, boardPresentAt, forwardGrid, trackPin } from '../src/loop';
import { CornerSmoother } from '../src/overlay/CornerSmoother';

/** Cadencia por defecto: la de la cámara del celular. */
export const DEFAULT_FPS = 30;
const FFMPEG_FALLBACK_DIR =
  'C:/Users/mocte/AppData/Local/Microsoft/WinGet/Packages/Gyan.FFmpeg_Microsoft.Winget.Source_8wekyb3d8bbwe/ffmpeg-9.0.1-full_build/bin';

// ---------------------------------------------------------------------------------------
// PGN

export interface PgnMoves {
  moves: UciMove[];
  san: string[];
  /** Posiciones: fens[0] = inicial, fens[i] = tras la jugada i. */
  fens: string[];
}

export function parsePgnMoves(pgn: string): PgnMoves {
  const chess = new Chess();
  chess.loadPgn(pgn);
  const moves: UciMove[] = [];
  const san: string[] = [];
  const replay = new Chess();
  const fens = [replay.fen()];
  for (const m of chess.history({ verbose: true })) {
    moves.push({ from: m.from, to: m.to, ...(m.promotion ? { promotion: m.promotion as UciMove['promotion'] } : {}) });
    san.push(m.san);
    replay.move(m.san);
    fens.push(replay.fen());
  }
  return { moves, san, fens };
}

/** Motor falso: cualquier jugada legal, al instante. */
export class FakeEngine implements Engine {
  async init(): Promise<void> {}
  async bestMove(fen: string): Promise<UciMove> {
    const m = new Chess(fen).moves({ verbose: true })[0];
    if (!m) throw new Error('sin jugadas legales');
    return { from: m.from, to: m.to, ...(m.promotion ? { promotion: m.promotion as UciMove['promotion'] } : {}) };
  }
  stop(): void {}
}

// ---------------------------------------------------------------------------------------
// Reproducción

export interface ReplayOptions {
  mode: Mode;
  /** Color que juega el usuario (la sesión sigue las dos bandas igualmente). */
  player: Color;
  /** Limita el PGN a sus primeras N jugadas. */
  maxPlies?: number;
  /** Cadencia de los fotogramas (reloj del bucle); 30 por defecto. */
  fps?: number;
}

export interface StageStats {
  n: number;
  meanMs: number;
  p95Ms: number;
}

export interface ReplayResult {
  total: number;
  /** Jugadas aceptadas bien sin intervención. */
  correct: number;
  /** Jugadas resueltas tras una intervención (corrección o confirmación). */
  corrected: number;
  /** Veces que la sesión pidió corregir (elegir entre candidatas). */
  correctionsRequested: number;
  /** Veces que la sesión pidió confirmar la posición tras perder la continuidad. */
  confirmationsRequested: number;
  /** Veces que la sesión pidió elegir la pieza de una promoción (siempre se pregunta). */
  promotionPrompts: number;
  /** Veces que el tablero quedó sin resolver tanto tiempo que se ofreció corregir a mano. */
  unresolvedPrompts: number;
  /** Jugadas aceptadas que no eran las del PGN (lo crítico: debe ser 0). */
  acceptedWrong: number;
  /** Jugadas del PGN que al final no se detectaron. */
  neverDetected: number;
  frames: number;
  stableEvents: number;
  gateSkipped: number;
  fps: number;
  timing: { detect: StageStats; stability: StageStats; sample: StageStats; infer: StageStats };
  /** Cronología de incidencias (aceptadas erróneas, intervenciones, puerta). */
  events: string[];
}

function stats(samples: number[]): StageStats {
  if (samples.length === 0) return { n: 0, meanMs: 0, p95Ms: 0 };
  const sorted = [...samples].sort((a, b) => a - b);
  const mean = samples.reduce((a, b) => a + b, 0) / samples.length;
  const p95 = sorted[Math.min(sorted.length - 1, Math.ceil(0.95 * sorted.length) - 1)];
  return { n: samples.length, meanMs: mean, p95Ms: p95 };
}

const sameSquares = (a: UciMove, b: UciMove) => a.from === b.from && a.to === b.to;
/** FEN sin los contadores de jugadas (la confirmación de turno puede usar una jugada nula). */
const position = (fen: string) => fen.split(' ').slice(0, 4).join(' ');

export async function replayFrames(frames: AsyncIterable<Frame>, pgn: string, opts: ReplayOptions): Promise<ReplayResult> {
  await loadCv();
  const fps = opts.fps ?? DEFAULT_FPS;
  const parsed = parsePgnMoves(pgn);
  const total = Math.min(parsed.moves.length, opts.maxPlies ?? Infinity);
  const pgnMoves = parsed.moves.slice(0, total);
  const fens = parsed.fens.slice(0, total + 1).map(position);

  let clock = 0;
  const now = () => clock;
  const session = new GameSession(opts.player, new FakeEngine(), 0, now);
  const stability = new StabilityDetector();
  const events: string[] = [];
  const t = { detect: [] as number[], stability: [] as number[], sample: [] as number[], infer: [] as number[] };
  const timed = <T>(bucket: number[], fn: () => T): T => {
    const s = performance.now();
    try {
      return fn();
    } finally {
      bucket.push(performance.now() - s);
    }
  };

  // El mismo bucle que la app (src/main.ts), con el reloj de los fotogramas.
  const forward = forwardGrid(() => session, () => loop);
  const loop: BoardLoop<Frame> = new BoardLoop<Frame>({
    detect: (f, prev) => timed(t.detect, () => detectBoard(f, prev)),
    present: boardPresentAt,
    trackPin,
    sample: (f, c) => timed(t.sample, () => sampleSquares(f, c, opts.mode)),
    stable: (f, c) => timed(t.stability, () => stability.push(f, c)),
    onStableGrid: async (g) => {
      const s = performance.now();
      await forward(g);
      if (g) t.infer.push(performance.now() - s);
    },
    smoother: new CornerSmoother(),
    resetStable: () => stability.reset(),
    now,
  });
  const drain = () => loop.exclusive(async () => {});

  let frameNo = 0;
  let wasStable = false;
  let stableEvents = 0;
  let gateSkipped = 0;
  let correctionsRequested = 0;
  let confirmationsRequested = 0;
  let promotionPrompts = 0;
  let unresolvedPrompts = 0;
  let acceptedWrong = 0;
  /** Jugadas del PGN seguidas por la sesión (índice en `fens`). */
  let progress = 0;
  const source: Array<'auto' | 'corrected'> = [];
  let lastPrompt: string | null = null;

  /** Compara la posición de la sesión con el PGN y actualiza el progreso. */
  async function evaluate(how: 'auto' | 'corrected'): Promise<void> {
    let k = fens.indexOf(position(session.fen));
    if (k < 0) {
      acceptedWrong++;
      events.push(`fotograma ${frameNo}: ACEPTADA ERRÓNEA, la sesión quedó en ${session.fen} (progreso ${progress})`);
      // Se deshace hasta volver a una posición del PGN, para seguir midiendo.
      for (let i = 0; i < 8 && k < 0; i++) {
        const before = session.fen;
        session.undo();
        await drain();
        if (session.fen === before) break;
        k = fens.indexOf(position(session.fen));
      }
      if (k < 0) return;
    }
    if (k > progress) for (let p = progress; p < k; p++) source[p] = how;
    else source.length = k;
    progress = k;
  }

  /** Responde como lo haría el usuario a lo que pida la sesión, con la verdad del PGN. */
  async function answerPrompts(): Promise<void> {
    for (let guard = 0; guard < 4; guard++) {
      const st = session.state;
      const key = st.s + JSON.stringify(st);
      const fresh = key !== lastPrompt;
      lastPrompt = key;
      const before = session.fen;
      if (st.s === 'needs-correction') {
        if (fresh) {
          correctionsRequested++;
          events.push(`fotograma ${frameNo}: pedida para corregir (progreso ${progress}/${total})`);
        }
        const seq =
          st.candidates.find((c) => c.length > 0 && progress + c.length <= total && c.every((m, i) => sameSquares(m, pgnMoves[progress + i])))
            ?.map((_, i) => pgnMoves[progress + i]) ?? (progress < total ? [pgnMoves[progress]] : []);
        if (seq.length === 0) return;
        await loop.exclusive(() => session.applyCorrection(seq));
        if (session.fen === before) return;
        await evaluate('corrected');
      } else if (st.s === 'promotion') {
        promotionPrompts++;
        events.push(`fotograma ${frameNo}: pedida la pieza de promoción`);
        // El usuario elige la pieza real; las casillas son las que vio la cámara.
        const truth = st.moves.every((m, i) => progress + i < total && sameSquares(m, pgnMoves[progress + i]));
        const moves = st.moves.map((m, i) => (truth ? pgnMoves[progress + i] : m));
        await loop.exclusive(() => session.applyCorrection(moves));
        if (session.fen === before) return;
        await evaluate('auto');
      } else if (st.s === 'confirm-position') {
        confirmationsRequested++;
        events.push(`fotograma ${frameNo}: pedida confirmar la posición (progreso ${progress}/${total})`);
        // La verdad: las jugadas del PGN hasta la posición que coincide con la cámara.
        let ok = false;
        for (let k = progress; k <= Math.min(total, progress + 8) && !ok; k++) {
          ok = await session.confirmPosition(pgnMoves.slice(progress, k));
        }
        if (!ok) return;
        await evaluate('corrected');
      } else {
        if (st.s === 'unresolved' && st.correctable && fresh) {
          unresolvedPrompts++;
          events.push(`fotograma ${frameNo}: tablero sin resolver, se ofrece corregir (progreso ${progress}/${total})`);
        }
        return;
      }
    }
  }

  for await (const frame of frames) {
    clock = (frameNo * 1000) / fps;
    frameNo++;
    const r = loop.step(frame);
    afterStep(session, r);
    if (r.event === 'obstructed' && r.stable) {
      gateSkipped++;
      events.push(`fotograma ${frameNo}: rejilla descartada por la puerta de confianza`);
    }
    if (r.stable && !wasStable) stableEvents++;
    wasStable = r.stable;
    await drain();
    await evaluate('auto');
    await answerPrompts();
  }
  await drain();

  const correct = source.filter((x) => x === 'auto').length;
  const corrected = source.filter((x) => x === 'corrected').length;
  return {
    total,
    correct,
    corrected,
    correctionsRequested,
    confirmationsRequested,
    promotionPrompts,
    unresolvedPrompts,
    acceptedWrong,
    neverDetected: total - progress,
    frames: frameNo,
    stableEvents,
    gateSkipped,
    fps,
    timing: { detect: stats(t.detect), stability: stats(t.stability), sample: stats(t.sample), infer: stats(t.infer) },
    events,
  };
}

// ---------------------------------------------------------------------------------------
// ffmpeg

/** Busca la herramienta en el PATH y, si no, en la carpeta de instalación conocida. */
export function findTool(name: 'ffmpeg' | 'ffprobe'): string {
  if (spawnSync(name, ['-version']).status === 0) return name;
  const fallback = join(FFMPEG_FALLBACK_DIR, `${name}.exe`);
  if (existsSync(fallback)) return fallback;
  throw new Error(`No se encuentra ${name}: instálalo o añádelo al PATH`);
}

export interface VideoSize {
  width: number;
  height: number;
}

/** Tamaño que tendrán los fotogramas tras girar según los metadatos y escalar a `width` px de ancho. */
export function probeOutputSize(video: string, width = 640): VideoSize {
  const ffprobe = findTool('ffprobe');
  const out = spawnSync(ffprobe, [
    '-v', 'error', '-select_streams', 'v:0',
    '-show_entries', 'stream=width,height:stream_tags=rotate:stream_side_data=rotation',
    '-of', 'json', video,
  ]);
  if (out.status !== 0) throw new Error(`ffprobe falló con ${video}: ${out.stderr}`);
  const info = JSON.parse(out.stdout.toString()).streams?.[0];
  if (!info) throw new Error(`${video}: sin pista de vídeo`);
  let rotation = Number(info.tags?.rotate ?? 0);
  for (const sd of info.side_data_list ?? []) if (typeof sd.rotation === 'number') rotation = sd.rotation;
  const quarter = Math.abs(Math.round(rotation / 90)) % 2 === 1;
  const w = quarter ? info.height : info.width;
  const h = quarter ? info.width : info.height;
  // scale=W:-2 redondea la altura al par más cercano.
  return { width, height: 2 * Math.round((width * h) / w / 2) };
}

function ffmpegArgs(video: string, fps: number, width: number, extra: string[] = []): string[] {
  return ['-v', 'error', '-i', video, '-vf', `fps=${fps},scale=${width}:-2`, ...extra, '-f', 'rawvideo', '-pix_fmt', 'rgba', 'pipe:1'];
}

/** Mide el tamaño real de salida de ffmpeg con un solo fotograma (comprueba que coincide con ffprobe). */
function measureOutputSize(ffmpeg: string, video: string, fps: number, width: number): VideoSize {
  const out = spawnSync(ffmpeg, ffmpegArgs(video, fps, width, ['-frames:v', '1']), { maxBuffer: 1 << 28 });
  if (out.error) throw new Error(`No se pudo ejecutar ffmpeg: ${out.error.message}`);
  if (out.status !== 0 || out.stdout.length === 0) throw new Error(`ffmpeg no pudo leer ${video}: ${out.stderr}`);
  return { width, height: out.stdout.length / (width * 4) };
}

/** Lo que se usa de un proceso hijo (ffmpeg); en las pruebas, uno falso. */
export interface FrameProcess {
  stdout: AsyncIterable<Buffer>;
  stderr: { on(event: 'data', cb: (d: Buffer | string) => void): unknown };
  on(event: 'close', cb: (code: number | null, signal: string | null) => void): unknown;
  on(event: 'error', cb: (err: Error) => void): unknown;
  kill(): unknown;
}

/**
 * Fotogramas RGBA crudos de la salida de un proceso. Falla (en vez de terminar sin más) si el
 * proceso no arranca, termina con un código distinto de 0 o por una señal, aunque no escriba
 * nada en stderr, o deja un fotograma incompleto al final: una grabación truncada no debe
 * parecer jugadas no detectadas.
 */
export async function* readRawFrames(child: FrameProcess, width: number, height: number): AsyncGenerator<Frame> {
  const frameBytes = width * height * 4;
  let stderr = '';
  child.stderr.on('data', (d) => (stderr += d));
  let spawnError: Error | null = null;
  const exited = new Promise<{ code: number | null; signal: string | null }>((resolveExit) => {
    child.on('error', (err) => {
      spawnError = err;
      resolveExit({ code: null, signal: null });
    });
    child.on('close', (code, signal) => resolveExit({ code, signal }));
  });

  let chunks: Buffer[] = [];
  let have = 0;
  let finished = false;
  let readError: unknown = null;
  try {
    try {
      for await (const chunk of child.stdout) {
        chunks.push(chunk);
        have += chunk.length;
        if (have < frameBytes) continue;
        let buf = Buffer.concat(chunks, have);
        let off = 0;
        while (have - off >= frameBytes) {
          yield { data: new Uint8ClampedArray(buf.subarray(off, off + frameBytes)), width, height };
          off += frameBytes;
        }
        buf = buf.subarray(off);
        chunks = buf.length ? [buf] : [];
        have = buf.length;
      }
    } catch (err) {
      readError = err;
    }
    finished = true;
  } finally {
    if (!finished) child.kill(); // el consumidor dejó de leer antes del final
  }
  const { code, signal } = await exited;
  if (spawnError) throw new Error(`No se pudo ejecutar ffmpeg: ${(spawnError as Error).message}`);
  if (signal || code !== 0) {
    throw new Error(`ffmpeg terminó con ${signal ? `la señal ${signal}` : `el código ${code}`}: ${stderr.trim() || '(sin mensaje)'}`);
  }
  if (readError) throw new Error(`Error leyendo la salida de ffmpeg: ${readError instanceof Error ? readError.message : readError}`);
  if (have > 0) throw new Error(`Fotograma incompleto al final (${have} de ${frameBytes} bytes): la grabación está truncada`);
}

/** Fotogramas RGBA de un vídeo a `fps` y `width` px de ancho (ffmpeg autogira según los metadatos). */
export async function* extractFrames(video: string, fps = DEFAULT_FPS, width = 640): AsyncGenerator<Frame> {
  if (!existsSync(video)) throw new Error(`No existe el vídeo ${video}`);
  const ffmpeg = findTool('ffmpeg');
  const probed = probeOutputSize(video, width);
  const measured = measureOutputSize(ffmpeg, video, fps, width);
  if (!Number.isInteger(measured.height)) throw new Error(`Tamaño de salida no entero: ${measured.height}`);
  if (measured.height !== probed.height) {
    console.warn(`Aviso: ffprobe daba ${probed.width}x${probed.height} pero ffmpeg entrega ${measured.width}x${measured.height}; se usa el segundo.`);
  }
  const child = spawn(ffmpeg, ffmpegArgs(video, fps, width), { stdio: ['ignore', 'pipe', 'pipe'] });
  yield* readRawFrames(child as unknown as FrameProcess, width, measured.height);
}

// ---------------------------------------------------------------------------------------
// Línea de órdenes

function parseArgs(argv: string[]) {
  const pos: string[] = [];
  const flags: Record<string, string> = {};
  for (let i = 0; i < argv.length; i++) {
    if (argv[i].startsWith('--')) flags[argv[i].slice(2)] = argv[++i];
    else pos.push(argv[i]);
  }
  const mode = (flags.mode ?? 'physical') as Mode;
  const player = (flags.player ?? 'w') as Color;
  const fps = Number(flags.fps ?? DEFAULT_FPS);
  if (pos.length !== 2 || !['physical', 'screen'].includes(mode) || !['w', 'b'].includes(player) || !(fps > 0)) {
    throw new Error('Uso: npx tsx tools/replay.ts <video> <pgn> [--mode physical|screen] [--player w|b] [--fps 30]');
  }
  return { video: pos[0], pgnPath: pos[1], mode, player, fps };
}

function fmt(s: StageStats): string {
  return `media ${s.meanMs.toFixed(1)} ms, p95 ${s.p95Ms.toFixed(1)} ms (n=${s.n})`;
}

export function formatReport(r: ReplayResult): string {
  const pct = r.total ? ((100 * r.correct) / r.total).toFixed(1) : '0';
  return [
    `Jugadas totales:                 ${r.total}`,
    `Correctas sin intervención:      ${r.correct} (${pct} %)`,
    `Pedidas para corregir:           ${r.correctionsRequested} (jugadas resueltas con intervención: ${r.corrected})`,
    `Confirmaciones de posición:      ${r.confirmationsRequested}`,
    `Elecciones de promoción:         ${r.promotionPrompts}`,
    `Sin resolver (ofrecido corregir): ${r.unresolvedPrompts}`,
    `ACEPTADAS ERRÓNEAS:              ${r.acceptedWrong}`,
    `Nunca detectadas:                ${r.neverDetected}`,
    `Fotogramas: ${r.frames} a ${r.fps} fps; paradas estables: ${r.stableEvents}; descartadas por la puerta: ${r.gateSkipped}`,
    `Tiempo detect:    ${fmt(r.timing.detect)}`,
    `Tiempo stability: ${fmt(r.timing.stability)}`,
    `Tiempo sample:    ${fmt(r.timing.sample)}`,
    `Tiempo infer:     ${fmt(r.timing.infer)}`,
    ...(r.events.length ? ['Incidencias:', ...r.events.map((e) => `  - ${e}`)] : []),
  ].join('\n');
}

async function main(): Promise<void> {
  const a = parseArgs(process.argv.slice(2));
  const pgn = readFileSync(a.pgnPath, 'utf8');
  console.log(`Reproduciendo ${a.video} (${a.mode}, juegas con ${a.player === 'w' ? 'blancas' : 'negras'}, ${a.fps} fps)...`);
  const result = await replayFrames(extractFrames(a.video, a.fps), pgn, { mode: a.mode, player: a.player, fps: a.fps });
  console.log(formatReport(result));
  const out = `${a.video}.replay.json`;
  writeFileSync(out, JSON.stringify({ video: a.video, pgn: a.pgnPath, mode: a.mode, player: a.player, ...result }, null, 2));
  console.log(`Resumen escrito en ${out}`);
  if (result.acceptedWrong > 0) process.exitCode = 1;
}

if (process.argv[1] && resolve(process.argv[1]).toLowerCase() === resolve(dirname(fileURLToPath(import.meta.url)), 'replay.ts').toLowerCase()) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
