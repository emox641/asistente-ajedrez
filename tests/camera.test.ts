// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CAMERA_CONSTRAINTS, startCamera } from '../src/camera';

afterEach(() => vi.unstubAllGlobals());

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
