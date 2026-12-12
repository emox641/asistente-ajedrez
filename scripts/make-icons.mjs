import { mkdirSync, writeFileSync } from 'node:fs';
import { deflateSync } from 'node:zlib';

const directory = new URL('../public/icons/', import.meta.url);
mkdirSync(directory, { recursive: true });

function chunk(type, data) {
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  let crc = 0xffffffff;
  for (const byte of body) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) {
      crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
    }
  }
  const result = Buffer.alloc(body.length + 8);
  result.writeUInt32BE(data.length);
  body.copy(result, 4);
  result.writeUInt32BE((~crc) >>> 0, body.length + 4);
  return result;
}

function drawIcon(name, size, boardFraction) {
  const tile = Math.floor(size * boardFraction / 4);
  const margin = (size - tile * 4) / 2;
  const stride = 1 + size * 3;
  const pixels = Buffer.alloc(stride * size); // Filter byte zero at the start of each RGB row.
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const row = Math.floor((y - margin) / tile);
      const col = Math.floor((x - margin) / tile);
      let color = 0x111111;
      if (row >= 0 && row < 4 && col >= 0 && col < 4) {
        color = (row + col) % 2 ? 0x51745a : 0xece3c9;
        if (row === 2 && col === 1) color = 0x75d780;
        if (row === 1 && col === 2) color = 0x559ee0;
      }
      pixels.writeUIntBE(color, y * stride + 1 + x * 3, 3);
    }
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(size, 0);
  header.writeUInt32BE(size, 4);
  header[8] = 8;
  header[9] = 2; // Truecolor RGB
  writeFileSync(new URL(name, directory), Buffer.concat([
    Buffer.from('89504e470d0a1a0a', 'hex'),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(pixels, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]));
}

drawIcon('icon-192.png', 192, 0.75);
drawIcon('icon-512.png', 512, 0.75);
drawIcon('maskable-512.png', 512, 0.55); // All four corners fit inside the central 80% circle.
drawIcon('apple-touch-icon.png', 180, 0.75);
