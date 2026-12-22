// The counter poster (or four table cards) as an A4 PDF, made in the browser.
// The page is drawn on a canvas at 200 dpi (any script in the business name works, using the phone's own
// fonts) and stored in the PDF as one lossless image. No library and nothing sent anywhere.
import qrcode from './vendor/qrcode.mjs';
import { inkFor, DEFAULT_COLOR } from './brand.js';

const DPI = 200;
const MM = DPI / 25.4;                       // pixels per millimetre
const A4 = { w: Math.round(210 * MM), h: Math.round(297 * MM) };
const FONT = 'system-ui, -apple-system, "Segoe UI", Roboto, Arial, sans-serif';

const loadImage = (src, cors) => new Promise((resolve) => {
  if (!src) { resolve(null); return; }
  const img = new Image();
  if (cors) img.crossOrigin = 'anonymous';
  img.onload = () => resolve(img);
  img.onerror = () => resolve(null);
  img.src = src;
});

function roundRect(ctx, x, y, w, h, r) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

/** Lays out words ({text, bold}) in centred lines no wider than maxW. Returns the height used. */
function richText(ctx, words, cx, top, maxW, size, color, maxLines = 3) {
  const font = (bold) => `${bold ? 700 : 400} ${size}px ${FONT}`;
  const width = (w) => { ctx.font = font(w.bold); return ctx.measureText(w.text).width; };
  ctx.font = font(false);
  const space = ctx.measureText(' ').width;
  const lines = [[]];
  let lineW = 0;
  for (const w of words) {
    const ww = width(w);
    if (lines.at(-1).length && lineW + space + ww > maxW) { lines.push([]); lineW = 0; }
    lineW += (lines.at(-1).length ? space : 0) + ww;
    lines.at(-1).push(w);
  }
  const lineH = size * 1.25;
  lines.slice(0, maxLines).forEach((line, i) => {
    const total = line.reduce((s, w, j) => s + width(w) + (j ? space : 0), 0);
    let x = cx - Math.min(total, maxW) / 2;
    const scale = total > maxW ? maxW / total : 1; // a single very long word: squeeze it
    ctx.fillStyle = color;
    ctx.textBaseline = 'top';
    for (const w of line) {
      ctx.font = font(w.bold);
      const ww = width(w) * scale;
      ctx.fillText(w.text, x, top + i * lineH, ww);
      x += ww + space * scale;
    }
  });
  return Math.min(lines.length, maxLines) * lineH;
}
const words = (text, bold = false) => String(text).split(/\s+/).filter(Boolean).map((t) => ({ text: t, bold }));

