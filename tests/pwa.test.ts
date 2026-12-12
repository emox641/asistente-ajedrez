import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { posix } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { pwaOptions } from '../pwa.config';
import { STOCKFISH_NPM_VERSION } from '../src/engine/version';

describe('PWA', () => {
  it.each([
    ['icon-192.png', 192], ['icon-512.png', 512],
    ['maskable-512.png', 512], ['apple-touch-icon.png', 180],
  ] as const)('%s has the requested PNG dimensions', (name, size) => {
    const png = readFileSync('public/icons/' + name);
    expect(png.subarray(0, 8).toString('hex')).toBe('89504e470d0a1a0a');
    expect(png.toString('ascii', 12, 16)).toBe('IHDR');
    expect([png.readUInt32BE(16), png.readUInt32BE(20)]).toEqual([size, size]);
  });

  it('defines the Spanish standalone manifest and install icons', () => {
    expect(pwaOptions.manifest).toEqual({
      name: 'Asistente de Ajedrez', short_name: 'Ajedrez', lang: 'es',
      display: 'standalone', orientation: 'any', start_url: '.',
      background_color: '#111111', theme_color: '#111111',
      icons: [
        { src: '/icons/icon-192.png', sizes: '192x192', type: 'image/png' },
        { src: '/icons/icon-512.png', sizes: '512x512', type: 'image/png' },
        { src: '/icons/maskable-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
      ],
    });
  });

  it('precaches both single-threaded files and skips both threaded files', () => {
    const { globPatterns, globIgnores, maximumFileSizeToCacheInBytes } = pwaOptions.workbox;
    const precaches = (path: string) => globPatterns.some(glob => posix.matchesGlob(path, glob))
      && !globIgnores.some(glob => posix.matchesGlob(path, glob));
    expect(maximumFileSizeToCacheInBytes).toBe(120 * 1024 * 1024);
    for (const ext of ['js', 'wasm']) {
      expect(precaches('engine/stockfish-19-single.' + ext)).toBe(true);
      expect(precaches('engine/stockfish-19.' + ext)).toBe(false);
    }
  });
});

describe('distribución del motor (I10, M3, M4)', () => {
  beforeAll(() => {
    execFileSync(process.execPath, ['scripts/copy-engine.mjs']);
  });
  const { version } = JSON.parse(readFileSync('node_modules/stockfish/package.json', 'utf8'));

  it('index.html usa el mismo theme-color que el manifiesto', () => {
    expect(readFileSync('index.html', 'utf8')).toContain('<meta name="theme-color" content="' + pwaOptions.manifest.theme_color + '"');
  });

  it('copia la licencia de Stockfish junto a los binarios y la precachea', () => {
    expect(readFileSync('public/engine/Copying.txt')).toEqual(readFileSync('node_modules/stockfish/Copying.txt'));
    expect(pwaOptions.workbox.globPatterns).toContain('engine/Copying.txt');
  });

  it('la versión anunciada en "Acerca de" es la exacta del paquete instalado', () => {
    expect(STOCKFISH_NPM_VERSION).toBe(version);
  });

  it('versiona la caché del motor de varios hilos y borra las de otras versiones', () => {
    const cacheName = pwaOptions.workbox.runtimeCaching[0].options.cacheName;
    expect(cacheName).toBe('engine-threaded-' + version);
    expect(pwaOptions.workbox.importScripts).toEqual(['/engine/cache-cleanup.js']);
    const cleanup = readFileSync('public/engine/cache-cleanup.js', 'utf8');
    expect(cleanup).toContain(JSON.stringify(cacheName));
    // Ejecuta el script con un service worker falso: solo borra las otras versiones.
    const deleted: string[] = [];
    let activate: ((e: { waitUntil(p: Promise<unknown>): void }) => void) | undefined;
    const self = { addEventListener: (_: string, cb: typeof activate) => { activate = cb; } };
    const caches = {
      keys: async () => ['engine-threaded', 'engine-threaded-19.0.1', cacheName, 'workbox-precache-v2'],
      delete: async (name: string) => { deleted.push(name); return true; },
    };
    new Function('self', 'caches', cleanup)(self, caches);
    let done!: Promise<unknown>;
    activate!({ waitUntil: (p) => { done = p; } });
    return done.then(() => expect(deleted).toEqual(['engine-threaded', 'engine-threaded-19.0.1']));
  });
});
