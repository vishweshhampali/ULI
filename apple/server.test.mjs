import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import forge from 'node-forge';
import { createHandler, buildPass, authToken } from './server.mjs';

const PASS = 'apple-7K3QW9XBDFGHJKMNPQRSTVWXYZ';
const TYPE = 'pass.test.stamp';

/** A throwaway CA (stands in for Apple WWDR) and a pass certificate signed by it. */
function testCerts() {
  const make = (subject, issuer, signKey, pub, ca) => {
    const c = forge.pki.createCertificate();
    c.publicKey = pub;
    c.serialNumber = crypto.randomBytes(8).toString('hex');
    c.validity.notBefore = new Date(Date.now() - 86_400_000);
    c.validity.notAfter = new Date(Date.now() + 86_400_000);
    c.setSubject([{ name: 'commonName', value: subject }]);
    c.setIssuer([{ name: 'commonName', value: issuer }]);
    c.setExtensions([{ name: 'basicConstraints', cA: ca }]);
    c.sign(signKey, forge.md.sha256.create());
    return forge.pki.certificateToPem(c);
  };
  const ca = forge.pki.rsa.generateKeyPair(2048);
  const signer = forge.pki.rsa.generateKeyPair(2048);
  return {
    wwdr: make('Test WWDR', 'Test WWDR', ca.privateKey, ca.publicKey, true),
    signerCert: make(`Pass Type ID: ${TYPE}`, 'Test WWDR', ca.privateKey, signer.publicKey, false),
    signerKey: forge.pki.privateKeyToPem(signer.privateKey),
  };
}

/** passkit-generator stores files uncompressed, so reading local file headers is enough. */
function unzip(buf) {
  const files = {};
  for (let i = 0; buf.readUInt32LE(i) === 0x04034b50;) {
    const size = buf.readUInt32LE(i + 18);
    const nameLen = buf.readUInt16LE(i + 26);
    const extra = buf.readUInt16LE(i + 28);
    const start = i + 30 + nameLen + extra;
    files[buf.toString('utf8', i + 30, i + 30 + nameLen)] = buf.subarray(start, start + size);
    i = start + size;
  }
  return files;
}

const ICON = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
const VIEW = { passId: PASS, cardId: '7K3QW9XBDFGHJKMNPQRSTVWXYZ', shortCode: '7K3Q-W9XB', count: 2, target: 9, cafeName: 'Corner Cafe', updatedAt: Date.parse('2026-11-28T09:00:00Z') };

test('builds a signed pass whose signature verifies against the certificate chain', () => {
  const certs = testCerts();
  const cfg = { passTypeId: TYPE, teamId: 'TEAM123456', publicUrl: 'https://apple.example', serviceSecret: 's3cret', certs, icon: ICON };
  const files = unzip(buildPass(VIEW, cfg));

  assert.deepEqual(Object.keys(files).sort(), ['icon.png', 'logo.png', 'manifest.json', 'pass.json', 'signature']);
  const pass = JSON.parse(files['pass.json']);
  assert.equal(pass.serialNumber, PASS);
  assert.equal(pass.authenticationToken, authToken(PASS, 's3cret'));
  assert.equal(pass.webServiceURL, 'https://apple.example');
  assert.equal(pass.barcodes[0].message, VIEW.cardId);
  assert.equal(pass.storeCard.primaryFields[0].value, '2/9');
  assert.equal(pass.storeCard.primaryFields[0].changeMessage, undefined); // silent updates

  const manifest = JSON.parse(files['manifest.json']);
  for (const name of ['pass.json', 'icon.png', 'logo.png']) {
    assert.equal(manifest[name], crypto.createHash('sha1').update(files[name]).digest('hex'), name);
  }

  // The signature must be a detached CMS signature over manifest.json, chained to the WWDR cert.
  const dir = mkdtempSync(join(tmpdir(), 'pkpass-'));
  const put = (n, data) => { writeFileSync(join(dir, n), data); return join(dir, n); };
  execFileSync('openssl', ['cms', '-verify', '-binary', '-inform', 'DER', '-in', put('signature', files.signature),
    '-content', put('manifest.json', files['manifest.json']), '-CAfile', put('wwdr.pem', certs.wwdr), '-purpose', 'any', '-out', join(dir, 'out')], { stdio: 'pipe' });
});