/** One poster in the box (x, y, w, h). `u` is the unit size: 1 for the full poster. */
function drawPoster(ctx, box, info) {
  const { cafe, qr, logo, mark } = info;
  const { x, y, w, h } = box;
  const u = w / (190 * MM);           // scale relative to a full A4 poster
  const color = cafe.color || DEFAULT_COLOR;
  const ink = inkFor(color);
  const cx = x + w / 2;
  const pad = 10 * MM * u;

  // Border in the business colour.
  ctx.lineWidth = 4 * MM * u;
  ctx.strokeStyle = color;
  roundRect(ctx, x + ctx.lineWidth / 2, y + ctx.lineWidth / 2, w - ctx.lineWidth, h - ctx.lineWidth, 12 * MM * u);
  ctx.stroke();

  // Measure the content first so it can be centred vertically.
  const logoD = 34 * MM * u;
  const qrSize = Math.min(w * 0.68, h * 0.42);
  const nameSize = 15 * MM * u, offerSize = 8 * MM * u, smallSize = 5.6 * MM * u, pillSize = 5.6 * MM * u;
  const parts = [
    ['logo', logoD + 6 * MM * u],
    ['name', null],
    ['offer', null],
    ['qr', qrSize + 6 * MM * u],
    ['small', smallSize * 1.25 * 2 + 3 * MM * u],
    ['pill', pillSize * 2.2 + 8 * MM * u],
    ['powered', smallSize * 1.4],
  ];
  // Dry run for text heights.
  const measure = document.createElement('canvas').getContext('2d');
  const nameWords = words(cafe.name || 'Collect stamps', true);
  const offerWords = cafe.reward
    ? [...words(`Collect ${cafe.target} stamps, get`), ...words(`${cafe.reward}.`, true)]
    : [];
  const textW = w - 2 * pad;
  parts[1][1] = richText(measure, nameWords, 0, 0, textW, nameSize, '#000', 2) + 2 * MM * u;
  parts[2][1] = offerWords.length ? richText(measure, offerWords, 0, 0, textW, offerSize, '#000', 3) + 6 * MM * u : 0;
  const total = parts.reduce((s, p) => s + p[1], 0);
  let top = y + Math.max(pad, (h - total) / 2);

  for (const [part, height] of parts) {
    if (part === 'logo') {
      const r = logoD / 2, ly = top + r;
      ctx.save();
      ctx.beginPath();
      ctx.arc(cx, ly, r, 0, Math.PI * 2);
      ctx.closePath();
      if (logo) {
        ctx.clip();
        ctx.fillStyle = '#fff';
        ctx.fillRect(cx - r, ly - r, logoD, logoD);
        ctx.drawImage(logo, cx - r, ly - r, logoD, logoD);
      } else {
        ctx.fillStyle = color;
        ctx.fill();
        ctx.fillStyle = ink;
        ctx.font = `700 ${logoD * 0.5}px ${FONT}`;
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText((cafe.name || '☕').trim().charAt(0).toUpperCase(), cx, ly + logoD * 0.03);
        ctx.textAlign = 'start';
      }
      ctx.restore();
    } else if (part === 'name') {
      richText(ctx, nameWords, cx, top, textW, nameSize, '#111', 2);
    } else if (part === 'offer' && offerWords.length) {
      richText(ctx, offerWords, cx, top, textW, offerSize, '#222', 3);
    } else if (part === 'qr') {
      const n = qr.getModuleCount(), quiet = 2, cell = qrSize / (n + 2 * quiet);
      const qx = cx - qrSize / 2;
      ctx.fillStyle = '#fff';
      ctx.fillRect(qx, top, qrSize, qrSize);
      ctx.fillStyle = '#000';
      for (let r = 0; r < n; r++) {
        for (let c = 0; c < n; c++) {
          if (qr.isDark(r, c)) ctx.fillRect(Math.floor(qx + (c + quiet) * cell), Math.floor(top + (r + quiet) * cell), Math.ceil(cell), Math.ceil(cell));
        }
      }
    } else if (part === 'small') {
      richText(ctx, words('Scan with your phone camera', true), cx, top, textW, smallSize, '#111', 1);
      richText(ctx, words(cafe.premium ? 'No app. No sign-up needed.' : 'No app. No sign-up. Nothing personal asked.'), cx, top + smallSize * 1.25, textW, smallSize, '#333', 1);
    } else if (part === 'pill') {
      const label = 'Add to Apple or Google Wallet';
      ctx.font = `600 ${pillSize}px ${FONT}`;
      const pw = ctx.measureText(label).width + pillSize * 2, ph = pillSize * 2;
      ctx.fillStyle = color;
      roundRect(ctx, cx - pw / 2, top + 2 * MM * u, pw, ph, ph / 2);
      ctx.fill();
      ctx.fillStyle = ink;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(label, cx, top + 2 * MM * u + ph / 2);
      ctx.textAlign = 'start';
    } else if (part === 'powered') {
      ctx.font = `700 ${smallSize * 0.8}px ${FONT}`;
      // Small and grey: the business's poster, with a quiet credit at the bottom.
      const pre = 'Powered by ', label = 'Comeagain', icon = smallSize * 0.8, gap = smallSize * 0.25;
      ctx.font = `400 ${smallSize * 0.7}px ${FONT}`;
      const pw = ctx.measureText(pre).width;
      ctx.font = `700 ${smallSize * 0.7}px ${FONT}`;
      const tw = ctx.measureText(label).width, start = cx - (pw + icon + gap + tw) / 2;
      ctx.fillStyle = '#8a8a8a';
      ctx.textBaseline = 'middle';
      ctx.font = `400 ${smallSize * 0.7}px ${FONT}`;
      ctx.fillText(pre, start, top + icon / 2);
      if (mark) ctx.drawImage(mark, start + pw, top, icon, icon);
      ctx.font = `700 ${smallSize * 0.7}px ${FONT}`;
      ctx.fillText(label, start + pw + icon + gap, top + icon / 2);
    }
    top += height;
  }
}

