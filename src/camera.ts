export const CAMERA_CONSTRAINTS: MediaStreamConstraints = {
  video: { facingMode: 'environment', width: { ideal: 1920 }, height: { ideal: 1080 } },
  audio: false,
};

/**
 * Abre la cámara trasera en `video`. En iOS el vídeo debe ser `playsInline` y `muted` para
 * reproducirse sin pantalla completa. Lanza si no hay permiso, no hay cámara o la página no
 * es un contexto seguro (sin HTTPS `navigator.mediaDevices` no existe).
 */
export async function startCamera(video: HTMLVideoElement): Promise<void> {
  const media = navigator.mediaDevices;
  if (!media?.getUserMedia) throw new Error('La API de cámara no está disponible (¿falta HTTPS?)');
  const stream = await media.getUserMedia(CAMERA_CONSTRAINTS);
  video.playsInline = true;
  video.muted = true;
  video.setAttribute('playsinline', '');
  video.setAttribute('muted', '');
  video.autoplay = true;
  video.srcObject = stream;
  await video.play();
}

export interface CameraKeeperHooks {
  onReconnecting(): void;
  onReconnected(): void;
  onError(err: unknown): void;
  /** Documento cuyo `visibilitychange` se vigila (inyectable para las pruebas). */
  doc?: Document;
}

/**
 * Mantiene la cámara abierta. iOS corta la cámara al pasar a segundo plano o bloquear el
 * teléfono: la pista termina (`ended`) o se silencia (`mute`). Entonces se paran las pistas
 * viejas y se vuelve a llamar a `startCamera`. Con la página oculta no se puede abrir la
 * cámara, así que se espera al `visibilitychange` a visible (que siempre reconecta). Las
 * reconexiones no se solapan y los eventos de pistas viejas se ignoran.
 */
export class CameraKeeper {
  private readonly doc: Document;
  private tracks: MediaStreamTrack[] = [];
  private restarting: Promise<void> | null = null;
  private wanted = false;

  constructor(
    private readonly video: HTMLVideoElement,
    private readonly hooks: CameraKeeperHooks,
  ) {
    this.doc = hooks.doc ?? document;
    this.doc.addEventListener('visibilitychange', () => {
      if (this.wanted && this.doc.visibilityState === 'visible') void this.restart();
    });
  }

  /** Primera apertura: lanza si falla (main muestra "No se pudo abrir la cámara"). */
  async start(): Promise<void> {
    this.wanted = true;
    await startCamera(this.video);
    this.watch();
  }

  /** Para las pistas actuales y vuelve a abrir la cámara (una sola reconexión a la vez). */
  restart(): Promise<void> {
    if (this.restarting) return this.restarting;
    this.restarting = (async () => {
      this.hooks.onReconnecting();
      this.stopTracks();
      try {
        await startCamera(this.video);
        this.watch();
        this.hooks.onReconnected();
      } catch (err) {
        this.hooks.onError(err);
      } finally {
        this.restarting = null;
      }
    })();
    return this.restarting;
  }

  private stopTracks(): void {
    for (const t of this.tracks) t.stop();
    this.tracks = [];
  }

  private watch(): void {
    const stream = this.video.srcObject as MediaStream | null;
    this.tracks = stream?.getTracks?.() ?? [];
    for (const track of this.tracks) {
      const lost = () => {
        if (!this.tracks.includes(track)) return; // pista vieja
        if (this.doc.visibilityState !== 'visible') return; // se reconecta al volver
        void this.restart();
      };
      track.addEventListener('ended', lost);
      track.addEventListener('mute', lost);
    }
  }
}

/** Sin fotogramas durante este tiempo, la cadena de fotogramas se da por parada. */
export const STALL_MS = 1000;
/** Relanzamientos seguidos sin fotogramas antes de reabrir la cámara. */
const KICKS_BEFORE_RESTART = 2;

/**
 * Vigila la cadena de `requestVideoFrameCallback` (se comprueba en cada rAF): si no llega
 * un fotograma en 1 s pide relanzar la cadena ('kick'); si tras dos relanzamientos sigue
 * parada, pide reabrir la cámara ('restart'). No actúa antes del primer fotograma ni en pausa.
 */
export class FrameWatchdog {
  private last: number | null = null;
  private kicks = 0;

  frame(now: number): void {
    this.last = now;
    this.kicks = 0;
  }

  pause(): void {
    this.last = null;
    this.kicks = 0;
  }

  check(now: number): 'ok' | 'kick' | 'restart' {
    if (this.last === null || now - this.last < STALL_MS) return 'ok';
    this.last = now; // espera otro STALL_MS antes de volver a actuar
    this.kicks++;
    if (this.kicks > KICKS_BEFORE_RESTART) {
      this.kicks = 0;
      return 'restart';
    }
    return 'kick';
  }
}
