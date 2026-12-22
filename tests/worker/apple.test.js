// Apple Wallet (iPhone passes): signed .pkpass, Apple's update web service and silent pushes.
// Uses throwaway keys made by OpenSSL for each run (never real Apple credentials), and checks the
// pass signature with OpenSSL itself.
import { describe, it, expect, beforeAll, beforeEach, afterEach } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join as pjoin } from 'node:path';
import crypto from 'node:crypto';
import worker, { makeDeps } from '../../worker/src/index.js';
import { handleRequest } from '../../worker/src/core.js';
import { crc32 } from '../../worker/src/zip.js';
import { fakeD1 } from './d1.js';

const OWNER = 'owner@example.com';
const NONCE = 'nonce123';
const TYPE = 'pass.test.comeagain';
const BASE = 'https://w.example';
const DEVICE = 'a1b2c3d4e5f6a7b8c9d0';
const PUSH = 'ab'.repeat(32);
const WEB = new URL('../../web/', import.meta.url);

let keys;
beforeAll(() => {
  const dir = mkdtempSync(pjoin(tmpdir(), 'apple-test-'));
  const f = (n) => pjoin(dir, n);
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', f('pass.key'), '-out', f('pass.pem'),
    '-days', '2', '-subj', `/CN=Pass Type ID: ${TYPE}/OU=TEAM123456`], { stdio: 'ignore' });
  execFileSync('openssl', ['genpkey', '-algorithm', 'EC', '-pkeyopt', 'ec_paramgen_curve:P-256', '-out', f('apns.p8')], { stdio: 'ignore' });
  keys = { dir, cert: readFileSync(f('pass.pem'), 'utf8'), key: readFileSync(f('pass.key'), 'utf8'), apns: readFileSync(f('apns.p8'), 'utf8') };
  return () => rmSync(dir, { recursive: true, force: true });
});

/** Reads a stored (uncompressed) zip: name -> bytes, checking each CRC. */
function unzip(bytes) {
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let end = bytes.length - 22;
  while (v.getUint32(end, true) !== 0x06054b50) end--;
  const n = v.getUint16(end + 10, true);
  let at = v.getUint32(end + 16, true);
  const out = {};
  for (let i = 0; i < n; i++) {
    const size = v.getUint32(at + 24, true);
    const nameLen = v.getUint16(at + 28, true);
    const name = new TextDecoder().decode(bytes.subarray(at + 46, at + 46 + nameLen));
    const off = v.getUint32(at + 42, true);
    const data = bytes.subarray(off + 30 + v.getUint16(off + 26, true), off + 30 + v.getUint16(off + 26, true) + size);
    expect(crc32(data)).toBe(v.getUint32(at + 16, true));
    out[name] = data;
    at += 46 + nameLen;
  }
  return out;
}

function setup({ apple = true } = {}) {
  const env = {
    DB: fakeD1(),
    ASSETS: { fetch: async (req) => {
      try { return new Response(readFileSync(new URL(new URL(req.url).pathname.slice(1), WEB))); } catch { return new Response('no', { status: 404 }); }
    } },
    ...(apple ? {
      APPLE_PASS_TYPE_ID: TYPE, APPLE_TEAM_ID: 'TEAM123456', APPLE_PASS_CERT: keys.cert, APPLE_PASS_KEY: keys.key,
      APPLE_APNS_KEY: keys.apns, APPLE_APNS_KEY_ID: 'KEYID12345', APPLE_AUTH_SECRET: 'test-auth-secret', PAGES_BASE: BASE, CUSTOMER_LINK_SECRET: 'test-link-secret',
    } : {}),
  };
  const clock = { t: Date.parse('2026-12-12T09:00:00Z') };
  const google = { calls: [] };
  for (const n of ['setupCafe', 'createSaveLink', 'updateCount', 'markRedeemed']) {
    google[n] = async (...a) => { google.calls.push(n); return n === 'createSaveLink' ? 'https://pay.google.com/x' : undefined; };
  }
  const overrides = {
    wallet: google,
    now: () => clock.t,
    verifyIdToken: async (t, nonce) => (t.startsWith('good:') && nonce === NONCE ? t.slice(5) : null),
  };
  const call = (body) => handleRequest(body, makeDeps(env, overrides, BASE));
  const http = (path, init = {}) => worker.fetch(new Request(`${BASE}${path}`, init), env, {}, overrides);
  return { env, clock, google, call, http, rows: (sql) => env.DB.raw.prepare(sql).all() };
}

