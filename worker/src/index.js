/**
 * Cloudflare Worker: the live backend.
 *   POST /api         public API for the web pages (join, stamp, redeem, signup, …)
 *   GET /logo/<id>.png café logos
 *   everything else   the web pages in web/, served by Cloudflare as static assets
 *   cron (hourly)     housekeeping
 *
 * Bindings (wrangler.toml / secrets): DB, ISSUER_ID, SA_KEY_JSON*,
 * GOOGLE_CLIENT_ID, PAGES_BASE, ALLOWED_ORIGINS (optional; none set: same-origin only), ADMIN_EMAILS.   (* = secret, never in the repo)
 */
import { handleRequest, base32Encode, runCron, checkBellTicket, usageDay } from './core.js';
import { D1Store } from './store.js';
import { GoogleWalletProvider } from './wallet.js';
import { AppleWalletProvider, appleConfigured } from './apple.js';
import { appleService } from './apple-service.js';
import { sha256Hex, randomBytes, verifyGoogleIdToken } from './google.js';
// Tap to stamp: the Durable Object that rings open stamp pages (binding TAP_BELL in wrangler.toml).
export { TapBell } from './bell.js';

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
    // Google: the object kind (loyaltyObject, ...). Apple push: just "apns" (the path holds the device's push token).
    const kind = u.hostname.endsWith('push.apple.com') ? 'apns'
      : u.hostname.startsWith('oauth2') ? 'token'
        : /^[A-Za-z]+$/.test(u.pathname.split('/')[3] || '') ? u.pathname.split('/')[3] : 'other';
    return time(`google.${(init.method || 'GET').toUpperCase()}.${kind}`, () => f(url, init));
  };
  const total = () => Date.now() - t0;
  const header = () => [...steps.map(([n, ms], i) => `${i}-${n.replace(/[^\w.-]/g, '_')};dur=${ms}`), `total;dur=${total()}`].join(', ');
  return { time, wrapStore, wrapFetch, steps, total, header };
}

const MAX_BODY = 300 * 1024;

/**
 * Free plan use: Worker requests and tap doorbell (Durable Object) requests, counted in memory and added to
 * today's counters in batches (every 20 requests, or after a minute), so counting costs about one write per 20.
 * A batch is lost if Cloudflare stops this instance first, so the counts run slightly low. Never counts who asked.
 */
const usage = { worker: 0, bell: 0, since: Date.now() };
export function resetUsageCounter() { usage.worker = 0; usage.bell = 0; usage.since = Date.now(); }
function countUsage(env, defer, { worker = 0, bell = 0 }) {
  usage.worker += worker;
  usage.bell += bell;
  if (!env.DB || (usage.worker + usage.bell < 20 && Date.now() - usage.since < 60000)) return;
  const now = Date.now();
  const write = D1Store(env.DB).addUsage(usageDay(now), usage.worker, usage.bell, now + 3 * 24 * 3600 * 1000);
  resetUsageCounter();
  if (defer) defer(write); else write.catch(() => {});
}

// Static pictures for Apple passes (logo, stamp grids), read from the site's own files, kept per instance.
const assetCache = new Map();
async function assetBytes(env, path) {
  if (assetCache.has(path)) return assetCache.get(path);
  const res = await env.ASSETS.fetch(new Request(`https://assets.local${path}`));
  if (!res.ok) throw new Error(`asset ${path} ${res.status}`);
  const bytes = new Uint8Array(await res.arrayBuffer());
  if (assetCache.size < 200) assetCache.set(path, bytes);
  return bytes;
}

const logTiming = (timer, fields) => console.log(JSON.stringify({ ...fields, totalMs: timer.total(), steps: timer.steps.map(([n, ms]) => `${n} ${ms}`) })); // room for a logo (at most 200 KB, sent as base64)

