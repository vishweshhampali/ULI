// Runs apps-script/exporter.js in a sandbox with fake Google services and a fake Worker.
import { it, expect, beforeEach } from 'vitest';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

let ctx, props, worker, files, mails, triggers;

function fakeSpreadsheet(id, name) {
  const tabs = [];
  const tab = (tabName) => {
    const t = { name: tabName, cells: [], frozen: 0,
      setName(n) { t.name = n; },
      clearContents() { t.cells = []; },
      setFrozenRows(n) { t.frozen = n; },
      getRange: (r, c, nr, nc) => ({ setValues(v) { expect(v).toHaveLength(nr); v.forEach((row) => expect(row).toHaveLength(nc)); t.cells = v; } }),
    };
    tabs.push(t);
    return t;
  };
  tab('Sheet1');
  return { id, name, tabs, tz: null,
    getId: () => id,
    setSpreadsheetTimeZone(z) { this.tz = z; },
    getSheets: () => tabs,
    insertSheet: (n) => tab(n),
    getSheetByName: (n) => tabs.find((t) => t.name === n) || null,
  };
}

beforeEach(() => {
  props = { WORKER_URL: 'https://w.example/', SERVICE_SECRET: 'svc' };
  worker = {
    cafes: [
      { id: 'new-cafe', name: 'New Cafe', target: 3, ownerEmail: 'owner@example.com', sheetId: null },
      { id: 'hand-cafe', name: 'Hand Cafe', target: 9, ownerEmail: null, sheetId: null },
    ],
    cards: { 'new-cafe': [
      { code: 'ABCD-EFGH', pass: 'P1', count: 3, redeemed: true, lastStampAt: 1000 },
      { code: 'JKMN-PQRS', pass: 'P1', count: 1, redeemed: false, lastStampAt: 2000 },
      { code: 'TVWX-YZ01', pass: 'P2', count: 0, redeemed: false, lastStampAt: 3000 },
    ] },
    alerts: [{ id: 7, kind: 'wallet', subject: 'Google Wallet calls are failing', body: 'details' }],
    acked: [], sheetSet: [], imported: null, auth: [],
  };
  files = {};
  mails = [];
  triggers = [];
  let nextId = 1;
  ctx = vm.createContext({
    console: { error() {}, log() {} }, JSON, Date, Math, String, Number, Error, Object,
    PropertiesService: { getScriptProperties: () => ({ getProperty: (k) => props[k] ?? null, setProperty: (k, v) => { props[k] = v; } }) },
    Session: { getEffectiveUser: () => ({ getEmail: () => 'me@example.com' }) },
    MailApp: { sendEmail: (to, subject, body) => mails.push({ to, subject, body }) },
    Logger: { log() {} },
    SpreadsheetApp: {
      create: (name) => { const id = `sheet-${nextId++}-xxxxxxxxxxxxxxxxxxxx`; files[id] = fakeSpreadsheet(id, name); return files[id]; },
      openById: (id) => files[id],
    },
    DriveApp: { getFileById: (id) => ({ addViewer: (email) => { files[id].viewers = [...(files[id].viewers || []), email]; } }) },
    ScriptApp: {
      getProjectTriggers: () => triggers,
      deleteTrigger: (t) => { triggers = triggers.filter((x) => x !== t); },
      newTrigger: (fn) => ({ timeBased: () => ({ everyHours: (h) => ({ create: () => triggers.push({ getHandlerFunction: () => fn, h }) }) }) }),
    },
    UrlFetchApp: { fetch: (url, opts) => {
      worker.auth.push(opts.headers.Authorization);
      const u = new URL(url);
      const body = opts.payload ? JSON.parse(opts.payload) : null;
      let out;
      if (u.pathname === '/internal/cafes') out = { ok: true, cafes: worker.cafes };
      else if (u.pathname === '/internal/cards') out = { ok: true, cards: worker.cards[u.searchParams.get('cafe')] || [] };
      else if (u.pathname === '/internal/alerts') out = { ok: true, alerts: worker.alerts.filter((a) => !worker.acked.includes(a.id)) };
      else if (u.pathname === '/internal/alerts/ack') { worker.acked.push(...body.ids); out = { ok: true }; }
      else if (u.pathname === '/internal/sheet') {
        worker.sheetSet.push(body);
        worker.cafes.find((c) => c.id === body.cafe).sheetId = body.sheetId;
        out = { ok: true };
      } else if (u.pathname === '/internal/import') { worker.imported = body; out = { ok: true, added: 3 }; }
      return { getResponseCode: () => (out ? 200 : 404), getContentText: () => JSON.stringify(out || {}) };
    } },
  });
  for (const f of ['store.js', 'exporter.js']) vm.runInContext(readFileSync(new URL(`../apps-script/${f}`, import.meta.url), 'utf8'), ctx, { filename: f });
});