// APNs stand-in: records pushes; `apns.status` sets the answer.
let apns;
const realFetch = globalThis.fetch;
beforeEach(() => {
  apns = { pushes: [], status: 200, reason: '' };
  globalThis.fetch = async (url, init) => {
    if (String(url).startsWith('https://api.push.apple.com/')) {
      apns.pushes.push({ url: String(url), headers: init.headers, body: init.body });
      return new Response(apns.status === 200 ? '' : JSON.stringify({ reason: apns.reason }), { status: apns.status });
    }
    throw new Error(`unexpected fetch ${url}`);
  };
});
afterEach(() => { globalThis.fetch = realFetch; });

async function iphoneCard(s, target = 3) {
  const cafe = await s.call({ action: 'signup', idToken: `good:${OWNER}`, nonce: NONCE, name: 'Bean Bar', target });
  const { session } = await s.call({ action: 'login', idToken: `good:${OWNER}`, nonce: NONCE });
  const joined = await s.call({ action: 'join', cafe: cafe.cafe.id, wallet: 'apple' });
  const link = new URL(joined.link);
  const passId = link.pathname.match(/\/apple\/pass\/([0-9A-Z]{26})\.pkpass$/)[1];
  const token = link.searchParams.get('t');
  const cardId = s.rows('SELECT card_id FROM cards WHERE redeemed = 0')[0].card_id;
  const stamp = (stamps = 1, extra = {}) => s.call({ action: 'stamp', cafe: cafe.cafe.id, session, card: cardId, stamps, req: crypto.randomBytes(8).toString('hex'), ...extra });
  return { cafe: cafe.cafe, session, joined, link, passId, token, cardId, stamp, auth: { Authorization: `ApplePass ${token}` } };
}
const register = (s, c, device = DEVICE, push = PUSH) => s.http(`/apple/v1/devices/${device}/registrations/${TYPE}/${c.passId}`, {
  method: 'POST', headers: { ...c.auth, 'Content-Type': 'application/json' }, body: JSON.stringify({ pushToken: push }) });

describe('Apple Wallet: switched off without settings', () => {
  it('no Apple settings: cafeinfo says so, apple joins are refused, the web service is not there', async () => {
    const s = setup({ apple: false });
    const cafe = await s.call({ action: 'signup', idToken: `good:${OWNER}`, nonce: NONCE, name: 'Bean Bar', target: 3 });
    expect((await s.call({ action: 'cafeinfo', cafe: cafe.cafe.id })).apple).toBe(false);
    expect(await s.call({ action: 'join', cafe: cafe.cafe.id, wallet: 'apple' })).toEqual({ ok: false, error: 'no_apple' });
    expect(s.rows('SELECT * FROM cards')).toHaveLength(0);
    expect((await s.http(`/apple/v1/passes/${TYPE}/ABCDEFGHJKMNPQRSTVWXYZ0123`)).status).toBe(404);
  });
});

