// One-off: 80px copies of the frontend avatars (public/images/affiliate-join/avatars) for the payout certificate email.
// Usage: npx tsx scripts/shrink-avatars.ts <frontend avatars folder>
import { mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { createCanvas, loadImage } from '@napi-rs/canvas';

const src = process.argv[2];
const out = path.join(process.cwd(), 'assets', 'certificate', 'avatars');
mkdirSync(out, { recursive: true });
(async () => {
  for (const f of readdirSync(src).filter((n) => n.endsWith('.png'))) {
    const img = await loadImage(path.join(src, f));
    const c = createCanvas(80, 80);
    c.getContext('2d').drawImage(img, 0, 0, 80, 80);
    writeFileSync(path.join(out, f), await c.encode('png'));
  }
  console.log('done', readdirSync(out).length);
})();
