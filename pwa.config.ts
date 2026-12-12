import type { VitePWAOptions } from 'vite-plugin-pwa';
import { THREADED_ENGINE_CACHE } from './src/engine/version';

export const pwaOptions = {
  registerType: 'autoUpdate',
  injectRegister: 'auto',
  devOptions: { enabled: false },
  includeManifestIcons: false, // The icons directory is included in globPatterns.
  manifest: {
    name: 'Asistente de Ajedrez',
    short_name: 'Ajedrez',
    lang: 'es',
    display: 'standalone',
    orientation: 'any',
    start_url: '.',
    background_color: '#111111',
    theme_color: '#111111',
    icons: [
      { src: '/icons/icon-192.png', sizes: '192x192', type: 'image/png' },
      { src: '/icons/icon-512.png', sizes: '512x512', type: 'image/png' },
      { src: '/icons/maskable-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
    ],
  },
  workbox: {
    // Borra las cachés del motor de varios hilos de versiones anteriores (scripts/copy-engine.mjs).
    importScripts: ['/engine/cache-cleanup.js'],
    maximumFileSizeToCacheInBytes: 120 * 1024 * 1024,
    globPatterns: ['**/*.{html,js,css}', 'icons/*.png', 'engine/stockfish-19-single.wasm', 'engine/Copying.txt'],
    globIgnores: ['engine/stockfish-19.js', 'engine/stockfish-19.wasm'],
    runtimeCaching: [{
      urlPattern: ({ sameOrigin, url }) => sameOrigin && /^\/engine\/stockfish-19\.(js|wasm)$/.test(url.pathname),
      handler: 'CacheFirst',
      options: { cacheName: THREADED_ENGINE_CACHE },
    }],
  },
} satisfies Partial<VitePWAOptions>;
