import { readFileSync } from 'node:fs';
import { posix } from 'node:path';
import { describe, expect, it } from 'vitest';
import { pwaOptions } from '../pwa.config';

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
