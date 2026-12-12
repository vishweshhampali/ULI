// Café branding on the pages: the pass preview and theme colours. No network calls here.
import qrcode from './vendor/qrcode.mjs';

export const DEFAULT_COLOR = '#5b3a29';
export const COLORS = ['#5b3a29', '#c0392b', '#0b0b0b', '#1e6b52', '#1d4e89', '#7a2e4d', '#c0532b'];

/** Black or white text, whichever reads better on this background. */
export function inkFor(hex) {
  const n = parseInt(String(hex || DEFAULT_COLOR).slice(1), 16);
  const [r, g, b] = [n >> 16, (n >> 8) & 255, n & 255].map((v) => {
    const c = v / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b > 0.35 ? '#111111' : '#ffffff';
}

/** Uses the café colour for buttons and accents on this page. */
export function applyTheme(color) {
  const c = color || DEFAULT_COLOR;
  document.documentElement.style.setProperty('--brand', c);
  document.documentElement.style.setProperty('--brand-ink', inkFor(c));
}

const el = (tag, cls, text) => {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
};

/**
 * Draws a Google Wallet-style preview of the café's pass into `box`.
 * cafe: {name, target, reward, color, logoUrl}; count: stamps to show.
 */
export function renderPass(box, cafe, count = 3) {
  const color = cafe.color || DEFAULT_COLOR;
  const target = Math.min(Math.max(Number(cafe.target) || 9, 1), 20);
  const shown = Math.min(count, target);
  box.innerHTML = '';
  const pass = el('div', 'pass');
  pass.style.background = color;
  pass.style.color = inkFor(color);

  const head = el('div', 'pass-head');
  const logo = el('div', 'pass-logo');
  if (cafe.logoUrl) {
    const img = el('img');
    img.src = cafe.logoUrl;
    img.alt = '';
    logo.append(img);
  } else {
    logo.textContent = (cafe.name || '?').trim().charAt(0).toUpperCase();
  }
  head.append(logo, el('div', 'pass-name', cafe.name || 'Your café'));

  const title = el('div', 'pass-title', `${cafe.name || 'Your café'} stamp card`);

  const row = el('div', 'pass-row');
  const stamps = el('div');
  stamps.append(el('div', 'pass-label', 'Stamps'), el('div', 'pass-value', `${shown} / ${target}`));
  const reward = el('div');
  reward.append(el('div', 'pass-label', 'Reward'), el('div', 'pass-value', cafe.reward || 'A free treat'));
  row.append(stamps, reward);

  const qr = el('div', 'pass-qr');
  qr.append(sampleQr(), el('div', 'pass-code', 'ABCD-EFGH'));

  const grid = el('img', 'pass-grid');
  grid.src = `assets/grid/${target}-${shown}.png`;
  grid.alt = `${shown} of ${target} stamps`;

  pass.append(head, title, row, qr, grid);
  box.append(pass);
}

// A real QR code for a made-up card, so the preview looks like the pass. Made once.
let qrSvg;
function sampleQr() {
  if (!qrSvg) {
    const q = qrcode(0, 'M');
    q.addData('ABCDEFGHJKMNPQRSTVWXYZ0123');
    q.make();
    qrSvg = q.createSvgTag({ cellSize: 4, margin: 0, scalable: true });
  }
  const box = el('div', 'pass-qr-box');
  box.innerHTML = qrSvg;
  box.setAttribute('aria-hidden', 'true');
  return box;
}

/**
 * Turns a picked image file into a square logo for the pass, centre-cropped.
 * Always PNG (Apple Wallet takes PNG only): 660 x 660 when it fits under 190 KB, otherwise smaller
 * (wallets show the logo small). Returns {base64, dataUrl}.
 */
export const LOGO_SIZES = [660, 512, 400, 320, 256, 200];
export function squarePng(img, sizes = LOGO_SIZES) {
  const s = Math.min(img.naturalWidth, img.naturalHeight);
  for (const size of sizes) {
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = size;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, size, size);
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(img, (img.naturalWidth - s) / 2, (img.naturalHeight - s) / 2, s, s, 0, 0, size, size);
    const dataUrl = canvas.toDataURL('image/png');
    const base64 = dataUrl.split(',')[1];
    if (base64.length * 0.75 < 190 * 1024) return { base64, dataUrl };
  }
  return null;
}

export async function logoFromFile(file) {
  const url = URL.createObjectURL(file);
  try {
    const img = await new Promise((resolve, reject) => {
      const i = new Image();
      i.onload = () => resolve(i);
      i.onerror = () => reject(new Error('not an image'));
      i.src = url;
    });
    const out = squarePng(img);
    if (!out) throw new Error('too big');
    return out;
  } finally {
    URL.revokeObjectURL(url);
  }
}
