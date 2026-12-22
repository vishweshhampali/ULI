// Generates the stamp-grid strips for Apple (iPhone) passes:
//   web/assets/apple-grid/<ink>/<target>-<count>.png   ink = light (white, for dark cafe colours) or dark
// Transparent, so the circles sit straight on the cafe's colour. 1125x432 = Apple's 375x144 strip at 3x;
// circles keep to the middle so nothing is cut off when iPhone shows the shorter 375x123 strip.
// Run: npm run grid   (also makes the Google pictures). No dependencies: a tiny PNG writer on node:zlib.
import { deflateSync, crc32 } from 'node:zlib';
import { mkdirSync, writeFileSync } from 'node:fs';

const W = 1125, H = 432;
const INKS = { light: [255, 255, 255], dark: [26, 26, 26] };
const OUT = new URL('../web/assets/apple-grid/', import.meta.url);

function png(rgba) {
  const raw = Buffer.alloc((W * 4 + 1) * H);
  for (let y = 0; y < H; y++) rgba.copy(raw, y * (W * 4 + 1) + 1, y * W * 4, (y + 1) * W * 4);
  const chunk = (type, data) => {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
    const td = Buffer.concat([Buffer.from(type), data]);
    const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td) >>> 0);
    return Buffer.concat([len, td, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(W, 0); ihdr.writeUInt32BE(H, 4);
  ihdr[8] = 8; ihdr[9] = 6; // 8-bit RGBA
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw, { level: 9 })), chunk('IEND', Buffer.alloc(0)),
  ]);
}

const clamp = (x) => Math.max(0, Math.min(1, x));

/** `count` solid circles out of `target`; empty ones are rings; the last (reward) slot has a dot in its middle. */
export function draw(target, count, ink) {
  const alpha = new Float32Array(W * H);
  const rows = target <= 10 ? 1 : 2;
  const cols = Math.ceil(target / rows);
  const padX = 60, safeH = H * 0.78; // the 375x123 view crops about 7% off top and bottom
  const cell = Math.min((W - 2 * padX) / cols, safeH / rows, 150);
  const r = cell * 0.4, ring = Math.max(6, r * 0.13);
  const x0 = (W - cols * cell) / 2, y0 = (H - rows * cell) / 2;
  for (let i = 0; i < target; i++) {
    const row = Math.floor(i / cols), col = i % cols;
    const cx = x0 + (col + 0.5) * cell, cy = y0 + (row + 0.5) * cell;
    const filled = i < count, reward = i === target - 1;
    for (let y = Math.floor(cy - r - 1); y <= Math.ceil(cy + r + 1); y++) {
      for (let x = Math.floor(cx - r - 1); x <= Math.ceil(cx + r + 1); x++) {
        const d = Math.hypot(x + 0.5 - cx, y + 0.5 - cy);
        let a = clamp(r - d + 0.5);
        if (!filled) {
          a *= clamp(d - (r - ring) + 0.5);
          if (reward) a = Math.max(a, clamp(r * 0.3 - d + 0.5));
          a *= 0.75; // empty slots a touch softer than stamped ones
        }
        const o = y * W + x;
        alpha[o] = Math.max(alpha[o], a);
      }
    }
  }
  const img = Buffer.alloc(W * H * 4);
  for (let i = 0; i < W * H; i++) {
    img[i * 4] = ink[0]; img[i * 4 + 1] = ink[1]; img[i * 4 + 2] = ink[2];
    img[i * 4 + 3] = Math.round(alpha[i] * 255);
  }
  return png(img);
}

export function writeAll() {
  let n = 0;
  for (const [name, ink] of Object.entries(INKS)) {
    const dir = new URL(`${name}/`, OUT);
    mkdirSync(dir, { recursive: true });
    for (let t = 1; t <= 20; t++) for (let c = 0; c <= t; c++) { writeFileSync(new URL(`${t}-${c}.png`, dir), draw(t, c, ink)); n++; }
  }
  return n;
}

if (process.argv[1]?.endsWith('apple-grid.mjs')) console.log(`wrote ${writeAll()} pictures to web/assets/apple-grid/`);
