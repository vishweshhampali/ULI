/**
 * Cloudflare Worker: the live backend.
 *   POST /            public API for the web pages (join, stamp, redeem, signup, …)
 *   /internal/*       for the Apps Script exporter only (Bearer SERVICE_SECRET)
 *   cron (hourly)     housekeeping
 *
 * Bindings (wrangler.toml / secrets): DB, ISSUER_ID, SA_KEY_JSON*, SERVICE_SECRET*,
 * GOOGLE_CLIENT_ID, PAGES_BASE, ALLOWED_ORIGINS.   (* = secret, never in the repo)
 */
import { handleRequest, base32Encode, formatShortCode, parseCardInput } from './core.js';
import { D1Store } from './store.js';
import { GoogleWalletProvider } from './wallet.js';
import { sha256Hex, randomBytes, verifyGoogleIdToken } from './google.js';

const MAX_BODY = 8 * 1024;

export function makeDeps(env, overrides = {}) {
  const pages = (env.PAGES_BASE || '').replace(/\/$/, '');
  return {
    store: D1Store(env.DB),
    wallet: overrides.wallet || GoogleWalletProvider({
      issuerId: env.ISSUER_ID,
      saKeyJson: env.SA_KEY_JSON,
      logoUrl: env.LOGO_URL || `${pages}/assets/logo.png`,
      gridBaseUrl: pages ? `${pages}/assets/grid` : null,
    }),
    now: () => Date.now(),
    newId: () => base32Encode(randomBytes(16)),
    newSecret: () => base32Encode(randomBytes(20)),
    sha256Hex,
    verifyIdToken: (token, nonce) => verifyGoogleIdToken(token, nonce, { clientId: env.GOOGLE_CLIENT_ID }),
    config: {},
    ...overrides,
  };
}

function corsHeaders(req, env) {
  const origin = req.headers.get('Origin');
  const allowed = (env.ALLOWED_ORIGINS || '').split(',').map((s) => s.trim()).filter(Boolean);
  const h = { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' };
  if (origin && allowed.includes(origin)) {
    h['Access-Control-Allow-Origin'] = origin;
    h['Access-Control-Allow-Methods'] = 'POST, OPTIONS';
    h['Access-Control-Allow-Headers'] = 'Content-Type';
    h.Vary = 'Origin';
  }
  return h;
}

const json = (data, headers, status = 200) => new Response(JSON.stringify(data), { status, headers });

async function readJson(req) {
  const text = await req.text();
  if (text.length > MAX_BODY) return null;
  try { return JSON.parse(text); } catch { return null; }
}

async function authorisedInternal(req, env) {
  const got = (req.headers.get('Authorization') || '').replace(/^Bearer /, '');
  if (!env.SERVICE_SECRET || !got) return false;
  // Compare hashes so the comparison time says nothing about the secret.
  return (await sha256Hex(got)) === (await sha256Hex(env.SERVICE_SECRET));
}

async function internal(req, env, url, deps) {
  const h = { 'Content-Type': 'application/json' };
  if (!(await authorisedInternal(req, env))) return json({ ok: false, error: 'unauthorised' }, h, 401);
  const { store } = deps;
  const path = url.pathname.replace(/^\/internal/, '');

  if (req.method === 'GET' && path === '/cafes') {
    const cafes = (await store.allCafes()).map(({ secretHash, ...c }) => c);
    return json({ ok: true, cafes }, h);
  }
  if (req.method === 'GET' && path === '/cards') {
    const cards = (await store.cardsOfCafe(url.searchParams.get('cafe') || '')).map((c) => ({
      code: formatShortCode(c.cardId), pass: c.passId.slice(0, 6), count: c.count, redeemed: c.redeemed, lastStampAt: c.lastStampAt,
    }));
    return json({ ok: true, cards }, h);
  }
  if (req.method === 'GET' && path === '/alerts') return json({ ok: true, alerts: await store.pendingAlerts() }, h);

  const body = req.method === 'POST' ? await readJson(req) : null;
  if (req.method === 'POST' && path === '/alerts/ack' && Array.isArray(body?.ids)) {
    await store.markAlertsSent(body.ids.map(Number), deps.now());
    return json({ ok: true }, h);
  }
  if (req.method === 'POST' && path === '/sheet' && body?.cafe && /^[\w-]{20,100}$/.test(body.sheetId || '')) {
    await store.updateCafe(String(body.cafe), { sheetId: body.sheetId });
    return json({ ok: true }, h);
  }
  if (req.method === 'POST' && path === '/remove' && body?.cafe) {
    // A customer asked to be removed (privacy.html): delete their card and its finished rows.
    const parsed = parseCardInput(body.code);
    if (!parsed) return json({ ok: false, error: 'bad_code' }, h, 400);
    const found = parsed.cardId ? [await store.getCard(parsed.cardId)] : await store.findByShort(String(body.cafe), parsed.short);
    const cards = found.filter((c) => c && c.cafeId === body.cafe && !c.redeemed);
    if (cards.length !== 1) return json({ ok: false, error: cards.length ? 'ambiguous' : 'not_found' }, h, 404);
    return json({ ok: true, removed: await store.removePass(cards[0].passId) }, h);
  }
  if (req.method === 'POST' && path === '/import' && Array.isArray(body?.cafes) && Array.isArray(body?.cards)) {
    return json({ ok: true, added: await store.importAll(body.cafes, body.cards) }, h);
  }
  return json({ ok: false, error: 'not_found' }, h, 404);
}

export default {
  async fetch(req, env, ctx, overrides) {
    const url = new URL(req.url);
    const deps = makeDeps(env, overrides);
    try {
      if (url.pathname.startsWith('/internal/')) return await internal(req, env, url, deps);

      const headers = corsHeaders(req, env);
      if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers });
      if (req.method === 'GET' && url.pathname === '/') return json({ ok: true }, headers);
      if (req.method !== 'POST' || url.pathname !== '/') return json({ ok: false, error: 'not_found' }, headers, 404);
      const body = await readJson(req);
      if (!body) return json({ ok: false, error: 'bad_request' }, headers, 400);
      return json(await handleRequest(body, deps), headers);
    } catch (e) {
      console.error(e?.stack || String(e)); // never log request bodies
      return json({ ok: false, error: 'server_error' }, corsHeaders(req, env), 500);
    }
  },

  async scheduled(event, env) {
    await D1Store(env.DB).cleanup(Date.now());
  },
};