/** Premium: the token in a customer's "Your details" link, HMAC of the pass ID. Off without CUSTOMER_LINK_SECRET. */
const tokenKeys = new Map();
function customerTokenFn(env) {
  const secret = env.CUSTOMER_LINK_SECRET;
  if (!secret) return undefined;
  if (!tokenKeys.has(secret)) {
    tokenKeys.set(secret, crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']));
  }
  return async (passId) => {
    const sig = await crypto.subtle.sign('HMAC', await tokenKeys.get(secret), new TextEncoder().encode(`me:${passId}`));
    return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, '0')).join('').slice(0, 40);
  };
}

/** Tap to stamp: HMAC with TAP_COOKIE_SECRET (kept apart from the "Your details" secret). Off without it. */
function tapSignFn(env) {
  const secret = env.TAP_COOKIE_SECRET;
  if (!secret) return undefined;
  const key = `tap|${secret}`;
  if (!tokenKeys.has(key)) {
    tokenKeys.set(key, crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']));
  }
  return async (text) => {
    const sig = await crypto.subtle.sign('HMAC', await tokenKeys.get(key), new TextEncoder().encode(text));
    return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, '0')).join('').slice(0, 40);
  };
}

/** This request's tap cookies only ({tap_<café>: value}); nothing else is read. */
function tapCookies(req) {
  const out = {};
  for (const part of (req.headers.get('Cookie') || '').split(';')) {
    const i = part.indexOf('=');
    const name = part.slice(0, i).trim();
    if (i > 0 && /^tap_[a-z0-9-]{2,40}$/.test(name)) out[name] = part.slice(i + 1).trim();
  }
  return out;
}

// Up to 400 days (the longest Chrome keeps a cookie), sent only to /api.
const TAP_COOKIE_ATTRS = 'Max-Age=34560000; Path=/api; Secure; HttpOnly; SameSite=Lax';

