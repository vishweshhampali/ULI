// Loads every Apps Script file into one sandbox, as Apps Script does, with fakes for the
// Google services. Checks the wiring (Sheet store, Wallet requests, admin flow) end to end.
import { it, expect, beforeEach } from 'vitest';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import crypto from 'node:crypto';

const FILES = ['core.js', 'store.js', 'wallet.js', 'apple.js', 'Code.js'];
const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const PEM = privateKey.export({ type: 'pkcs8', format: 'pem' });
const signed = (buf) => [...buf].map((b) => (b > 127 ? b - 256 : b)); // Apps Script bytes are signed

function fakeSheet(spreadsheet) {
  const rows = [];
  const sheet = {
    rows,
    getParent: () => spreadsheet,
    setName() {}, setFrozenRows() {},
    getLastRow: () => rows.length,
    appendRow: (v) => rows.push([...v]),
    deleteRow: (r) => rows.splice(r - 1, 1),
    getRange(row, col, n = 1, m = 1) {
      if (typeof row === 'string') return { setNumberFormat() {} };
      return {
        setNumberFormat() {},
        getValues: () => rows.slice(row - 1, row - 1 + n).map((r) => r.slice(col - 1, col - 1 + m)),
        setValues: (vals) => vals.forEach((v, i) => { rows[row - 1 + i] = [...v]; }),
        createTextFinder(text) {
          const f = { entire: false, regex: false };
          const hits = () => rows.slice(row - 1, row - 1 + n).map((r, i) => ({ v: String(r[col - 1] ?? ''), row: row + i }))
            .filter(({ v }) => (f.regex ? new RegExp(text).test(v) : f.entire ? v === text : v.includes(text)))
            .map(({ row: r }) => ({ getRow: () => r }));
          return {
            matchEntireCell(b) { f.entire = b; return this; },
            useRegularExpression(b) { f.regex = b; return this; },
            findNext: () => hits()[0] || null,
            findAll: () => hits(),
          };
        },
      };
    },
  };
  return sheet;
}

/** One spreadsheet whose tabs are created by name, like insertSheet. */
function fakeSpreadsheet() {
  const tabs = {};
  const ss = {
    tabs,
    getId: () => 'sheet1',
    getSheetByName: (n) => tabs[n] || null,
    getSheets: () => [tabs.cards],
    insertSheet: (n) => (tabs[n] = fakeSheet(ss)),
  };
  tabs.cards = fakeSheet(ss);
  tabs.cards.getRange(1, 1, 1, 6).setValues([['card_id', 'cafe_id', 'pass_id', 'count', 'redeemed', 'last_stamp_at']]);
  return ss;
}

let ctx, props, fetches, sheet, ss, logs;