it('emails pending alerts once and acknowledges them', () => {
  props.EXPORT_HOUR_UTC = String((new Date().getUTCHours() + 1) % 24);
  ctx.hourly();
  ctx.hourly();
  expect(mails).toHaveLength(1);
  expect(mails[0]).toMatchObject({ to: 'me@example.com', subject: '[Stamp card] Google Wallet calls are failing' });
  expect(worker.acked).toEqual([7]);
  expect(new Set(worker.auth)).toEqual(new Set(['Bearer svc']));
});

it('creates a read-only Sheet for a new café, shares it with the owner, and records it', () => {
  props.EXPORT_HOUR_UTC = String((new Date().getUTCHours() + 1) % 24);
  ctx.hourly();
  const sheets = Object.values(files);
  expect(sheets).toHaveLength(1); // the café added by hand has no owner, so no Sheet
  const ss = sheets[0];
  expect(ss.name).toBe('Stamp cards – New Cafe');
  expect(ss.viewers).toEqual(['owner@example.com']);
  expect(ss.tz).toBe('Asia/Kolkata');
  expect(worker.sheetSet).toEqual([{ cafe: 'new-cafe', sheetId: ss.id }]);

  const summary = Object.fromEntries(ss.getSheetByName('Summary').cells.slice(0, 6));
  expect(summary).toMatchObject({
    'Café': 'New Cafe', 'Stamps for a reward': 3, 'Customers (cards in Wallet)': 2,
    'Cards collecting now': 2, 'Stamps given (all time)': 4, 'Rewards given (all time)': 1,
  });
  const cards = ss.getSheetByName('Cards').cells;
  expect(cards[0]).toEqual(['Card code', 'Customer', 'Stamps', 'Reward given', 'Last stamp']);
  expect(cards[1]).toEqual(['ABCD-EFGH', 'P1', 3, 'Yes', new Date(1000)]);
  expect(cards).toHaveLength(4);

  ctx.hourly(); // not twice
  expect(Object.keys(files)).toHaveLength(1);
});

it('refreshes existing Sheets only at the daily export hour', () => {
  props.EXPORT_HOUR_UTC = String((new Date().getUTCHours() + 1) % 24);
  ctx.hourly();
  const ss = Object.values(files)[0];
  worker.cards['new-cafe'].push({ code: 'ZZZZ-0000', pass: 'P3', count: 2, redeemed: false, lastStampAt: 4000 });
  ctx.hourly();
  expect(ss.getSheetByName('Cards').cells).toHaveLength(4);
  props.EXPORT_HOUR_UTC = String(new Date().getUTCHours());
  ctx.hourly();
  expect(ss.getSheetByName('Cards').cells).toHaveLength(5);
});

it('setupExporter makes exactly one hourly trigger', () => {
  ctx.setupExporter();
  ctx.setupExporter();
  expect(triggers.map((t) => [t.getHandlerFunction(), t.h])).toEqual([['hourly', 1]]);
});

it('explains missing settings', () => {
  delete props.WORKER_URL;
  expect(() => ctx.hourly()).toThrow(/WORKER_URL and SERVICE_SECRET/);
});

it('migrateToWorker copies cafés with their secret hashes and every card', () => {
  props.SHEET_ID = 'old';
  props.CAFES = JSON.stringify({ 'friend-cafe': { id: 'friend-cafe', name: 'Friend', target: 9, secretHash: 'abc123' } });
  props.MIGRATE_OWNERS = JSON.stringify({ 'friend-cafe': 'Friend@Gmail.com' });
  const rows = [
    ['card_id', 'cafe_id', 'pass_id', 'count', 'redeemed', 'last_stamp_at'],
    ['CARD1', 'friend-cafe', 'PASS1', 9, true, '2026-11-28T10:00:00.000Z'],
    ['CARD2', 'friend-cafe', 'PASS1', 2, false, '2026-11-30T10:00:00.000Z'],
  ];
  files.old = { getSheetByName: () => ({
    getLastRow: () => rows.length,
    getRange: (r, c, nr, nc) => ({ getValues: () => rows.slice(r - 1, r - 1 + nr).map((x) => x.slice(c - 1, c - 1 + nc)) }),
  }) };
  ctx.migrateToWorker();
  expect(worker.imported.cafes).toEqual([expect.objectContaining({ id: 'friend-cafe', secretHash: 'abc123', ownerEmail: 'friend@gmail.com', target: 9 })]);
  expect(worker.imported.cards).toEqual([
    { cardId: 'CARD1', cafeId: 'friend-cafe', passId: 'PASS1', count: 9, redeemed: true, lastStampAt: Date.parse('2026-11-28T10:00:00.000Z') },
    { cardId: 'CARD2', cafeId: 'friend-cafe', passId: 'PASS1', count: 2, redeemed: false, lastStampAt: Date.parse('2026-11-30T10:00:00.000Z') },
  ]);
});