export function makeDeps(env, overrides = {}, publicBase = '', timer = null) {
  const pages = (env.PAGES_BASE || '').replace(/\/$/, '');
  const raw = D1Store(env.DB);
  const store = timer ? timer.wrapStore(raw) : raw;
  const timedFetch = timer ? timer.wrapFetch(fetch) : fetch;
  return {
    store,
    // iPhone passes: on only when every Apple setting is present (see docs/apple-wallet-setup.md).
    apple: overrides.apple !== undefined ? overrides.apple : appleConfigured(env) ? AppleWalletProvider({
      passTypeId: env.APPLE_PASS_TYPE_ID,
      teamId: env.APPLE_TEAM_ID,
      passCertPem: env.APPLE_PASS_CERT,
      passKeyPem: env.APPLE_PASS_KEY,
      apnsKeyPem: env.APPLE_APNS_KEY,
      apnsKeyId: env.APPLE_APNS_KEY_ID,
      authSecret: env.APPLE_AUTH_SECRET,
      publicBase: pages || publicBase,
      store,
      assets: (path) => assetBytes(env, path),
      fetchFn: timedFetch,
    }) : null,
    wallet: overrides.wallet || GoogleWalletProvider({
      issuerId: env.ISSUER_ID,
      saKeyJson: env.SA_KEY_JSON,
      logoUrl: env.LOGO_URL || `${pages}/assets/default-logo.png`,
      gridBaseUrl: pages ? `${pages}/assets/grid` : null,
      fetchFn: timedFetch,
    }),
    customerToken: customerTokenFn(env),
    tapSign: tapSignFn(env),
    now: () => Date.now(),
    newId: () => base32Encode(randomBytes(16)),
    newSecret: () => base32Encode(randomBytes(20)),
    sha256Hex,
    verifyIdToken: (token, nonce) => verifyGoogleIdToken(token, nonce, { clientId: env.GOOGLE_CLIENT_ID }),
    config: { publicBase, applePassTypeId: env.APPLE_PASS_TYPE_ID, adminEmails: (env.ADMIN_EMAILS || '').split(',').map((e) => e.trim().toLowerCase()).filter(Boolean) },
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

export default {
  async fetch(req, env, ctx, overrides) {
    const url = new URL(req.url);
    let deps;
    const timer = env.TIMING === '1' ? makeTimer() : null;
    const cold = !warm; warm = true;
    try {
      deps = makeDeps(env, overrides, url.origin, timer);
      // Bookkeeping that the reply does not need (the stored answer for retries) finishes after it is sent.
      if (ctx?.waitUntil && !deps.defer) deps.defer = (p) => ctx.waitUntil(Promise.resolve(p).catch((e) => console.error('deferred write failed', String(e?.message || e))));
      countUsage(env, deps.defer, { worker: 1, bell: url.pathname === '/api/bell' ? 1 : 0 });

      // Café logos for Google Wallet and the pages. Versioned links, so they can be cached for long.
      const logo = url.pathname.match(/^\/logo\/([a-z0-9-]{2,40})\.png$/);
      if (logo && req.method === 'GET') {
        const bytes = await deps.store.getLogo(logo[1]);
        if (!bytes) return new Response('not found', { status: 404 });
        const type = bytes[0] === 0xff ? 'image/jpeg' : 'image/png';
        return new Response(bytes, { headers: { 'Content-Type': type, 'Cache-Control': 'public, max-age=31536000, immutable', 'Access-Control-Allow-Origin': '*' } });
      }

      // Tap to stamp: the stamp page listens here (WebSocket) for taps, with a ticket from 'taprequests'.
      if (url.pathname === '/api/bell' && req.method === 'GET') {
        const cafeId = await checkBellTicket(url.searchParams.get('t'), deps);
        if (!cafeId || !env.TAP_BELL) return new Response('Not found', { status: 404 });
        if (req.headers.get('Upgrade') !== 'websocket') return new Response('expected a websocket', { status: 426 });
        return env.TAP_BELL.get(env.TAP_BELL.idFromName(cafeId)).fetch(req);
      }

      // Apple Wallet's web service for iPhone passes.
      if (url.pathname.startsWith('/apple/')) {
        const { name, response } = await appleService(req, url, deps);
        if (timer) logTiming(timer, { timing: name, status: response.status, edge: req.cf?.colo || '?', cold });
        return response;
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
      deps.cookies = tapCookies(req);
      if (!deps.ring && env.TAP_BELL) {
        deps.ring = (cafeId) => {
          countUsage(env, deps.defer, { bell: 1 });
          const ring = env.TAP_BELL.get(env.TAP_BELL.idFromName(cafeId)).fetch('https://bell/ring', { method: 'POST' });
          if (deps.defer) deps.defer(ring);
        };
      }
      const { _cookie: cookie, ...answer } = await handleRequest(body, deps);
      if (cookie) headers['Set-Cookie'] = `${cookie.name}=${cookie.value}; ${TAP_COOKIE_ATTRS}`;
      if (timer) {
        const action = /^[a-z]{1,20}$/.test(String(body.action)) ? body.action : 'other';
        const extra = action === 'stamp' ? { stamps: Number.isInteger(body.stamps) ? body.stamps : 1, save: body.reward === 'save' } : {};
        logTiming(timer, { timing: action, ...extra, result: answer.ok ? 'ok' : String(answer.error), edge: req.cf?.colo || '?', cold });
        headers['Server-Timing'] = timer.header();
        headers['Access-Control-Expose-Headers'] = 'Server-Timing';
      }
      return json(answer, headers);
    } catch (e) {
      console.error(e?.stack || String(e)); // never log request bodies
      return json({ ok: false, error: 'server_error' }, corsHeaders(req, env), 500);
    }
  },

  // Every 10 minutes: queued Premium messages. Housekeeping once an hour (the run between :10 and :19).
  async scheduled(event, env, ctx) {
    const now = event?.scheduledTime || Date.now();
    const minute = new Date(now).getUTCMinutes();
    const pages = (env.PAGES_BASE || '').replace(/\/$/, '');
    await runCron(makeDeps(env, {}, pages), now, { housekeeping: minute >= 10 && minute < 20 });
  },
};