describe('Apple Wallet: the pass', () => {
  it('join gives a download link; the .pkpass is a signed, valid pass for this card', async () => {
    const s = setup();
    expect((await s.call({ action: 'cafeinfo', cafe: 'nope' })).ok).toBe(false);
    const c = await iphoneCard(s);
    expect((await s.call({ action: 'cafeinfo', cafe: c.cafe.id })).apple).toBe(true);
    expect(c.link.origin).toBe(BASE);
    expect(s.rows('SELECT wallet FROM cards')).toEqual([{ wallet: 'apple' }]);
    expect(s.rows('SELECT pass_id, cafe_id FROM apple_passes')).toEqual([{ pass_id: c.passId, cafe_id: c.cafe.id }]);
    expect(s.google.calls).toEqual(['setupCafe']); // Google is not asked to make a pass

    const res = await s.http(c.link.pathname + c.link.search);
    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Type')).toBe('application/vnd.apple.pkpass');
    const files = unzip(new Uint8Array(await res.arrayBuffer()));
    expect(Object.keys(files).sort()).toEqual(['icon.png', 'icon@2x.png', 'logo.png', 'logo@2x.png', 'manifest.json', 'pass.json', 'signature', 'strip.png', 'strip@2x.png', 'strip@3x.png']);

    const pass = JSON.parse(new TextDecoder().decode(files['pass.json']));
    expect(pass).toMatchObject({
      formatVersion: 1, passTypeIdentifier: TYPE, teamIdentifier: 'TEAM123456', serialNumber: c.passId,
      webServiceURL: `${BASE}/apple`, authenticationToken: c.token, organizationName: 'Bean Bar', sharingProhibited: true,
    });
    expect(pass.barcodes[0]).toMatchObject({ format: 'PKBarcodeFormatQR', message: c.cardId, altText: `${c.cardId.slice(0, 4)}-${c.cardId.slice(4, 8)}` });
    expect(pass.storeCard.headerFields[0]).toMatchObject({ label: 'Stamps', value: '0 / 3' });
    expect(pass.storeCard.secondaryFields).toEqual([{ key: 'reward', label: '3 more stamps for', value: 'A free treat' }]);
    expect(JSON.stringify(pass)).not.toContain('changeMessage'); // updates never notify
    // iPhone strip: transparent, white circles on the default dark coffee colour.
    expect(files['strip.png']).toEqual(new Uint8Array(readFileSync(new URL('assets/apple-grid/light/3-0.png', WEB))));

    // The manifest lists every file's SHA-1, and the signature over it verifies with OpenSSL.
    const manifest = JSON.parse(new TextDecoder().decode(files['manifest.json']));
    for (const [name, sha1] of Object.entries(manifest)) expect(crypto.createHash('sha1').update(files[name]).digest('hex')).toBe(sha1);
    expect(Object.keys(manifest)).not.toContain('signature');
    const f = (n) => pjoin(keys.dir, n);
    writeFileSync(f('manifest.json'), files['manifest.json']);
    writeFileSync(f('signature'), files.signature);
    execFileSync('openssl', ['smime', '-verify', '-binary', '-inform', 'DER', '-in', f('signature'), '-content', f('manifest.json'),
      '-noverify', '-out', f('verified.out')], { stdio: 'pipe' });
    // ...and it carries the signer certificate plus Apple's WWDR G4 intermediate.
    const certs = execFileSync('openssl', ['pkcs7', '-inform', 'DER', '-in', f('signature'), '-print_certs', '-noout'], { encoding: 'utf8' });
    expect(certs).toContain(`Pass Type ID: ${TYPE}`);
    expect(certs).toContain('Apple Worldwide Developer Relations Certification Authority');
  });

  it('the download needs the pass token', async () => {
    const s = setup();
    const c = await iphoneCard(s);
    expect((await s.http(`/apple/pass/${c.passId}.pkpass?t=wrong`)).status).toBe(401);
    expect((await s.http(`/apple/pass/${c.passId}.pkpass`)).status).toBe(401);
    expect((await s.http(`/apple/v1/passes/${TYPE}/${c.passId}`)).status).toBe(401);
    expect((await s.http(`/apple/v1/passes/pass.other.type/${c.passId}`, { headers: c.auth })).status).toBe(401);
  });
});

