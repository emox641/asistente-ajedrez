/**
 * Reproduce una grabación (o una secuencia de fotogramas) por la tubería de visión y
 * de partida reales y mide cuántas jugadas de un PGN se siguen bien.
 *
 *   npx tsx tools/replay.ts <video> <pgn> [--mode physical|screen] [--player w|b] [--fps 10]
 *
 * Tubería por fotograma (igual que la app): detectBoard (con re-captura con `null` si se
 * pierde el seguimiento) → suavizado EMA de las esquinas → StabilityDetector → al pasar a
 * estable, sampleSquares → puerta de confianza (≥ 48 casillas con confianza ≥ 0.5) →
 * GameSession.onStableGrid con un motor falso. Las jugadas del usuario son las del PGN: la
 * sesión sigue las dos bandas. Cuando la sesión pide corregir, se resuelve sola con las
 * jugadas verdaderas del PGN y se cuenta como "pedida para corregir".
 */
/// <reference types="node" />
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Chess } from 'chess.js';
import type { Color, Corners, Engine, Mode, UciMove } from '../src/types';
import type { Frame } from '../src/vision/frame';
import { loadCv } from '../src/vision/cv';
import { detectBoard } from '../src/vision/detectBoard';
import { sampleSquares } from '../src/vision/sampleSquares';
import { StabilityDetector } from '../src/vision/stability';
import { GameSession } from '../src/game/GameSession';

/** Peso del fotograma nuevo en el suavizado de esquinas. */
export const EMA_ALPHA = 0.4;
/** Casillas con confianza ≥ 0.5 necesarias para fiarse de una rejilla. */
export const GATE_MIN_CELLS = 48;
export const GATE_MIN_CONFIDENCE = 0.5;
/** Fotogramas sin tablero (con seguimiento previo) antes de buscarlo desde cero. */
const REACQUIRE_AFTER = 3;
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
  /** Ritmo de la tubería, solo informativo (se vuelca en el resultado). */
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
  /** Jugadas resueltas tras una petición de corrección. */
  corrected: number;
  /** Veces que la sesión pidió corregir. */
  correctionsRequested: number;
  /** Jugadas aceptadas que no eran las del PGN (lo crítico: debe ser 0). */
  acceptedWrong: number;
  /** Jugadas del PGN que al final no se detectaron. */
  neverDetected: number;
  frames: number;
  stableEvents: number;
  gateSkipped: number;
  fps: number;
  timing: { detect: StageStats; stability: StageStats; sample: StageStats; infer: StageStats };
  /** Cronología de incidencias (aceptadas erróneas, correcciones, puerta). */
  events: string[];
}

function stats(samples: number[]): StageStats {
  if (samples.length === 0) return { n: 0, meanMs: 0, p95Ms: 0 };
  const sorted = [...samples].sort((a, b) => a - b);
  const mean = samples.reduce((a, b) => a + b, 0) / samples.length;
  const p95 = sorted[Math.min(sorted.length - 1, Math.ceil(0.95 * sorted.length) - 1)];
  return { n: samples.length, meanMs: mean, p95Ms: p95 };
}

function ema(prev: Corners, next: Corners): Corners {
  const mix = (a: number, b: number) => EMA_ALPHA * b + (1 - EMA_ALPHA) * a;
  return next.map((p, i) => ({ x: mix(prev[i].x, p.x), y: mix(prev[i].y, p.y) })) as Corners;
}

const sameMove = (a: UciMove, b: UciMove) => a.from === b.from && a.to === b.to && (a.promotion ?? '') === (b.promotion ?? '');
const tick = () => new Promise<void>((r) => setTimeout(r, 0));

