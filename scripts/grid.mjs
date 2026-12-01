// Generates the stamp-grid pictures shown on the pass: web/assets/grid/<target>-<count>.png
// for every target 1..20 and count 0..target. No dependencies: a tiny PNG writer on node:zlib.
// Run: npm run grid   (the PNGs are committed and served by GitHub Pages)
import { deflateSync, crc32 } from 'node:zlib';
import { mkdirSync, writeFileSync } from 'node:fs';

const W = 1032, H = 336; // Google Wallet hero image size (about 3:1)
const BG = [245, 239, 230];   // cream
const INK = [91, 58, 41];     // coffee, same as the pass background
const GOLD = [196, 140, 40];  // the reward slot
const OUT = new URL('../web/assets/grid/', import.meta.url);

function png(rgb) {
  const raw = Buffer.alloc((W * 3 + 1) * H);
  for (let y = 0; y < H; y++) {
    raw[y * (W * 3 + 1)] = 0; // filter: none
    rgb.copy(raw, y * (W * 3 + 1) + 1, y * W * 3, (y + 1) * W * 3);
  }
  const chunk = (type, data) => {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
    const td = Buffer.concat([Buffer.from(type), data]);
    const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td) >>> 0);
    return Buffer.concat([len, td, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(W, 0); ihdr.writeUInt32BE(H, 4);
  ihdr[8] = 8; ihdr[9] = 2; // 8-bit RGB
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw, { level: 9 })), chunk('IEND', Buffer.alloc(0)),
  ]);
}

const clamp = (x) => Math.max(0, Math.min(1, x));

/** Draws one picture: `count` filled circles out of `target`, last slot in gold. */
export function draw(target, count) {
  const img = Buffer.alloc(W * H * 3);
  for (let i = 0; i < W * H; i++) img.set(BG, i * 3);
  const rows = target <= 10 ? 1 : 2;
  const cols = Math.ceil(target / rows);
  const pad = 36;
  const cell = Math.min((W - 2 * pad) / cols, (H - 2 * pad) / rows);
  const r = cell * 0.4, ring = Math.max(4, r * 0.14);
  const x0 = (W - cols * cell) / 2, y0 = (H - rows * cell) / 2;
  for (let i = 0; i < target; i++) {
    const row = Math.floor(i / cols), col = i % cols;
    const cx = x0 + (col + 0.5) * cell, cy = y0 + (row + 0.5) * cell;
    const color = i === target - 1 ? GOLD : INK;
    const filled = i < count;
    for (let y = Math.floor(cy - r - 1); y <= Math.ceil(cy + r + 1); y++) {
      for (let x = Math.floor(cx - r - 1); x <= Math.ceil(cx + r + 1); x++) {
        if (x < 0 || y < 0 || x >= W || y >= H) continue;
        const d = Math.hypot(x + 0.5 - cx, y + 0.5 - cy);
        let a = clamp(r - d + 0.5);
        if (!filled) a *= clamp(d - (r - ring) + 0.5);
        if (a <= 0) continue;
        const o = (y * W + x) * 3;
        for (let c = 0; c < 3; c++) img[o + c] = Math.round(img[o + c] * (1 - a) + color[c] * a);
      }
    }
  }
  return png(img);
}

if (process.argv[1]?.endsWith('grid.mjs')) {
  mkdirSync(OUT, { recursive: true });
  let n = 0;
  for (let t = 1; t <= 20; t++) for (let c = 0; c <= t; c++) { writeFileSync(new URL(`${t}-${c}.png`, OUT), draw(t, c)); n++; }
  console.log(`wrote ${n} pictures to web/assets/grid/`);
}