describe('Apple Wallet: updates', () => {
  it('register, stamp, silent push, the iPhone asks what changed and gets the new pass', async () => {
    const s = setup();
    const c = await iphoneCard(s);
    expect((await register(s, c)).status).toBe(201);
    expect((await register(s, c)).status).toBe(200); // already registered
    expect(s.rows('SELECT device_id, pass_id, push_token FROM apple_devices')).toEqual([{ device_id: DEVICE, pass_id: c.passId, push_token: PUSH }]);

    s.clock.t += 120000;
    const r = await c.stamp(2);
    expect(r).toMatchObject({ ok: true, walletSynced: true, card: { count: 2 } });
    expect(s.google.calls).toEqual(['setupCafe']);
    expect(apns.pushes).toHaveLength(1);
    const push = apns.pushes[0];
    expect(push.url).toBe(`https://api.push.apple.com/3/device/${PUSH}`);
    expect(push.body).toBe('{}');
    expect(push.headers).toMatchObject({ 'apns-topic': TYPE, 'apns-push-type': 'background' });
    // The push is signed with the APNs key (ES256 JWT: key ID, team ID).
    const [h, b, sig] = push.headers.authorization.replace('bearer ', '').split('.');
    expect(JSON.parse(Buffer.from(h, 'base64url'))).toEqual({ alg: 'ES256', kid: 'KEYID12345' });
    expect(JSON.parse(Buffer.from(b, 'base64url')).iss).toBe('TEAM123456');
    const pub = crypto.createPublicKey(keys.apns);
    expect(crypto.verify('sha256', Buffer.from(`${h}.${b}`), { key: pub, dsaEncoding: 'ieee-p1363' }, Buffer.from(sig, 'base64url'))).toBe(true);

    const changed = await s.http(`/apple/v1/devices/${DEVICE}/registrations/${TYPE}?passesUpdatedSince=0`);
    expect(changed.status).toBe(200);
    const list = await changed.json();
    expect(list.serialNumbers).toEqual([c.passId]);
    expect((await s.http(`/apple/v1/devices/${DEVICE}/registrations/${TYPE}?passesUpdatedSince=${list.lastUpdated}`)).status).toBe(204);

    const latest = await s.http(`/apple/v1/passes/${TYPE}/${c.passId}`, { headers: c.auth });
    expect(latest.status).toBe(200);
    const pass = JSON.parse(new TextDecoder().decode(unzip(new Uint8Array(await latest.arrayBuffer()))['pass.json']));
    expect(pass.storeCard.headerFields[0].value).toBe('2 / 3');
  });

  it('a full card with the reward saved: the pass gets the new card (new QR) and shows the saved reward', async () => {
    const s = setup();
    const c = await iphoneCard(s);
    await register(s, c);
    s.clock.t += 120000;
    await c.stamp(2);
    s.clock.t += 120000;
    const r = await c.stamp(3, { reward: 'save' }); // 2/3 + 3: card done, reward saved, 2 carried
    expect(r).toMatchObject({ ok: true, rewardSaved: true, carried: 2, card: { count: 2 }, walletSynced: true });
    expect(apns.pushes).toHaveLength(2);
    const fresh = s.rows('SELECT card_id, wallet FROM cards WHERE redeemed = 0')[0];
    expect(fresh.wallet).toBe('apple'); // the fresh card stays an iPhone card
    const latest = await s.http(`/apple/v1/passes/${TYPE}/${c.passId}`, { headers: c.auth });
    const pass = JSON.parse(new TextDecoder().decode(unzip(new Uint8Array(await latest.arrayBuffer()))['pass.json']));
    expect(pass.barcodes[0].message).toBe(fresh.card_id);
    expect(pass.storeCard.secondaryFields).toEqual([
      { key: 'reward', label: '1 more stamp for', value: 'A free treat' },
      { key: 'saved', label: 'Saved reward', value: expect.stringMatching(/^Use by \d+ \w+$/) },
    ]);
    expect(pass.storeCard.headerFields[0].value).toBe('2 / 3');
  });

  it('Apple says the token is gone: the registration is deleted; other push errors flag the update as not synced', async () => {
    const s = setup();
    const c = await iphoneCard(s);
    await register(s, c);
    apns.status = 410; apns.reason = 'Unregistered';
    s.clock.t += 120000;
    expect((await c.stamp()).walletSynced).toBe(true);
    expect(s.rows('SELECT * FROM apple_devices')).toHaveLength(0);

    await register(s, c);
    apns.status = 403; apns.reason = 'InvalidProviderToken';
    s.clock.t += 120000;
    expect((await c.stamp()).walletSynced).toBe(false);
    expect(s.rows('SELECT * FROM apple_devices')).toHaveLength(1);
  });

  it('a stamp with no registered iPhone sends no push', async () => {
    const s = setup();
    const c = await iphoneCard(s);
    s.clock.t += 120000;
    expect((await c.stamp()).walletSynced).toBe(true);
    expect(apns.pushes).toHaveLength(0);
  });

  it('registration checks: token, push token format, pass type; removing the pass from Wallet unregisters', async () => {
    const s = setup();
    const c = await iphoneCard(s);
    const bad = await s.http(`/apple/v1/devices/${DEVICE}/registrations/${TYPE}/${c.passId}`, {
      method: 'POST', headers: { Authorization: 'ApplePass nope' }, body: JSON.stringify({ pushToken: PUSH }) });
    expect(bad.status).toBe(401);
    expect((await register(s, c, DEVICE, 'not hex!')).status).toBe(400);
    expect((await s.http(`/apple/v1/devices/${DEVICE}/registrations/pass.other/${c.passId}`, { method: 'POST', headers: c.auth, body: '{}' })).status).toBe(404);
    expect((await register(s, c)).status).toBe(201);
    const del = await s.http(`/apple/v1/devices/${DEVICE}/registrations/${TYPE}/${c.passId}`, { method: 'DELETE', headers: c.auth });
    expect(del.status).toBe(200);
    expect(s.rows('SELECT * FROM apple_devices')).toHaveLength(0);
    expect((await s.http('/apple/v1/log', { method: 'POST', body: '{"logs":["x"]}' })).status).toBe(200);
  });

  it('the owner removes the card or closes the café: the Apple rows go too', async () => {
    const s = setup();
    const c = await iphoneCard(s);
    await register(s, c);
    expect((await s.call({ action: 'removecard', cafe: c.cafe.id, session: c.session, code: c.cardId })).ok).toBe(true);
    expect(s.rows('SELECT * FROM apple_devices')).toHaveLength(0);
    expect(s.rows('SELECT * FROM apple_passes')).toHaveLength(0);

    const joined = await s.call({ action: 'join', cafe: c.cafe.id, wallet: 'apple' });
    const passId = new URL(joined.link).pathname.match(/([0-9A-Z]{26})\.pkpass$/)[1];
    await register(s, { passId, auth: { Authorization: `ApplePass ${new URL(joined.link).searchParams.get('t')}` } });
    expect(s.rows('SELECT * FROM apple_devices')).toHaveLength(1);
    expect((await s.call({ action: 'closecafe', cafe: c.cafe.id, session: c.session, confirmName: 'Bean Bar' })).ok).toBe(true);
    expect(s.rows('SELECT * FROM apple_devices')).toHaveLength(0);
    expect(s.rows('SELECT * FROM apple_passes')).toHaveLength(0);
  });

  it('a design change marks every iPhone pass of the café as changed', async () => {
    const s = setup();
    const c = await iphoneCard(s);
    await register(s, c);
    const before = (await (await s.http(`/apple/v1/devices/${DEVICE}/registrations/${TYPE}`)).json()).lastUpdated;
    s.clock.t += 5000;
    const upd = await s.call({ action: 'updatecafe', cafe: c.cafe.id, session: c.session, name: 'Bean Bar', target: 3, color: '#1d4e89' });
    expect(upd.ok).toBe(true);
    const list = await (await s.http(`/apple/v1/devices/${DEVICE}/registrations/${TYPE}?passesUpdatedSince=${before}`)).json();
    expect(list.serialNumbers).toEqual([c.passId]);
    const pass = JSON.parse(new TextDecoder().decode(unzip(new Uint8Array(await (await s.http(`/apple/v1/passes/${TYPE}/${c.passId}`, { headers: c.auth })).arrayBuffer()))['pass.json']));
    expect(pass.backgroundColor).toBe('rgb(29, 78, 137)');
  });

  it('a light café colour gets dark circles on the strip', async () => {
    const s = setup();
    const c = await iphoneCard(s);
    await s.call({ action: 'updatecafe', cafe: c.cafe.id, session: c.session, name: 'Bean Bar', target: 3, color: '#f3d9b1' });
    const files = unzip(new Uint8Array(await (await s.http(`/apple/v1/passes/${TYPE}/${c.passId}`, { headers: c.auth })).arrayBuffer()));
    expect(files['strip@3x.png']).toEqual(new Uint8Array(readFileSync(new URL('assets/apple-grid/dark/3-0.png', WEB))));
    expect(JSON.parse(new TextDecoder().decode(files['pass.json'])).foregroundColor).toBe('rgb(26, 26, 26)');
  });
});

