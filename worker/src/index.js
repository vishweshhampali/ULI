/**
 * Cloudflare Worker: the live backend.
 *   POST /api         public API for the web pages (join, stamp, redeem, signup, …)
 *   GET /logo/<id>.png café logos
 *   everything else   the web pages in web/, served by Cloudflare as static assets
 *   /internal/import  one-time copy of cafés and cards from the old Apps Script Sheet (Bearer SERVICE_SECRET)
 *   cron (hourly)     housekeeping
 *
 * Bindings (wrangler.toml / secrets): DB, ISSUER_ID, SA_KEY_JSON*, SERVICE_SECRET*,
 * GOOGLE_CLIENT_ID, PAGES_BASE, ALLOWED_ORIGINS, ADMIN_EMAILS.   (* = secret, never in the repo)
 */
import { handleRequest, base32Encode } from './core.js';
import { D1Store } from './store.js';
import { GoogleWalletProvider } from './wallet.js';
import { sha256Hex, randomBytes, verifyGoogleIdToken } from './google.js';

/**
 * Step timings for finding slow spots (env TIMING = "1"). Records only step names and milliseconds:
 * never card codes, sessions, emails or addresses. Printed to the live log stream (`wrangler tail`),
 * which Cloudflare does not store while [observability] is off, and sent back as a Server-Timing header.
 */
let warm = false; // false on the first request a fresh Worker instance handles (a "cold start")
function makeTimer() {
  const t0 = Date.now();
  const steps = [];
  const time = async (name, fn) => {
    const s = Date.now();
    try { return await fn(); } finally { steps.push([name, Date.now() - s]); }
  };
  // Every database call, named after the store method (getCafe, stampIf, ...).
  const wrapStore = (store) => new Proxy(store, {
    get: (o, k) => (typeof o[k] === 'function' ? (...a) => time(`db.${String(k)}`, () => o[k](...a)) : o[k]),
  });
  // Every Google call, named by host and the kind of object, never its ID.
  const wrapFetch = (f) => (url, init = {}) => {
    const u = new URL(String(url));
    const kind = u.hostname.startsWith('oauth2') ? 'token' : (u.pathname.split('/')[3] || u.pathname.split('/')[1] || '');
    return time(`google.${(init.method || 'GET').toUpperCase()}.${kind}`, () => f(url, init));
  };
  const total = () => Date.now() - t0;
  const header = () => [...steps.map(([n, ms], i) => `${i}-${n.replace(/[^\w.-]/g, '_')};dur=${ms}`), `total;dur=${total()}`].join(', ');
  return { time, wrapStore, wrapFetch, steps, total, header };
}

const MAX_BODY = 300 * 1024; // room for a logo (at most 200 KB, sent as base64)

export function makeDeps(env, overrides = {}, publicBase = '', timer = null) {
  const pages = (env.PAGES_BASE || '').replace(/\/$/, '');
  const store = D1Store(env.DB);
  return {
    store: timer ? timer.wrapStore(store) : store,
    wallet: overrides.wallet || GoogleWalletProvider({
      issuerId: env.ISSUER_ID,
      saKeyJson: env.SA_KEY_JSON,
      logoUrl: env.LOGO_URL || `${pages}/assets/logo.png`,
      gridBaseUrl: pages ? `${pages}/assets/grid` : null,
      ...(timer ? { fetchFn: timer.wrapFetch(fetch) } : {}),
    }),
    now: () => Date.now(),
    newId: () => base32Encode(randomBytes(16)),
    newSecret: () => base32Encode(randomBytes(20)),
    sha256Hex,
    verifyIdToken: (token, nonce) => verifyGoogleIdToken(token, nonce, { clientId: env.GOOGLE_CLIENT_ID }),
    config: { publicBase, adminEmails: (env.ADMIN_EMAILS || '').split(',').map((e) => e.trim().toLowerCase()).filter(Boolean) },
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

  const body = req.method === 'POST' ? await readJson(req) : null;
  if (req.method === 'POST' && path === '/import' && Array.isArray(body?.cafes) && Array.isArray(body?.cards)) {
    return json({ ok: true, added: await store.importAll(body.cafes, body.cards) }, h);
  }
  return json({ ok: false, error: 'not_found' }, h, 404);
}

export default {
  async fetch(req, env, ctx, overrides) {
    const url = new URL(req.url);
    let deps;
    const timer = env.TIMING === '1' ? makeTimer() : null;
    const cold = !warm; warm = true;
    try {
      deps = makeDeps(env, overrides, url.origin, timer);
      if (url.pathname.startsWith('/internal/')) return await internal(req, env, url, deps);

      // Café logos for Google Wallet and the pages. Versioned links, so they can be cached for long.
      const logo = url.pathname.match(/^\/logo\/([a-z0-9-]{2,40})\.png$/);
      if (logo && req.method === 'GET') {
        const bytes = await deps.store.getLogo(logo[1]);
        if (!bytes) return new Response('not found', { status: 404 });
        const type = bytes[0] === 0xff ? 'image/jpeg' : 'image/png';
        return new Response(bytes, { headers: { 'Content-Type': type, 'Cache-Control': 'public, max-age=31536000, immutable', 'Access-Control-Allow-Origin': '*' } });
      }

      // Pages are static assets. Requests reach this code only when no file matches,
      // so "/" is answered with the landing page here.
      // POST / is the API's old address: pages opened before the move still use it.
      const isApi = url.pathname === '/api' || (url.pathname === '/' && req.method !== 'GET' && req.method !== 'HEAD');
      if (!isApi) {
        if (env.ASSETS && req.method === 'GET' && url.pathname === '/') {
          return env.ASSETS.fetch(new Request(new URL('/index.html', url), req));
        }
        return new Response('Not found', { status: 404, headers: { 'Content-Type': 'text/plain' } });
      }

      const headers = corsHeaders(req, env);
      if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers });
      if (req.method === 'GET') return json({ ok: true }, headers);
      if (req.method !== 'POST') return json({ ok: false, error: 'not_found' }, headers, 404);
      const body = await readJson(req);
      if (!body) return json({ ok: false, error: 'bad_request' }, headers, 400);
      const answer = await handleRequest(body, deps);
      if (timer) {
        const action = /^[a-z]{1,20}$/.test(String(body.action)) ? body.action : 'other';
        const extra = action === 'stamp' ? { stamps: Number.isInteger(body.stamps) ? body.stamps : 1, save: body.reward === 'save' } : {};
        console.log(JSON.stringify({
          timing: action, ...extra, result: answer.ok ? 'ok' : String(answer.error), edge: req.cf?.colo || '?', cold,
          totalMs: timer.total(), steps: timer.steps.map(([n, ms]) => `${n} ${ms}`),
        }));
        headers['Server-Timing'] = timer.header();
        headers['Access-Control-Expose-Headers'] = 'Server-Timing';
      }
      return json(answer, headers);
    } catch (e) {
      console.error(e?.stack || String(e)); // never log request bodies
      return json({ ok: false, error: 'server_error' }, corsHeaders(req, env), 500);
    }
  },

  async scheduled(event, env) {
    await D1Store(env.DB).cleanup(Date.now());
  },
};
