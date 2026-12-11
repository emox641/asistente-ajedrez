import { copyFile, mkdir } from 'node:fs/promises';

const source = new URL('../node_modules/stockfish/bin/', import.meta.url);
const destination = new URL('../public/engine/', import.meta.url);
await mkdir(destination, { recursive: true });
for (const build of ['stockfish-19', 'stockfish-19-single']) {
  for (const extension of ['js', 'wasm']) {
    const file = build + '.' + extension;
    await copyFile(new URL(file, source), new URL(file, destination));
  }
}
