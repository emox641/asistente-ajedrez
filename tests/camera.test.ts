// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CAMERA_CONSTRAINTS, CameraKeeper, FrameWatchdog, STALL_MS, startCamera } from '../src/camera';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

class FakeTrack extends EventTarget {
  readyState: 'live' | 'ended' = 'live';
  stop = vi.fn(() => {
    this.readyState = 'ended';
  });
}

function fakeStream() {
  const track = new FakeTrack();
  return { track, stream: { getTracks: () => [track] } as unknown as MediaStream };
}

function fakeDoc(state: 'visible' | 'hidden' = 'visible') {
  const doc = new EventTarget() as EventTarget & { visibilityState: string };
  doc.visibilityState = state;
  return doc;
}

const flush = () => new Promise((r) => setTimeout(r, 0));

it('tras fallar al abrir, recupera el procesamiento aunque la primera reconexión no dé fotogramas', async () => {
  vi.doMock('../src/vision/cv', () => ({ loadCv: async () => {} }));
  vi.doMock('../src/engine/StockfishEngine', () => ({
    StockfishEngine: class { async init() {} stop() {} },
  }));
  const { BoardLoop } = await import('../src/loop');
  const step = vi.spyOn(BoardLoop.prototype, 'step').mockReturnValue({
    corners: null, stable: true, event: 'obstructed',
  });
  const rearm = vi.spyOn(BoardLoop.prototype, 'rearm');
  const getUserMedia = vi.fn(async () => fakeStream().stream)
    .mockRejectedValueOnce(new Error('interrumpido'))
    .mockRejectedValueOnce(new Error('interrumpido'));
  vi.stubGlobal('navigator', { mediaDevices: { getUserMedia } });
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue();
  const raf = vi.fn();
  vi.stubGlobal('requestAnimationFrame', raf);
  const clock = vi.spyOn(performance, 'now').mockReturnValue(0);
  const ctx = { setTransform: vi.fn(), clearRect: vi.fn(), drawImage: vi.fn(), getImageData: () => ({}) };
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(ctx as unknown as CanvasRenderingContext2D);
  document.body.innerHTML = '<div id="app"></div>';
  await import('../src/main');
  const video = document.querySelector('video')!;
  const schedule = vi.fn();
  video.requestVideoFrameCallback = schedule;
  Object.defineProperties(video, { videoWidth: { value: 640 }, videoHeight: { value: 480 } });
  const click = (name: string) => [...document.querySelectorAll('button')].find(b => b.textContent === name)!.click();
  click('Blancas');
  click('Pantalla');
  await flush();
  for (const now of [1000, 3000, 7000]) {
    clock.mockReturnValue(now);
    expect(raf).toHaveBeenCalled();
    raf.mock.lastCall![0]();
    await flush();
  }
  expect(getUserMedia).toHaveBeenCalledTimes(4);
  schedule.mock.lastCall![0]();
  expect(step).toHaveBeenCalledTimes(1);
  expect(document.querySelector('.app-hint')!.textContent).toContain('reflejo');
  rearm.mockClear();
  click('Deshacer');
  expect(rearm).toHaveBeenCalledTimes(1);
  click('Reiniciar');
  expect(document.querySelector('.app-hint')!.textContent).toBe('');
});

describe('startCamera', () => {
  it('pide la cámara trasera y prepara el vídeo para iOS', async () => {
    const stream = {} as MediaStream;
    const getUserMedia = vi.fn().mockResolvedValue(stream);
    vi.stubGlobal('navigator', { mediaDevices: { getUserMedia } });
    const video = document.createElement('video');
    const play = vi.spyOn(video, 'play').mockResolvedValue();
    await startCamera(video);
    expect(getUserMedia).toHaveBeenCalledWith({
      video: { facingMode: 'environment', width: { ideal: 1920 }, height: { ideal: 1080 } },
      audio: false,
    });
    expect(CAMERA_CONSTRAINTS.audio).toBe(false);
    expect(video.playsInline).toBe(true);
    expect(video.muted).toBe(true);
    expect(video.srcObject).toBe(stream);
    expect(play).toHaveBeenCalled();
  });

  it('falla si no hay API de cámara (p. ej. sin HTTPS)', async () => {
    vi.stubGlobal('navigator', {});
    await expect(startCamera(document.createElement('video'))).rejects.toThrow();
  });
});

