import { copyFile, mkdir, readFile, writeFile } from 'node:fs/promises';

const source = new URL('../node_modules/stockfish/bin/', import.meta.url);
const destination = new URL('../public/engine/', import.meta.url);
await mkdir(destination, { recursive: true });
for (const build of ['stockfish-19', 'stockfish-19-single']) {
  for (const extension of ['js', 'wasm']) {
    const file = build + '.' + extension;
    await copyFile(new URL(file, source), new URL(file, destination));
  }
}

// Licencia de Stockfish (GPL-3.0): se distribuye junto a los binarios.
await copyFile(new URL('../Copying.txt', source), new URL('Copying.txt', destination));

// El service worker importa este script: borra las cachés del motor de varios hilos de otras versiones.
const { version } = JSON.parse(await readFile(new URL('../node_modules/stockfish/package.json', import.meta.url), 'utf8'));
const cacheName = `engine-threaded-${version}`;
await writeFile(new URL('cache-cleanup.js', destination), `// Generado por scripts/copy-engine.mjs (stockfish ${version}).
self.addEventListener('activate', (event) => {
  event.waitUntil(caches.keys().then((names) => Promise.all(names
    .filter((name) => /^engine-threaded(?:-|$)/.test(name) && name !== ${JSON.stringify(cacheName)})
    .map((name) => caches.delete(name)))));
});
`);
