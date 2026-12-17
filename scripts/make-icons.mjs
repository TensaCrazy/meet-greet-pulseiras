import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import sharp from 'sharp';

const here = dirname(fileURLToPath(import.meta.url));
const iconsDir = join(here, '..', 'public', 'icons');
const svg = await readFile(join(iconsDir, 'icon.svg'));

await sharp(svg).resize(192, 192).png().toFile(join(iconsDir, 'icon-192.png'));
await sharp(svg).resize(512, 512).png().toFile(join(iconsDir, 'icon-512.png'));
// Maskable: same artwork with safe padding so platform masks never crop the QR glyph.
const inner = await sharp(svg).resize(410, 410).png().toBuffer();
await sharp({ create: { width: 512, height: 512, channels: 4, background: '#f97316' } })
  .composite([{ input: inner, top: 51, left: 51 }])
  .png()
  .toFile(join(iconsDir, 'icon-512-maskable.png'));

console.log('Ícones gerados: icon-192.png, icon-512.png, icon-512-maskable.png');
