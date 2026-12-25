import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import sharp from 'sharp';

const source = await readFile('src/lib/qr-renderer.ts', 'utf8');
const emblems = [...source.matchAll(/svgDataUri: `([^`]+)`/g)];
if (!emblems.length) throw new Error('No preset emblems found');
await mkdir('python-worker/emblems', { recursive: true });
for (const [, uri] of emblems) {
  const hash = createHash('sha256').update(uri).digest('hex');
  const svg = decodeURIComponent(uri.slice(uri.indexOf(',') + 1));
  const png = await sharp(Buffer.from(svg)).png().toBuffer();
  await writeFile(`python-worker/emblems/${hash}.png`, png);
}
