// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CAMERA_CONSTRAINTS, CameraKeeper, FrameWatchdog, STALL_MS, startCamera } from '../src/camera';

afterEach(() => vi.unstubAllGlobals());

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

  it('al silenciarse la pista con la página visible también reconecta', async () => {
    const t = setup();
    await t.keeper.start();
    t.streams[0].track.dispatchEvent(new Event('mute'));
    await flush();
    expect(t.getUserMedia).toHaveBeenCalledTimes(2);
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