export async function replayFrames(frames: AsyncIterable<Frame>, pgn: string, opts: ReplayOptions): Promise<ReplayResult> {
  await loadCv();
  const parsed = parsePgnMoves(pgn);
  const total = Math.min(parsed.moves.length, opts.maxPlies ?? Infinity);
  const pgnMoves = parsed.moves.slice(0, total);
  const fens = parsed.fens.slice(0, total + 1);

  const session = new GameSession(opts.player, new FakeEngine(), 0);
  const detector = new StabilityDetector();
  const events: string[] = [];
  const t = { detect: [] as number[], stability: [] as number[], sample: [] as number[], infer: [] as number[] };

  let smoothed: Corners | null = null;
  let misses = 0;
  let wasStable = false;
  let frameNo = 0;
  let stableEvents = 0;
  let gateSkipped = 0;
  let correctionsRequested = 0;
  let acceptedWrong = 0;
  /** Jugadas del PGN seguidas por la sesión (índice en `fens`). */
  let progress = 0;
  const source: Array<'auto' | 'corrected'> = [];
  let inCorrection = false;

  /** Compara la posición de la sesión con el PGN y actualiza el progreso. */
  async function evaluate(how: 'auto' | 'corrected'): Promise<void> {
    let k = fens.indexOf(session.fen);
    if (k < 0) {
      acceptedWrong++;
      events.push(`fotograma ${frameNo}: ACEPTADA ERRÓNEA, la sesión quedó en ${session.fen} (progreso ${progress})`);
      // Se deshace hasta volver a una posición del PGN, para seguir midiendo.
      for (let i = 0; i < 8 && k < 0; i++) {
        const before = session.fen;
        session.undo();
        await tick();
        if (session.fen === before) break;
        k = fens.indexOf(session.fen);
      }
      if (k < 0) return;
    }
    if (k > progress) for (let p = progress; p < k; p++) source[p] = how;
    else source.length = k;
    progress = k;
  }

  async function handleStableGrid(frame: Frame, corners: Corners): Promise<void> {
    let s = performance.now();
    const grid = sampleSquares(frame, corners, opts.mode);
    t.sample.push(performance.now() - s);
    if (grid.filter((c) => c.confidence >= GATE_MIN_CONFIDENCE).length < GATE_MIN_CELLS) {
      gateSkipped++;
      events.push(`fotograma ${frameNo}: rejilla descartada por la puerta de confianza`);
      return;
    }
    s = performance.now();
    await session.onStableGrid(grid);
    t.infer.push(performance.now() - s);
    await evaluate('auto');

    // Si la sesión pide corregir, se resuelve con las jugadas verdaderas del PGN.
    for (let guard = 0; guard < 3; guard++) {
      const st = session.state;
      if (st.s !== 'needs-correction') {
        inCorrection = false;
        break;
      }
      if (!inCorrection) {
        correctionsRequested++;
        events.push(`fotograma ${frameNo}: pedida para corregir (progreso ${progress}/${total})`);
      }
      inCorrection = true;
      const seq =
        st.candidates.find((c) => c.length > 0 && progress + c.length <= total && c.every((m, i) => sameMove(m, pgnMoves[progress + i]))) ??
        (progress < total ? [pgnMoves[progress]] : []);
      if (seq.length === 0) break;
      const before = session.fen;
      await session.applyCorrection(seq);
      if (session.fen === before) break;
      await evaluate('corrected');
    }
  }

  for await (const frame of frames) {
    frameNo++;
    let s = performance.now();
    let corners = detectBoard(frame, smoothed);
    if (corners && smoothed) corners = ema(smoothed, corners);
    if (!corners && smoothed) {
      misses++;
      if (misses >= REACQUIRE_AFTER) corners = detectBoard(frame, null); // re-captura
    }
    if (corners) {
      misses = 0;
      smoothed = corners;
    }
    t.detect.push(performance.now() - s);

    s = performance.now();
    const stable = detector.push(frame, corners);
    t.stability.push(performance.now() - s);

    if (stable && !wasStable && corners) {
      stableEvents++;
      await handleStableGrid(frame, corners);
    }
    wasStable = stable;
  }

  const correct = source.filter((x) => x === 'auto').length;
  const corrected = source.filter((x) => x === 'corrected').length;
  return {
    total,
    correct,
    corrected,
    correctionsRequested,
    acceptedWrong,
    neverDetected: total - progress,
    frames: frameNo,
    stableEvents,
    gateSkipped,
    fps: opts.fps ?? 0,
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
  if (out.status !== 0 || out.stdout.length === 0) throw new Error(`ffmpeg no pudo leer ${video}: ${out.stderr}`);
  return { width, height: out.stdout.length / (width * 4) };
}

/** Fotogramas RGBA de un vídeo a `fps` y `width` px de ancho (ffmpeg autogira según los metadatos). */
export async function* extractFrames(video: string, fps = 10, width = 640): AsyncGenerator<Frame> {
  if (!existsSync(video)) throw new Error(`No existe el vídeo ${video}`);
  const ffmpeg = findTool('ffmpeg');
  const probed = probeOutputSize(video, width);
  const measured = measureOutputSize(ffmpeg, video, fps, width);
  if (!Number.isInteger(measured.height)) throw new Error(`Tamaño de salida no entero: ${measured.height}`);
  if (measured.height !== probed.height) {
    console.warn(`Aviso: ffprobe daba ${probed.width}x${probed.height} pero ffmpeg entrega ${measured.width}x${measured.height}; se usa el segundo.`);
  }
  const { height } = measured;
  const frameBytes = width * height * 4;

  const child = spawn(ffmpeg, ffmpegArgs(video, fps, width), { stdio: ['ignore', 'pipe', 'pipe'] });
  let stderr = '';
  child.stderr.on('data', (d) => (stderr += d));
  const exited = new Promise<number | null>((r) => child.on('close', r));

  let chunks: Buffer[] = [];
  let have = 0;
  try {
    for await (const chunk of child.stdout as AsyncIterable<Buffer>) {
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
  } finally {
    child.kill();
  }
  const code = await exited;
  if (code && code !== 0 && stderr.trim()) throw new Error(`ffmpeg terminó con error: ${stderr.trim()}`);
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
  const fps = Number(flags.fps ?? 10);
  if (pos.length !== 2 || !['physical', 'screen'].includes(mode) || !['w', 'b'].includes(player) || !(fps > 0)) {
    throw new Error('Uso: npx tsx tools/replay.ts <video> <pgn> [--mode physical|screen] [--player w|b] [--fps 10]');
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
    `Pedidas para corregir:           ${r.correctionsRequested} (jugadas resueltas así: ${r.corrected})`,
    `ACEPTADAS ERRÓNEAS:              ${r.acceptedWrong}`,
    `Nunca detectadas:                ${r.neverDetected}`,
    `Fotogramas: ${r.frames}; paradas estables: ${r.stableEvents}; descartadas por la puerta: ${r.gateSkipped}`,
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