/** Draws the A4 sheet: one poster, or four table cards with dashed cut lines. */
export async function drawSheet({ cafe, joinUrl, cards }) {
  const qr = qrcode(0, 'M');
  qr.addData(joinUrl);
  qr.make();
  const [logo, mark] = await Promise.all([loadImage(cafe.logoUrl, true), loadImage(new URL('assets/mark.svg', import.meta.url).href)]);
  const canvas = document.createElement('canvas');
  canvas.width = A4.w;
  canvas.height = A4.h;
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, A4.w, A4.h);
  const m = 10 * MM;
  const info = { cafe, qr, logo, mark };
  if (!cards) {
    drawPoster(ctx, { x: m, y: m, w: A4.w - 2 * m, h: A4.h - 2 * m }, info);
  } else {
    const cw = (A4.w - 2 * m) / 2, ch = (A4.h - 2 * m) / 2, gap = 6 * MM;
    for (let i = 0; i < 4; i++) {
      const bx = m + (i % 2) * cw, by = m + Math.floor(i / 2) * ch;
      drawPoster(ctx, { x: bx + gap, y: by + gap, w: cw - 2 * gap, h: ch - 2 * gap }, info);
    }
    ctx.setLineDash([3 * MM, 2 * MM]);
    ctx.strokeStyle = '#bbb';
    ctx.lineWidth = 0.4 * MM;
    ctx.beginPath();
    ctx.moveTo(A4.w / 2, m); ctx.lineTo(A4.w / 2, A4.h - m);
    ctx.moveTo(m, A4.h / 2); ctx.lineTo(A4.w - m, A4.h / 2);
    ctx.strokeRect(m, m, A4.w - 2 * m, A4.h - 2 * m);
    ctx.stroke();
  }
  return canvas;
}

// ---------- a one-page PDF holding one image ----------

async function deflate(bytes) {
  const stream = new Blob([bytes]).stream().pipeThrough(new CompressionStream('deflate'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

/** canvas -> PDF bytes: A4 page, the canvas as a lossless RGB image (JPEG if the browser can't compress). */
export async function canvasToPdf(canvas, title = 'Poster') {
  let image, filter;
  if (typeof CompressionStream === 'function') {
    const { data } = canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height);
    const rgb = new Uint8Array(canvas.width * canvas.height * 3);
    for (let i = 0, j = 0; i < data.length; i += 4, j += 3) { rgb[j] = data[i]; rgb[j + 1] = data[i + 1]; rgb[j + 2] = data[i + 2]; }
    image = await deflate(rgb);
    filter = '/FlateDecode';
  } else {
    const blob = await new Promise((r) => canvas.toBlob(r, 'image/jpeg', 0.95));
    image = new Uint8Array(await blob.arrayBuffer());
    filter = '/DCTDecode';
  }
  const enc = new TextEncoder();
  const W = 595.28, H = 841.89; // A4 in points
  const content = `q ${W} 0 0 ${H} 0 0 cm /Im0 Do Q`;
  const pdfString = (s) => `(${String(s).replace(/[^\x20-\x7e]/g, '?').replace(/([\\()])/g, '\\$1')})`;
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${W} ${H}] /Resources << /XObject << /Im0 4 0 R >> >> /Contents 5 0 R >>`,
    [`<< /Type /XObject /Subtype /Image /Width ${canvas.width} /Height ${canvas.height} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter ${filter} /Length ${image.length} >>\nstream\n`, image, '\nendstream'],
    `<< /Length ${content.length} >>\nstream\n${content}\nendstream`,
    `<< /Title ${pdfString(title)} /Producer (Comeagain) >>`,
  ];
  const chunks = [enc.encode('%PDF-1.4\n%\xE2\xE3\xCF\xD3\n')];
  let size = chunks[0].length;
  const offsets = [];
  const push = (part) => { const b = typeof part === 'string' ? enc.encode(part) : part; chunks.push(b); size += b.length; };
  objects.forEach((o, i) => {
    offsets.push(size);
    push(`${i + 1} 0 obj\n`);
    (Array.isArray(o) ? o : [o]).forEach(push);
    push('\nendobj\n');
  });
  const xref = size;
  push(`xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('')}`);
  push(`trailer\n<< /Size ${objects.length + 1} /Root 1 0 R /Info ${objects.length} 0 R >>\nstartxref\n${xref}\n%%EOF\n`);
  return new Blob(chunks, { type: 'application/pdf' });
}

export async function posterPdf({ cafe, joinUrl, cards }) {
  const canvas = await drawSheet({ cafe, joinUrl, cards });
  return canvasToPdf(canvas, `${cafe.name || 'Comeagain'} ${cards ? 'table cards' : 'poster'}`);
}