beforeEach(() => {
  props = {
    ISSUER_ID: '3388000000000000000',
    SA_KEY_JSON: JSON.stringify({ client_email: 'sa@test.iam.gserviceaccount.com', private_key: PEM }),
    LOGO_URL: 'https://example.github.io/ULI/web/assets/logo.png',
    PAGES_BASE: 'https://example.github.io/ULI/web',
  };
  fetches = [];
  logs = [];
  ss = fakeSpreadsheet();
  sheet = ss.tabs.cards;
  const cache = new Map();
  ctx = vm.createContext({
    console: { error() {}, log() {} },
    JSON, Date, Math, String, Number, Error, Object,
    PropertiesService: { getScriptProperties: () => ({
      getProperty: (k) => props[k] ?? null,
      setProperty: (k, v) => { props[k] = String(v); },
      deleteProperty: (k) => { delete props[k]; },
    }) },
    CacheService: { getScriptCache: () => ({ get: (k) => cache.get(k) ?? null, put: (k, v) => cache.set(k, v) }) },
    LockService: { getScriptLock: () => ({ waitLock() {}, releaseLock() {} }) },
    SpreadsheetApp: { openById: () => ss, create: () => ss },
    Logger: { log: (s) => logs.push(s) },
    ContentService: { MimeType: { JSON: 'json' }, createTextOutput: (s) => ({ setMimeType: () => ({ body: JSON.parse(s) }) }) },
    Utilities: {
      DigestAlgorithm: { SHA_256: 'sha256' },
      Charset: { UTF_8: 'utf8' },
      getUuid: () => crypto.randomUUID(),
      newBlob: (s) => ({ getBytes: () => signed(Buffer.from(s, 'utf8')) }),
      base64EncodeWebSafe: (b) => Buffer.from(typeof b === 'string' ? b : b.map((x) => x & 255)).toString('base64').replace(/\+/g, '-').replace(/\//g, '_'),
      computeDigest: (alg, s) => signed(crypto.createHash('sha256').update(s, 'utf8').digest()),
      computeRsaSha256Signature: (input, pem) => signed(crypto.sign('sha256', Buffer.from(input), pem)),
    },
    UrlFetchApp: { fetch: (url, opts) => {
      fetches.push({ url, method: opts.method, headers: opts.headers, body: opts.payload && typeof opts.payload === 'string' ? JSON.parse(opts.payload) : opts.payload });
      if (url.includes('oauth2')) return { getResponseCode: () => 200, getContentText: () => '{"access_token":"tok"}' };
      return { getResponseCode: () => 200, getContentText: () => '{}' };
    } },
  });
  ctx.module = undefined;
  for (const f of FILES) vm.runInContext(readFileSync(new URL(`../apps-script/${f}`, import.meta.url), 'utf8'), ctx, { filename: f });
  props.SHEET_ID = 'sheet1';
});

const post = (body) => ctx.doPost({ postData: { contents: JSON.stringify(body) } }).body;
const walletCalls = () => fetches.filter((f) => f.url.includes('walletobjects'));

const staffSecret = () => {
  const link = logs.filter((l) => l.includes('stamp.html#')).at(-1);
  return link ? new URLSearchParams(link.split('#')[1]).get('k') : null;
};

function addCafe(id = 'corner-cafe', target = '3') {
  Object.assign(props, { CAFE_ID: id, CAFE_NAME: 'Corner Cafe', CAFE_TARGET: target });
  ctx.addCafe();
  return staffSecret();
}

it('addCafe stores only a hash of the secret, creates the class and prints links', () => {
  const secret = addCafe();
  const cafes = JSON.parse(props.CAFES);
  expect(cafes['corner-cafe']).toMatchObject({ id: 'corner-cafe', name: 'Corner Cafe', target: 3 });
  expect(props.CAFES).not.toContain(secret);
  expect(secret).toMatch(/^[0-9A-Z]{32}$/);
  expect(props.CAFE_ID).toBe('corner-cafe'); // inputs are kept
  const cls = walletCalls()[0];
  expect(cls).toMatchObject({ method: 'post', body: { id: '3388000000000000000.cafe_corner_cafe', reviewStatus: 'UNDER_REVIEW' } });
  expect(logs.some((l) => l.includes('counter.html?c=corner-cafe'))).toBe(true);
  expect(logs.some((l) => l.includes('join.html?c=corner-cafe'))).toBe(true);
});

it('running addCafe again keeps the staff secret and other cafés', () => {
  const secret = addCafe('corner-cafe', '3');
  addCafe('other-cafe', '9');
  logs.length = 0;
  props.CAFE_ID = 'corner-cafe';
  props.CAFE_NAME = 'Corner Cafe Renamed';
  props.CAFE_TARGET = '5';
  ctx.addCafe();
  expect(staffSecret()).toBeNull(); // no new link printed
  const cafes = JSON.parse(props.CAFES);
  expect(Object.keys(cafes).sort()).toEqual(['corner-cafe', 'other-cafe']);
  expect(cafes['corner-cafe']).toMatchObject({ name: 'Corner Cafe Renamed', target: 5 });
  post({ action: 'join', cafe: 'corner-cafe' });
  const r = post({ action: 'stamp', cafe: 'corner-cafe', token: secret, card: sheet.rows[1][0] });
  expect(r).toMatchObject({ ok: true, card: { count: 1, target: 5 } });
});

it('newStaffLink replaces the secret; the old one stops working', () => {
  const oldSecret = addCafe();
  post({ action: 'join', cafe: 'corner-cafe' });
  const cardId = sheet.rows[1][0];
  ctx.newStaffLink();
  const newSecret = staffSecret();
  expect(newSecret).not.toBe(oldSecret);
  expect(post({ action: 'stamp', cafe: 'corner-cafe', token: oldSecret, card: cardId })).toEqual({ ok: false, error: 'unauthorised' });
  expect(post({ action: 'stamp', cafe: 'corner-cafe', token: newSecret, card: cardId })).toMatchObject({ ok: true });
});

it('addCafe explains a missing or bad café id', () => {
  props.CAFE_NAME = 'x';
  expect(() => ctx.addCafe()).toThrow(/Add the Script Property CAFE_ID/);
  props.CAFE_ID = 'Bad Id!';
  expect(() => ctx.addCafe()).toThrow(/CAFE_ID "Bad Id!" is not allowed/);
});

it('join, stamp, redeem through doPost with the real Sheet store and Wallet provider', () => {
  const secret = addCafe();

  const joined = post({ action: 'join', cafe: 'corner-cafe' });
  expect(joined.ok).toBe(true);
  const jwt = joined.link.split('/save/')[1];
  const [h, p, sig] = jwt.split('.');
  expect(crypto.verify('sha256', Buffer.from(`${h}.${p}`), publicKey, Buffer.from(sig, 'base64url'))).toBe(true);
  const claims = JSON.parse(Buffer.from(p, 'base64url'));
  expect(claims).toMatchObject({ aud: 'google', typ: 'savetowallet', iss: 'sa@test.iam.gserviceaccount.com' });

  expect(sheet.rows).toHaveLength(2);
  const [cardId, cafeId, passId, count, redeemed] = sheet.rows[1];
  expect(cafeId).toBe('corner-cafe');
  expect(count).toBe(0);
  expect(redeemed).toBe(false);
  expect(sheet.rows[1]).toHaveLength(6);
  const created = walletCalls().find((c) => c.url.endsWith('/loyaltyObject') && c.method === 'post');
  expect(created.body).toMatchObject({
    id: `3388000000000000000.${passId}`,
    classId: '3388000000000000000.cafe_corner_cafe',
    loyaltyPoints: { balance: { string: '0/3' } },
    barcode: { type: 'QR_CODE', value: cardId, alternateText: `${cardId.slice(0, 4)}-${cardId.slice(4, 8)}` },
  });

  expect(post({ action: 'stamp', cafe: 'corner-cafe', token: 'nope', card: cardId })).toEqual({ ok: false, error: 'unauthorised' });

  const realNow = Date.now;
  let t = realNow();
  ctx.Date.now = () => t;
  try {
    for (let i = 1; i <= 3; i++) {
      const r = post({ action: 'stamp', cafe: 'corner-cafe', token: secret, card: cardId });
      expect(r).toMatchObject({ ok: true, walletSynced: true, card: { count: i, target: 3 } });
      t += 61_000;
    }
  } finally {
    ctx.Date.now = realNow;
  }
  const patch = walletCalls().at(-1);
  expect(patch.method).toBe('patch');
  expect(patch.body).toEqual({ loyaltyPoints: { label: 'Stamps', balance: { string: '3/3' } } });
  expect(patch.body).not.toHaveProperty('notifyPreference');
  expect(sheet.rows[1][3]).toBe(3);

  const red = post({ action: 'redeem', cafe: 'corner-cafe', token: secret, card: cardId });
  expect(red).toMatchObject({ ok: true, card: { count: 0 } });
  expect(sheet.rows).toHaveLength(3);
  expect(sheet.rows[1][4]).toBe(true);
  expect(sheet.rows[2][2]).toBe(passId);
  const swap = walletCalls().at(-1);
  expect(swap.url).toContain(encodeURIComponent(`3388000000000000000.${passId}`));
  expect(swap.body.barcode.value).toBe(sheet.rows[2][0]);

  expect(post({ action: 'redeem', cafe: 'corner-cafe', token: secret, card: cardId })).toEqual({ ok: false, error: 'redeemed' });
});

it('short-code lookup works against the Sheet', () => {
  const secret = addCafe('cafe-x', '9');
  post({ action: 'join', cafe: 'cafe-x' });
  const cardId = sheet.rows[1][0];
  const r = post({ action: 'stamp', cafe: 'cafe-x', token: secret, card: `${cardId.slice(0, 4)}-${cardId.slice(4, 8)}`.toLowerCase() });
  expect(r).toMatchObject({ ok: true, card: { count: 1 } });
});

it('iPhone card: join, register, stamp and redeem call the Apple service, not Google', () => {
  Object.assign(props, { APPLE_BASE: 'https://apple.example.run.app/', APPLE_SERVICE_SECRET: 'svc' });
  const secret = addCafe();
  fetches.length = 0;

  const joined = post({ action: 'join', cafe: 'corner-cafe', wallet: 'apple' });
  const [cardId, , passId] = sheet.rows[1];
  expect(passId).toMatch(/^apple-/);
  expect(joined).toEqual({ ok: true, link: `https://apple.example.run.app/v1/download/${passId}` });
  expect(fetches).toEqual([]); // the pass is built later, by the service

  expect(post({ action: 'appleRegister', service: 'nope', device: 'd1', pushToken: 't1', passId })).toEqual({ ok: false, error: 'unauthorised' });
  expect(post({ action: 'appleRegister', service: 'svc', device: 'd1', pushToken: 't1', passId })).toEqual({ ok: true, created: true });
  expect(ss.tabs.apple_devices.rows).toEqual([['device_id', 'push_token', 'pass_id'], ['d1', 't1', passId]]);
  expect(post({ action: 'applePass', service: 'svc', passId })).toMatchObject({ ok: true, pass: { cardId, count: 0, target: 3, cafeName: 'Corner Cafe' } });

  expect(post({ action: 'stamp', cafe: 'corner-cafe', token: secret, card: cardId })).toMatchObject({ ok: true, walletSynced: true });
  expect(fetches).toEqual([{ url: 'https://apple.example.run.app/internal/notify', method: 'post', headers: { Authorization: 'Bearer svc' }, body: { pushTokens: ['t1'] } }]);
  expect(walletCalls()).toEqual([]);

  sheet.rows[1][3] = 3; // full
  sheet.rows[1][5] = new Date(Date.now() - 120_000).toISOString();
  expect(post({ action: 'redeem', cafe: 'corner-cafe', token: secret, card: cardId })).toMatchObject({ ok: true, card: { count: 0 } });
  expect(sheet.rows).toHaveLength(2);
  expect(sheet.rows[1].slice(0, 5)).toEqual([cardId, 'corner-cafe', passId, 0, false]);
  expect(fetches).toHaveLength(2);

  expect(post({ action: 'appleUnregister', service: 'svc', device: 'd1', passId })).toEqual({ ok: true });
  expect(ss.tabs.apple_devices.rows).toHaveLength(1);
});

it('a broken request returns a generic error without echoing input', () => {
  expect(ctx.doPost({ postData: { contents: '{not json' } }).body).toEqual({ ok: false, error: 'server_error' });
});