async function serve(appsScriptReplies) {
  const calls = { appsScript: [], push: [] };
  const handler = createHandler({
    cfg: { passTypeId: TYPE, serviceSecret: 's3cret' },
    appsScript: async (body) => { calls.appsScript.push(body); return appsScriptReplies(body); },
    buildPass: async (view) => Buffer.from(`pkpass:${view.passId}`),
    push: async (tokens) => { calls.push.push(tokens); },
  });
  const server = http.createServer(handler);
  await new Promise((r) => server.listen(0, r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const req = (method, path, { auth, body } = {}) => fetch(base + path, {
    method, headers: auth ? { Authorization: auth } : {}, body: body && JSON.stringify(body),
  });
  return { calls, req, close: () => server.close() };
}

const passAuth = `ApplePass ${authToken(PASS, 's3cret')}`;
const TOKEN = 'ab'.repeat(32);

test('download serves the pass with the pkpass type; unknown passes are 404', async () => {
  const s = await serve((b) => (b.passId === PASS ? { ok: true, pass: VIEW } : { ok: false }));
  try {
    const r = await s.req('GET', `/v1/download/${PASS}`);
    assert.equal(r.status, 200);
    assert.equal(r.headers.get('content-type'), 'application/vnd.apple.pkpass');
    assert.equal(await r.text(), `pkpass:${PASS}`);
    assert.equal(s.calls.appsScript[0].service, 's3cret');
    assert.equal((await s.req('GET', '/v1/download/apple-ZZZZZZZZZZZZZZZZZZZZZZZZZZ')).status, 404);
    assert.equal((await s.req('GET', '/v1/download/not-a-pass')).status, 404);
  } finally { s.close(); }
});

test('device registration follows Apple status codes and checks the pass token', async () => {
  let registered = false;
  const s = await serve((b) => {
    if (b.action === 'appleRegister') { const created = !registered; registered = true; return { ok: true, created }; }
    return { ok: true };
  });
  try {
    const path = `/v1/devices/dev123/registrations/${TYPE}/${PASS}`;
    assert.equal((await s.req('POST', path, { body: { pushToken: TOKEN } })).status, 401);
    assert.equal((await s.req('POST', path, { auth: `ApplePass ${authToken('apple-OTHER', 's3cret')}`, body: { pushToken: TOKEN } })).status, 401);
    assert.equal((await s.req('POST', path, { auth: passAuth, body: { pushToken: 'nope' } })).status, 400);
    assert.equal((await s.req('POST', path, { auth: passAuth, body: { pushToken: TOKEN } })).status, 201);
    assert.equal((await s.req('POST', path, { auth: passAuth, body: { pushToken: TOKEN } })).status, 200);
    assert.deepEqual(s.calls.appsScript.at(-1), { action: 'appleRegister', service: 's3cret', device: 'dev123', pushToken: TOKEN, passId: PASS });
    assert.equal((await s.req('POST', `/v1/devices/dev123/registrations/pass.other/${PASS}`, { auth: passAuth, body: { pushToken: TOKEN } })).status, 404);
    assert.equal((await s.req('DELETE', path, { auth: passAuth })).status, 200);
    assert.equal(s.calls.appsScript.at(-1).action, 'appleUnregister');
  } finally { s.close(); }
});

test('changed-serials list: 204 when nothing changed, else serials and the new tag', async () => {
  const s = await serve((b) => (b.since === '100' ? { ok: true, serials: [], lastUpdated: '100' } : { ok: true, serials: [PASS], lastUpdated: '200' }));
  try {
    assert.equal((await s.req('GET', `/v1/devices/dev123/registrations/${TYPE}?passesUpdatedSince=100`)).status, 204);
    const r = await s.req('GET', `/v1/devices/dev123/registrations/${TYPE}`);
    assert.equal(r.status, 200);
    assert.deepEqual(await r.json(), { serialNumbers: [PASS], lastUpdated: '200' });
  } finally { s.close(); }
});

test('latest pass needs the pass token', async () => {
  const s = await serve(() => ({ ok: true, pass: VIEW }));
  try {
    assert.equal((await s.req('GET', `/v1/passes/${TYPE}/${PASS}`)).status, 401);
    assert.equal((await s.req('GET', `/v1/passes/${TYPE}/${PASS}`, { auth: passAuth })).status, 200);
  } finally { s.close(); }
});

test('notify needs the service secret and pushes only well-formed tokens', async () => {
  const s = await serve(() => ({ ok: true }));
  try {
    assert.equal((await s.req('POST', '/internal/notify', { auth: 'Bearer wrong!', body: { pushTokens: [TOKEN] } })).status, 401);
    assert.equal((await s.req('POST', '/internal/notify', { auth: 'Bearer s3cret', body: { pushTokens: [TOKEN, 'x/../y'] } })).status, 200);
    assert.deepEqual(s.calls.push, [[TOKEN]]);
  } finally { s.close(); }
});
