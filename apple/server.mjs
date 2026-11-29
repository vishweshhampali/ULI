// Apple Wallet service. Apps Script stays the only place cards live; this service only
// signs passes and speaks the protocols Apps Script can't (binary downloads, Apple's
// pass web service with headers and status codes, HTTP/2 push to APNs).
import http2 from 'node:http2';
import crypto from 'node:crypto';
import { PKPass } from 'passkit-generator';

const PASS_ID = 'apple-[0-9A-Z]{26}';
const DEVICE = '[A-Za-z0-9]{1,128}';
const PUSH_TOKEN = /^[0-9a-fA-F]{64,200}$/;

/** The per-pass token Apple sends back as "Authorization: ApplePass <token>". Derived, so nothing is stored. */
export const authToken = (passId, secret) => crypto.createHmac('sha256', secret).update(`pass:${passId}`).digest('hex');

const same = (a, b) => a.length === b.length && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));

/** cfg: {passTypeId, teamId, publicUrl, serviceSecret, certs: {wwdr, signerCert, signerKey}, icon} */
export function buildPass(view, cfg) {
  const json = {
    formatVersion: 1,
    passTypeIdentifier: cfg.passTypeId,
    teamIdentifier: cfg.teamId,
    serialNumber: view.passId,
    authenticationToken: authToken(view.passId, cfg.serviceSecret),
    webServiceURL: cfg.publicUrl,
    organizationName: view.cafeName,
    description: `${view.cafeName} stamp card`,
    logoText: view.cafeName,
    backgroundColor: 'rgb(91,58,41)',
    foregroundColor: 'rgb(255,255,255)',
    labelColor: 'rgb(255,255,255)',
    // No changeMessage: count updates stay silent, like the Google pass.
    storeCard: { primaryFields: [{ key: 'stamps', label: 'Stamps', value: `${view.count}/${view.target}` }] },
    barcodes: [{ format: 'PKBarcodeFormatQR', message: view.cardId, messageEncoding: 'iso-8859-1', altText: view.shortCode }],
  };
  return new PKPass({ 'pass.json': Buffer.from(JSON.stringify(json)), 'icon.png': cfg.icon, 'logo.png': cfg.icon }, cfg.certs).getAsBuffer();
}

/** Tells each phone to fetch its pass again. Wallet pushes use the pass certificate and an empty payload. */
export async function pushToApple(tokens, cfg) {
  if (!tokens.length) return;
  // shortcut: one APNs connection per notify; Apple prefers a kept-open one, switch if stamps reach many per second.
  const session = http2.connect('https://api.push.apple.com', { cert: cfg.certs.signerCert, key: cfg.certs.signerKey });
  session.on('error', (e) => console.error('apns', e.message));
  let statuses;
  try {
    statuses = await Promise.all(tokens.map((t) => new Promise((resolve) => {
      let status = 0;
      const req = session.request({ ':method': 'POST', ':path': `/3/device/${t}`, 'apns-topic': cfg.passTypeId });
      req.on('response', (h) => { status = h[':status']; });
      req.on('error', (e) => console.error('apns', e.message));
      req.on('close', () => resolve(status)); // one bad token must not stop the others
      req.end('{}');
    })));
  } finally {
    session.close();
  }
  // 410: that phone removed the pass and will unregister itself.
  const failed = statuses.filter((s) => s !== 200 && s !== 410);
  if (failed.length) throw new Error(`apns failed: ${failed.join(',')}`);
}

/** deps: {cfg, appsScript(body) -> json, buildPass(view) -> Buffer, push(tokens)} */
export function createHandler({ cfg, appsScript, buildPass, push }) {
  const call = (action, extra) => appsScript({ action, service: cfg.serviceSecret, ...extra });
  const passAuth = (req, passId) => same(req.headers.authorization || '', `ApplePass ${authToken(passId, cfg.serviceSecret)}`);

  const send = (res, status, body = '', headers = {}) => { res.writeHead(status, headers); res.end(body); };
  const readBody = (req) => new Promise((resolve, reject) => {
    let data = '';
    req.on('data', (c) => { data += c; if (data.length > 10_000) req.destroy(new Error('body too large')); });
    req.on('end', () => resolve(data));
    req.on('error', reject);
  });

  async function sendPass(res, passId) {
    const r = await call('applePass', { passId });
    if (!r.ok) return send(res, 404);
    send(res, 200, await buildPass(r.pass), {
      'Content-Type': 'application/vnd.apple.pkpass',
      'Last-Modified': new Date(r.pass.updatedAt).toUTCString(),
      'Cache-Control': 'no-store',
    });
  }

  async function route(req, res) {
    const url = new URL(req.url, 'http://local');
    const path = url.pathname;
    const m = req.method;
    let p;

    // The link the join page opens on an iPhone. The pass ID is 128 random bits, so it is the key.
    if (m === 'GET' && (p = path.match(new RegExp(`^/v1/download/(${PASS_ID})$`)))) return sendPass(res, p[1]);

    if ((p = path.match(new RegExp(`^/v1/devices/(${DEVICE})/registrations/([\\w.-]+)/(${PASS_ID})$`))) && p[2] === cfg.passTypeId) {
      if (!passAuth(req, p[3])) return send(res, 401);
      if (m === 'POST') {
        const { pushToken } = JSON.parse((await readBody(req)) || '{}');
        if (!PUSH_TOKEN.test(pushToken || '')) return send(res, 400);
        const r = await call('appleRegister', { device: p[1], pushToken, passId: p[3] });
        return send(res, !r.ok ? 404 : r.created ? 201 : 200);
      }
      if (m === 'DELETE') {
        await call('appleUnregister', { device: p[1], passId: p[3] });
        return send(res, 200);
      }
    }

    if (m === 'GET' && (p = path.match(new RegExp(`^/v1/devices/(${DEVICE})/registrations/([\\w.-]+)$`))) && p[2] === cfg.passTypeId) {
      const r = await call('appleSerials', { device: p[1], since: url.searchParams.get('passesUpdatedSince') || '' });
      if (!r.ok || !r.serials.length) return send(res, 204);
      return send(res, 200, JSON.stringify({ serialNumbers: r.serials, lastUpdated: r.lastUpdated }), { 'Content-Type': 'application/json' });
    }

    if (m === 'GET' && (p = path.match(new RegExp(`^/v1/passes/([\\w.-]+)/(${PASS_ID})$`))) && p[1] === cfg.passTypeId) {
      if (!passAuth(req, p[2])) return send(res, 401);
      return sendPass(res, p[2]);
    }

    if (m === 'POST' && path === '/v1/log') return send(res, 200); // device error reports: not kept

    if (m === 'POST' && path === '/internal/notify') {
      if (!same(req.headers.authorization || '', `Bearer ${cfg.serviceSecret}`)) return send(res, 401);
      const { pushTokens = [] } = JSON.parse(await readBody(req));
      await push(pushTokens.filter((t) => PUSH_TOKEN.test(t)));
      return send(res, 200);
    }

    send(res, 404);
  }

  return (req, res) => route(req, res).catch((e) => {
    console.error(e.message); // no request contents are logged
    if (!res.headersSent) send(res, 500);
  });
}
