/**
 * Apple Wallet's web service for iPhone passes (Apple's "Adding a Web Service to Update Passes"):
 *   GET    /apple/pass/<passId>.pkpass?t=<token>                         first download, from the join page
 *   POST   /apple/v1/devices/<device>/registrations/<passType>/<serial>   an iPhone wants updates (push token)
 *   GET    /apple/v1/devices/<device>/registrations/<passType>?passesUpdatedSince=<tag>
 *   DELETE /apple/v1/devices/<device>/registrations/<passType>/<serial>   the pass was removed from Wallet
 *   GET    /apple/v1/passes/<passType>/<serial>                           the latest version of a pass
 *   POST   /apple/v1/log                                                  Wallet's error reports (ignored)
 * Requests about a pass carry "Authorization: ApplePass <token>", the pass's own secret.
 * Returns {name, response}: name is a route label for the timing log (never IDs).
 */
import { branded, premiumOn, meUrlOf, tapUrlOf } from './core.js';

const PASS_RE = /^[0-9A-Z]{26}$/;
const DEVICE_RE = /^[A-Za-z0-9]{1,128}$/;
const PUSH_RE = /^[A-Fa-f0-9]{16,200}$/;
const MAX_BODY = 4096;

const empty = (status) => new Response(null, { status });
const jsonRes = (data, status = 200) => new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json' } });

async function pkpass(passId, deps) {
  const found = await deps.store.applePass(passId);
  if (!found) return null;
  const cafe = await deps.store.getCafe(found.card.cafeId);
  if (!cafe) return null;
  const [saved, logo] = await Promise.all([
    deps.store.savedOfPass(passId, deps.now()),
    cafe.logoVersion > 0 ? deps.store.getLogo(cafe.id) : null,
  ]);
  const logoPng = logo && logo[0] === 0x89 ? logo : null; // Apple takes PNG only; JPEG logos fall back to ours
  // Premium (or details still kept): the "Your details" link, and the latest offer if the customer wants offers.
  const meUrl = premiumOn(cafe, deps.now()) || found.customer ? await meUrlOf(passId, deps) : null;
  const tapUrl = await tapUrlOf(cafe, passId, deps);
  const card = { ...found.card, ...(meUrl ? { meUrl } : {}), ...(tapUrl ? { tapUrl } : {}), shared: found.customer, message: found.message };
  const bytes = await deps.apple.passFile({ card, cafe: branded(cafe, deps), saved, logoPng });
  return new Response(bytes, {
    headers: {
      'Content-Type': 'application/vnd.apple.pkpass',
      'Content-Disposition': `attachment; filename="${cafe.id}.pkpass"`,
      'Last-Modified': new Date(found.updatedAt).toUTCString(),
      'Cache-Control': 'no-store',
    },
  });
}

async function readBody(req) {
  const text = await req.text();
  if (text.length > MAX_BODY) return null;
  try { return JSON.parse(text); } catch { return null; }
}

export async function appleService(req, url, deps) {
  const apple = deps.apple;
  if (!apple) return { name: 'apple.off', response: empty(404) };
  const p = url.pathname.split('/').filter(Boolean); // ['apple', ...]
  const m = req.method;

  // First download: the join page links here with the pass's token.
  if (m === 'GET' && p.length === 3 && p[1] === 'pass') {
    const passId = p[2].replace(/\.pkpass$/, '');
    if (!PASS_RE.test(passId) || !(await apple.checkAuth(url.searchParams.get('t'), passId))) return { name: 'apple.download', response: empty(401) };
    return { name: 'apple.download', response: (await pkpass(passId, deps)) || empty(404) };
  }

  if (p[1] !== 'v1') return { name: 'apple.other', response: empty(404) };
  if (m === 'POST' && p[2] === 'log' && p.length === 3) return { name: 'apple.log', response: empty(200) };

  const typeOk = (t) => t === deps.config.applePassTypeId;

  // /apple/v1/passes/<type>/<serial>
  if (m === 'GET' && p[2] === 'passes' && p.length === 5) {
    const [, , , type, serial] = p;
    if (!typeOk(type) || !PASS_RE.test(serial) || !(await apple.checkAuth(req.headers.get('Authorization'), serial))) {
      return { name: 'apple.pass', response: empty(401) };
    }
    return { name: 'apple.pass', response: (await pkpass(serial, deps)) || empty(404) };
  }

  if (p[2] !== 'devices' || p[4] !== 'registrations' || !DEVICE_RE.test(p[3] || '') || !typeOk(p[5])) {
    return { name: 'apple.other', response: empty(404) };
  }
  const device = p[3];

  // Which of this device's passes changed since the tag Apple got from us last time.
  if (m === 'GET' && p.length === 6) {
    const since = Number(url.searchParams.get('passesUpdatedSince')) || 0;
    const rows = await deps.store.applePassesUpdatedSince(device, since);
    if (!rows.length) return { name: 'apple.changed', response: empty(204) };
    return { name: 'apple.changed', response: jsonRes({
      serialNumbers: rows.map((r) => r.passId),
      lastUpdated: String(Math.max(...rows.map((r) => r.updatedAt))),
    }) };
  }

  if (p.length !== 7 || !PASS_RE.test(p[6])) return { name: 'apple.other', response: empty(404) };
  const serial = p[6];
  if (!(await apple.checkAuth(req.headers.get('Authorization'), serial))) return { name: 'apple.auth', response: empty(401) };

  if (m === 'POST') {
    const body = await readBody(req);
    if (!body || !PUSH_RE.test(String(body.pushToken || ''))) return { name: 'apple.register', response: empty(400) };
    const r = await deps.store.registerAppleDevice(device, serial, body.pushToken, deps.now());
    return { name: 'apple.register', response: empty(r === 'new' ? 201 : r === 'existing' ? 200 : 404) };
  }
  if (m === 'DELETE') {
    await deps.store.unregisterAppleDevice(device, serial);
    return { name: 'apple.unregister', response: empty(200) };
  }
  return { name: 'apple.other', response: empty(405) };
}