describe('Apple Wallet: Premium', () => {
  const passJsonOf = async (s, c) => JSON.parse(new TextDecoder().decode(unzip(new Uint8Array(
    await (await s.http(`/apple/v1/passes/${TYPE}/${c.passId}`, { headers: c.auth })).arrayBuffer()))['pass.json']));

  it('the pass links to "Your details"; an offer shows on the back with a notification, only for customers who asked', async () => {
    const s = setup();
    const cafe = await s.call({ action: 'signup', idToken: `good:${OWNER}`, nonce: NONCE, name: 'Bean Bar', target: 3 });
    const { session } = await s.call({ action: 'login', idToken: `good:${OWNER}`, nonce: NONCE });
    expect((await s.call({ action: 'setplan', session, cafe: cafe.cafe.id, plan: 'premium' })).ok).toBe(true);
    const joinIphone = async (consent) => {
      const joined = await s.call({ action: 'join', cafe: cafe.cafe.id, wallet: 'apple', ...(consent ? { consent } : {}) });
      const link = new URL(joined.link);
      const passId = link.pathname.match(/([0-9A-Z]{26})\.pkpass$/)[1];
      return { passId, auth: { Authorization: `ApplePass ${link.searchParams.get('t')}` } };
    };
    const fan = await joinIphone({ marketing: true, name: 'Ana', email: 'ana@example.com' });
    const quiet = await joinIphone({ visits: true });
    await register(s, fan);
    await register(s, quiet, 'f0e1d2c3b4a5f0e1d2c3', 'cd'.repeat(32));

    let pass = await passJsonOf(s, fan);
    const back = Object.fromEntries(pass.storeCard.backFields.map((f) => [f.key, f]));
    expect(back.me.value).toMatch(new RegExp(`^${BASE}/me\\.html#p=${fan.passId}&t=[0-9a-f]{40}$`));
    expect(back.privacy.value).toContain('details you chose to share');
    expect(back.offer).toBeUndefined();

    expect(await s.call({ action: 'sendmessage', session, cafe: cafe.cafe.id, header: 'Friday', body: 'Double stamps all day' }))
      .toEqual({ ok: true, total: 1 });
    expect(apns.pushes).toHaveLength(1); // only the customer who asked for offers
    expect(apns.pushes[0].url).toContain(PUSH);
    pass = await passJsonOf(s, fan);
    expect(pass.storeCard.backFields[0]).toEqual({ key: 'offer', label: 'Friday', value: 'Double stamps all day', changeMessage: '%@' });
    expect(JSON.stringify(await passJsonOf(s, quiet))).not.toContain('changeMessage');

    // Offers turned off on the customer's page: the offer no longer shows.
    const t = new URL(back.me.value).hash.match(/t=([0-9a-f]+)/)[1];
    expect((await s.call({ action: 'updatemydata', pass: fan.passId, t, consent: { marketing: false, name: 'Ana' } })).ok).toBe(true);
    expect(JSON.stringify(await passJsonOf(s, fan))).not.toContain('changeMessage');
    expect(apns.pushes).toHaveLength(2); // the iPhone was told to fetch the pass again
  });
});