describe('CameraKeeper', () => {
  function setup(state: 'visible' | 'hidden' = 'visible') {
    const streams: ReturnType<typeof fakeStream>[] = [];
    const getUserMedia = vi.fn(async () => {
      const s = fakeStream();
      streams.push(s);
      return s.stream;
    });
    vi.stubGlobal('navigator', { mediaDevices: { getUserMedia } });
    const video = document.createElement('video');
    vi.spyOn(video, 'play').mockResolvedValue();
    const events: string[] = [];
    const doc = fakeDoc(state);
    const keeper = new CameraKeeper(video, {
      onReconnecting: () => events.push('reconnecting'),
      onReconnected: () => events.push('reconnected'),
      onError: () => events.push('error'),
      doc: doc as unknown as Document,
    });
    return { keeper, streams, getUserMedia, events, doc, video };
  }

  it('waits for permission indefinitely, then bounds pending playback to three seconds', async () => {
    vi.useFakeTimers();
    const t = setup();
    const first = fakeStream();
    let grant!: (stream: MediaStream) => void;
    t.getUserMedia.mockImplementationOnce(() => new Promise(resolve => { grant = resolve; }));
    vi.mocked(t.video.play).mockImplementationOnce(() => new Promise(() => {}));
    const failed = vi.fn();
    const start = t.keeper.start().catch(failed);
    await vi.advanceTimersByTimeAsync(60000);
    expect(failed).not.toHaveBeenCalled();
    grant(first.stream);
    await vi.advanceTimersByTimeAsync(0);
    first.track.dispatchEvent(new Event('mute'));
    expect(t.keeper.waitingForUnmute).toBe(true);
    first.track.dispatchEvent(new Event('unmute'));
    await vi.advanceTimersByTimeAsync(2999);
    expect(failed).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(failed).toHaveBeenCalledOnce();
    await start;
    expect(first.track.stop).toHaveBeenCalledOnce();
    await t.keeper.restart();
    expect(t.events).toEqual(['reconnecting', 'reconnected']);
  });

  it('al terminar la pista, para las pistas viejas y vuelve a abrir la cámara', async () => {
    const t = setup();
    await t.keeper.start();
    expect(t.getUserMedia).toHaveBeenCalledTimes(1);
    t.streams[0].track.dispatchEvent(new Event('ended'));
    await flush();
    expect(t.streams[0].track.stop).toHaveBeenCalled();
    expect(t.getUserMedia).toHaveBeenCalledTimes(2);
    expect(t.video.srcObject).toBe(t.streams[1].stream);
    expect(t.events).toEqual(['reconnecting', 'reconnected']);
  });

  it.each([true, false])('espera dos segundos al silenciarse (se recupera: %s)', async (recovers) => {
    vi.useFakeTimers();
    const t = setup();
    await t.keeper.start();
    const track = t.streams[0].track;
    track.dispatchEvent(new Event('mute'));
    await vi.advanceTimersByTimeAsync(1999);
    expect(t.getUserMedia).toHaveBeenCalledTimes(1);
    if (recovers) track.dispatchEvent(new Event('unmute'));
    await vi.advanceTimersByTimeAsync(10);
    expect(t.getUserMedia).toHaveBeenCalledTimes(recovers ? 1 : 2);
  });

  it('libera el stream asignado cuando play falla al abrir o reconectar', async () => {
    const t = setup();
    vi.mocked(t.video.play).mockRejectedValue(new Error('interrumpido'));
    await expect(t.keeper.start()).rejects.toThrow();
    expect(t.streams[0].track.stop).toHaveBeenCalledTimes(1);
    await t.keeper.restart();
    expect(t.streams[1].track.stop).toHaveBeenCalledTimes(1);
    expect(t.video.srcObject).toBeNull();
  });

  it('en segundo plano espera a volver a ser visible para reconectar', async () => {
    const t = setup();
    await t.keeper.start();
    t.doc.visibilityState = 'hidden';
    t.doc.dispatchEvent(new Event('visibilitychange'));
    t.streams[0].track.dispatchEvent(new Event('mute'));
    await flush();
    expect(t.getUserMedia).toHaveBeenCalledTimes(1);
    t.doc.visibilityState = 'visible';
    t.doc.dispatchEvent(new Event('visibilitychange'));
    await flush();
    expect(t.getUserMedia).toHaveBeenCalledTimes(2);
    expect(t.events).toEqual(['reconnecting', 'reconnected']);
  });

  it('no solapa reconexiones y las pistas viejas no la disparan otra vez', async () => {
    const t = setup();
    await t.keeper.start();
    const old = t.streams[0].track;
    const a = t.keeper.restart();
    const b = t.keeper.restart();
    await Promise.all([a, b]);
    expect(t.getUserMedia).toHaveBeenCalledTimes(2);
    old.dispatchEvent(new Event('ended'));
    await flush();
    expect(t.getUserMedia).toHaveBeenCalledTimes(2);
  });

  it('si no puede reconectar, avisa del error', async () => {
    const t = setup();
    await t.keeper.start();
    t.getUserMedia.mockRejectedValueOnce(new Error('denied'));
    await t.keeper.restart();
    expect(t.events).toEqual(['reconnecting', 'error']);
  });
});

describe('FrameWatchdog', () => {
  it('reintenta sin fotogramas a 1, 2, 4 y 8 s hasta recibir vídeo', () => {
    const w = new FrameWatchdog();
    let now = 0;
    for (const delay of [1000, 2000, 4000, 8000, 8000]) {
      w.pause();
      w.armRetry(now);
      expect(w.check(now + delay - 1)).toBe('ok');
      now += delay;
      expect(w.check(now)).toBe('restart');
    }
    w.frame(now);
    w.pause();
    w.armRetry(now);
    expect(w.check(now + 1000)).toBe('restart');
  });

  it(`relanza la cadena si no llega un fotograma en ${STALL_MS} ms y reabre la cámara si sigue parada`, () => {
    const w = new FrameWatchdog();
    w.frame(0);
    expect(w.check(STALL_MS - 1)).toBe('ok');
    expect(w.check(STALL_MS)).toBe('kick');
    expect(w.check(STALL_MS + 10)).toBe('ok'); // da tiempo al relanzamiento
    expect(w.check(2 * STALL_MS)).toBe('kick');
    expect(w.check(3 * STALL_MS)).toBe('restart');
    w.frame(3 * STALL_MS + 5);
    expect(w.check(3 * STALL_MS + 10)).toBe('ok');
  });

  it('no actúa antes del primer fotograma ni en pausa', () => {
    const w = new FrameWatchdog();
    expect(w.check(10_000)).toBe('ok');
    w.frame(0);
    w.pause();
    expect(w.check(10_000)).toBe('ok');
    w.frame(20_000);
    expect(w.check(20_000 + STALL_MS)).toBe('kick');
  });
});
