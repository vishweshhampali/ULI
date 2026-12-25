// Copies the real site assets the video uses into ./assets (so the card and photos match the website),
// and draws the sample QR code with the same library the site uses.
import { cpSync, mkdirSync, writeFileSync } from 'node:fs';
import qrcode from '../web/vendor/qrcode.mjs';

const web = new URL('../web/', import.meta.url);
const out = new URL('./assets/', import.meta.url);
mkdirSync(new URL('strip/', out), { recursive: true });
const copy = (from, to = from.split('/').pop()) => cpSync(new URL(from, web), new URL(to, out));

copy('assets/mark.svg');
copy('assets/photos/hero-cafe.jpg');
// Business photos for the video only (different from the website's), from ./photos
for (const p of ['barber', 'bakery', 'salon', 'florist']) cpSync(new URL(`./photos/${p}.jpg`, import.meta.url), new URL(`biz-${p}.jpg`, out));
for (let n = 0; n <= 8; n++) copy(`assets/apple-grid/light/8-${n}.png`, `strip/8-${n}.png`);
cpSync(new URL('./node_modules/gsap/dist/gsap.min.js', import.meta.url), new URL('gsap.min.js', out));

const q = qrcode(0, 'M');
q.addData('ABCDEFGHJKMNPQRSTVWXYZ0123');
q.make();
writeFileSync(new URL('qr.js', out), `window.QR_SVG = ${JSON.stringify(q.createSvgTag({ cellSize: 4, margin: 0, scalable: true }))};\n`);
console.log('assets ready');
