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
