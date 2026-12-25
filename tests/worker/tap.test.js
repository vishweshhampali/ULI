// Tap to stamp (2026-12-25): plain NFC sticker at the till, tap cookie on the customer's phone,
// a waiting list on the stamp page, and staff always confirm with the normal stamp.
import { describe, it, expect, beforeEach } from 'vitest';
import worker, { makeDeps } from '../../worker/src/index.js';
import { handleRequest, checkBellTicket, TAP_MS, TAP_MAX_WAITING, TRIAL_MS, GRACE_MS } from '../../worker/src/core.js';
import { TapBell } from '../../worker/src/bell.js';
import { fakeD1 } from './d1.js';

const OWNER = 'owner@example.com';
const NONCE = 'n1';
const BASE = 'https://w.example';

function fakeWallet() {
  const w = { calls: [] };
  const rec = (name) => async (...args) => {
    w.calls.push([name, ...args.map((a) => ({ ...a }))]);
    return name === 'createSaveLink' ? 'https://pay.google.com/gp/v/save/x' : undefined;
  };
  for (const n of ['setupCafe', 'createSaveLink', 'updateCount', 'markRedeemed', 'addMessage']) w[n] = rec(n);
  return w;
}

function setup(env = { TAP_COOKIE_SECRET: 'tap-secret', CUSTOMER_LINK_SECRET: 'link-secret' }) {
  env = { DB: fakeD1(), ...env };
  const clock = { t: Date.parse('2026-12-25T10:00:00Z') };
  const wallet = fakeWallet();
  const rings = [];
  const overrides = {
    wallet, now: () => clock.t, ring: (cafeId) => rings.push(cafeId),
    verifyIdToken: async (token, nonce) => (token.startsWith('good:') && nonce === NONCE ? token.slice(5) : null),
  };
  const deps = makeDeps(env, overrides, BASE);
  // Customer calls carry their phone's cookies; staff and owner calls carry a session.
  const call = (body, cookies = {}) => handleRequest(body, { ...deps, cookies });
  const rows = (sql) => env.DB.raw.prepare(sql).all();
  const tick = (ms) => { clock.t += ms; };
  const req = () => `R${Math.random().toString(36).slice(2).padEnd(20, 'x')}`;

  const cafe = async ({ name = 'Bean Bar', tap = true } = {}) => {
    const session = (await call({ action: 'login', idToken: `good:${OWNER}`, nonce: NONCE })).session;
    const id = (await call({ action: 'signup', session, name, target: 3 })).cafe.id;
    const c = {
      id, session,
      owner: (body) => call({ cafe: id, session: c.session, ...body }),
      // A customer joins; with remember=true their phone gets the tap cookie.
      join: async (remember = true) => {
        const res = await call({ action: 'join', cafe: id, tap: remember });
        const row = env.DB.raw.prepare('SELECT card_id, pass_id FROM cards ORDER BY rowid DESC LIMIT 1').get();
        const cookies = res._cookie ? { [res._cookie.name]: res._cookie.value } : {};
        return { res, cardId: row.card_id, passId: row.pass_id, cookies };
      },
      tap: (cookies, v = c.version) => call({ action: 'tap', cafe: id, v }, cookies),
      waiting: () => call({ action: 'taprequests', cafe: id, session: c.session }),
      stamp: (card, extra = {}) => call({ action: 'stamp', cafe: id, session: c.session, card, req: req(), ...extra }),
      version: 1,
    };
    if (tap) {
      const r = await c.owner({ action: 'tapsettings', enabled: true });
      expect(r.ok).toBe(true);
      c.version = r.cafe.tapVersion;
    }
    return c;
  };
  return { env, deps, wallet, rings, clock, call, rows, tick, cafe };
}

describe('tap to stamp: settings and the cookie', () => {
  let s;
  beforeEach(() => { s = setup(); });

  it('is off by default; the owner turns it on; it needs the tap secret', async () => {
    const c = await s.cafe({ tap: false });
    const { cookies } = await c.join(true);
    expect(cookies).toEqual({}); // tap is off, so no cookie, even when ticked
    expect(await c.tap(cookies)).toEqual({ ok: false, error: 'tap_off' });
    expect((await s.call({ action: 'cafeinfo', cafe: c.id })).cafe.tap).toBe(false);
    const on = await c.owner({ action: 'tapsettings', enabled: true });
    expect(on.cafe).toMatchObject({ tap: true, tapVersion: 1 });
    expect((await s.call({ action: 'cafeinfo', cafe: c.id })).cafe.tap).toBe(true);
    expect((await c.owner({ action: 'tapsettings', enabled: 'yes' })).error).toBe('bad_request');

    const n = setup({});
    const d = await n.cafe({ tap: false });
    expect(await d.owner({ action: 'tapsettings', enabled: true })).toEqual({ ok: false, error: 'tap_unavailable' });
  });

  it('only the café owner can change it', async () => {
    const c = await s.cafe();
    const other = (await s.call({ action: 'login', idToken: 'good:other@example.com', nonce: NONCE })).session;
    expect((await s.call({ action: 'tapsettings', cafe: c.id, session: other, enabled: false })).ok).toBe(false);
  });

  it('joining sets the cookie only when the customer ticks it, with safe attributes, sent only to /api', async () => {
    const c = await s.cafe();
    const post = (body) => worker.fetch(new Request(`${BASE}/api`, { method: 'POST', body: JSON.stringify(body) }), s.env, {}, { wallet: s.wallet, now: () => s.clock.t });
    const yes = await post({ action: 'join', cafe: c.id, tap: true });
    const cookie = yes.headers.get('Set-Cookie');
    expect(cookie).toMatch(new RegExp(`^tap_${c.id}=[0-9A-Z]{26}\\.[0-9a-f]{40}; Max-Age=34560000; Path=/api; Secure; HttpOnly; SameSite=Lax$`));
    expect(await yes.json()).toEqual({ ok: true, link: 'https://pay.google.com/gp/v/save/x' }); // the cookie is not in the reply
    const no = await post({ action: 'join', cafe: c.id });
    expect(no.headers.get('Set-Cookie')).toBeNull();
  });

  it('a tap with the cookie puts the card on the waiting list and rings the stamp page', async () => {
    const c = await s.cafe();
    const { cardId, cookies } = await c.join();
    const r = await c.tap(cookies);
    expect(r).toEqual({ ok: true, shortCode: `${cardId.slice(0, 4)}-${cardId.slice(4, 8)}`, cafeName: 'Bean Bar' });
    expect(s.rings).toEqual([c.id]);
    const list = await c.waiting();
    expect(list).toMatchObject({ ok: true, tap: true, waiting: [{ card: cardId, shortCode: r.shortCode, ageSec: 0 }] });
    expect(await checkBellTicket(list.bell, s.deps)).toBe(c.id);
    expect(s.rows('SELECT count FROM cards')).toEqual([{ count: 0 }]); // a tap alone never stamps
  });

  it('no cookie, a forged cookie, a "Your details" token or another café\'s cookie: nothing is queued', async () => {
    const c = await s.cafe();
    const d = await s.cafe({ name: 'Other Place' });
    const { passId, cookies } = await c.join();
    const name = `tap_${c.id}`;
    expect(await c.tap({})).toEqual({ ok: false, error: 'no_card' });
    expect(await c.tap({ [name]: `${passId}.${'0'.repeat(40)}` })).toEqual({ ok: false, error: 'no_card' });
    const forged = setup({ TAP_COOKIE_SECRET: 'not-our-secret' });
    const forgedSig = await forged.deps.tapSign(`tap:${c.id}:${passId}`);
    expect(await c.tap({ [name]: `${passId}.${forgedSig}` })).toEqual({ ok: false, error: 'no_card' });
    const meToken = await s.deps.customerToken(passId);
    expect(await c.tap({ [name]: `${passId}.${meToken}` })).toEqual({ ok: false, error: 'no_card' });
    // The right signature, but under the other café's name: still refused there.
    expect(await d.tap({ [`tap_${d.id}`]: cookies[name] })).toEqual({ ok: false, error: 'no_card' });
    expect(s.rows('SELECT * FROM tap_requests')).toEqual([]);
    expect(s.rings).toEqual([]);
  });

  it('one waiting request per pass, one tap a minute; requests expire after 2 minutes', async () => {
    const c = await s.cafe();
    const { cookies } = await c.join();
    await c.tap(cookies);
    s.tick(20 * 1000);
    expect((await c.tap(cookies)).ok).toBe(true); // still waiting: same request, no second ring
    expect(s.rings).toHaveLength(1);
    expect(s.rows('SELECT count(*) AS n FROM tap_requests')).toEqual([{ n: 1 }]);
    s.tick(45 * 1000);
    await c.tap(cookies); // over a minute: refreshed and rung again
    expect(s.rings).toHaveLength(2);
    expect((await c.waiting()).waiting[0].ageSec).toBe(0);
    s.tick(TAP_MS + 1);
    expect((await c.waiting()).waiting).toEqual([]);
  });

  it(`at most ${TAP_MAX_WAITING} waiting per business`, async () => {
    const c = await s.cafe();
    for (let i = 0; i < TAP_MAX_WAITING; i++) expect((await c.tap((await c.join()).cookies)).ok).toBe(true);
    const last = await c.join();
    expect(await c.tap(last.cookies)).toEqual({ ok: false, error: 'busy' });
    s.tick(TAP_MS + 1); // the old ones expire
    expect((await c.tap(last.cookies)).ok).toBe(true);
  });

  it('a new sticker link makes older stickers stop working', async () => {
    const c = await s.cafe();
    const { cookies } = await c.join();
    const r = await c.owner({ action: 'tapsettings', newLink: true });
    expect(r.cafe.tapVersion).toBe(2);
    expect(await c.tap(cookies, 1)).toEqual({ ok: false, error: 'old_sticker' });
    expect(await c.tap(cookies, undefined)).toEqual({ ok: false, error: 'old_sticker' });
    expect((await c.tap(cookies, 2)).ok).toBe(true);
  });

  it('works on Basic and Premium; paused only once the café has expired', async () => {
    const c = await s.cafe();
    const { cookies } = await c.join();
    expect((await c.owner({ action: 'setplan', plan: 'premium' })).ok).toBe(true);
    expect((await c.tap(cookies)).ok).toBe(true);
    s.tick(TRIAL_MS + 1); // grace days: existing cards still work
    expect((await c.tap(cookies)).ok).toBe(true);
    s.tick(GRACE_MS);
    expect(await c.tap(cookies)).toEqual({ ok: false, error: 'subscription_needed' });
  });
});

describe('tap to stamp: at the till', () => {
  let s;
  beforeEach(() => { s = setup(); });

  it('staff confirm with the normal stamp, which takes the request off the list', async () => {
    const c = await s.cafe();
    const { cardId, cookies } = await c.join();
    await c.tap(cookies);
    const st = await c.stamp(cardId, { tap: true });
    expect(st).toMatchObject({ ok: true, added: 1 });
    expect((await c.waiting()).waiting).toEqual([]);
    // The one-minute guard still applies to tapped cards.
    await c.tap(cookies);
    expect((await c.stamp(cardId, { tap: true })).error).toBe('too_soon');
    expect((await c.waiting()).waiting).toHaveLength(1); // not stamped, so still waiting
  });

  it('a plain stamp (scanned QR) leaves the request; a reward from the list clears it too', async () => {
    const c = await s.cafe();
    const { cardId, cookies } = await c.join();
    await c.tap(cookies);
    await c.stamp(cardId);
    expect((await c.waiting()).waiting).toHaveLength(1);
    s.tick(61 * 1000);
    const full = await c.stamp(cardId, { tap: true, stamps: 3 }); // completes the card (target 3)
    expect(full).toMatchObject({ ok: true, rewardGiven: true });
    expect((await c.waiting()).waiting).toEqual([]);
  });

  it('staff can dismiss a request; it needs the full card ID and the signed-in owner', async () => {
    const c = await s.cafe();
    const { cardId, cookies } = await c.join();
    await c.tap(cookies);
    expect(await c.owner({ action: 'dismisstap', card: 'ABCD-EFGH' })).toEqual({ ok: false, error: 'bad_code' });
    expect(await s.call({ action: 'dismisstap', cafe: c.id, session: 'X'.repeat(48), card: cardId })).toEqual({ ok: false, error: 'unauthorised' });
    expect(await c.owner({ action: 'dismisstap', card: cardId })).toEqual({ ok: true });
    expect((await c.waiting()).waiting).toEqual([]);
  });

  it('the waiting list needs the owner sign-in; with tap off it is empty and has no ticket', async () => {
    const c = await s.cafe({ tap: false });
    expect(await c.waiting()).toEqual({ ok: true, tap: false, waiting: [] });
    expect(await s.call({ action: 'taprequests', cafe: c.id })).toEqual({ ok: false, error: 'unauthorised' });
  });

  it('removing a card or closing the business deletes its requests', async () => {
    const c = await s.cafe();
    const a = await c.join();
    const b = await c.join();
    await c.tap(a.cookies);
    await c.tap(b.cookies);
    expect((await c.owner({ action: 'removecard', code: a.cardId })).ok).toBe(true);
    expect(s.rows('SELECT card_id FROM tap_requests')).toEqual([{ card_id: b.cardId }]);
    expect((await c.owner({ action: 'closecafe', confirmName: 'Bean Bar' })).ok).toBe(true);
    expect(s.rows('SELECT * FROM tap_requests')).toEqual([]);
  });

  it('old requests are deleted by the hourly housekeeping', async () => {
    const c = await s.cafe();
    await c.tap((await c.join()).cookies);
    s.tick(11 * 60 * 1000);
    await s.deps.store.cleanup(s.clock.t);
    expect(s.rows('SELECT * FROM tap_requests')).toEqual([]);
  });
});

describe('tap to stamp: the link on the card', () => {
  let s;
  beforeEach(() => { s = setup(); });

  it('passes carry "Use tap to stamp on this phone" while tap is on', async () => {
    const c = await s.cafe();
    const { cardId, passId } = await c.join(false);
    const created = s.wallet.calls.find(([n]) => n === 'createSaveLink')[1];
    expect(created.tapUrl).toBe(`${BASE}/tap-link.html#p=${passId}&t=${await s.deps.tapSign(`link:${passId}`)}`);
    await c.owner({ action: 'tapsettings', enabled: false });
    await c.stamp(cardId);
    expect(s.wallet.calls.at(-1)[0]).toBe('updateCount');
    expect(s.wallet.calls.at(-1)[1].tapUrl).toBeUndefined(); // off: the link goes at the next update
  });

  it('the link sets the cookie for that card; a wrong token or tap off does not', async () => {
    const c = await s.cafe();
    const { cardId, passId } = await c.join(false);
    const t = await s.deps.tapSign(`link:${passId}`);
    const r = await s.call({ action: 'taplink', pass: passId, t });
    expect(r).toMatchObject({ ok: true, cafeName: 'Bean Bar', shortCode: `${cardId.slice(0, 4)}-${cardId.slice(4, 8)}` });
    expect((await c.tap({ [r._cookie.name]: r._cookie.value })).ok).toBe(true);
    expect(await s.call({ action: 'taplink', pass: passId, t: 'f'.repeat(40) })).toEqual({ ok: false, error: 'bad_link' });
    expect(await s.call({ action: 'taplink', pass: passId, t: await s.deps.customerToken(passId) })).toEqual({ ok: false, error: 'bad_link' });
    await c.owner({ action: 'tapsettings', enabled: false });
    expect(await s.call({ action: 'taplink', pass: passId, t })).toEqual({ ok: false, error: 'tap_off', cafeName: 'Bean Bar' });
  });
});

describe('tap to stamp: the bell and database trips', () => {
  it('bell tickets: genuine and fresh only', async () => {
    const s = setup();
    const c = await s.cafe();
    const { bell } = await c.waiting();
    expect(await checkBellTicket(bell, s.deps)).toBe(c.id);
    expect(await checkBellTicket(bell.replace(/.$/, (x) => (x === '0' ? '1' : '0')), s.deps)).toBeNull();
    expect(await checkBellTicket(bell.replace(c.id, 'other-cafe'), s.deps)).toBeNull();
    s.tick(61 * 1000);
    expect(await checkBellTicket(bell, s.deps)).toBeNull();
  });

  it('the Worker forwards a stamp page with a good ticket to its café\'s bell, and rings it after a tap', async () => {
    const s = setup();
    const c = await s.cafe();
    const { cookies } = await c.join();
    const seen = [];
    const TAP_BELL = {
      idFromName: (name) => name,
      get: (id) => ({ fetch: async (r, init) => { seen.push([id, typeof r === 'string' ? r : new URL(r.url).pathname, init?.method]); return new Response('ok'); } }),
    };
    const env = { ...s.env, TAP_BELL };
    const pending = [];
    const fetchW = (r) => worker.fetch(r, env, { waitUntil: (p) => pending.push(p) }, { wallet: s.wallet, now: () => s.clock.t });
    const { bell } = await c.waiting();
    const bad = await fetchW(new Request(`${BASE}/api/bell?t=nope`, { headers: { Upgrade: 'websocket' } }));
    expect(bad.status).toBe(404);
    const good = await fetchW(new Request(`${BASE}/api/bell?t=${bell}`, { headers: { Upgrade: 'websocket' } }));
    expect(good.status).toBe(200);
    expect(seen).toEqual([[c.id, '/api/bell', undefined]]);
    const [name, value] = Object.entries(cookies)[0];
    const tapRes = await fetchW(new Request(`${BASE}/api`, { method: 'POST', headers: { Cookie: `other=1; ${name}=${value}` }, body: JSON.stringify({ action: 'tap', cafe: c.id, v: 1 }) }));
    expect((await tapRes.json()).ok).toBe(true);
    await Promise.all(pending);
    expect(seen.at(-1)).toEqual([c.id, 'https://bell/ring', 'POST']);
  });

  it('the bell rings every open stamp page', async () => {
    const sent = [];
    const sockets = [{ send: (m) => sent.push(['a', m]) }, { send: () => { throw new Error('closed'); } }, { send: (m) => sent.push(['b', m]) }];
    const bell = new TapBell({ getWebSockets: () => sockets, setWebSocketAutoResponse: () => {} });
    const res = await bell.fetch(new Request('https://bell/ring', { method: 'POST' }));
    expect(await res.text()).toBe('2');
    expect(sent).toEqual([['a', 'ring'], ['b', 'ring']]);
    expect((await bell.fetch(new Request('https://bell/'))).status).toBe(426);
  });

  it('a tap takes 2 database trips, the waiting list 2, and a stamp from the list still 4', async () => {
    const s = setup();
    const c = await s.cafe();
    const { cardId, cookies } = await c.join();
    s.env.TIMING = '1';
    const orig = console.log;
    console.log = () => {};
    try {
      const post = async (body, cookie = '') => {
        const res = await worker.fetch(new Request(`${BASE}/api`, { method: 'POST', headers: cookie ? { Cookie: cookie } : {}, body: JSON.stringify(body) }), s.env, { waitUntil: () => {} }, { wallet: s.wallet, now: () => s.clock.t, ring: () => {} });
        const db = (res.headers.get('Server-Timing') || '').split(', ').map((x) => x.replace(/^\d+-/, '').split(';')[0]).filter((n) => n.startsWith('db.'));
        return { answer: await res.json(), db };
      };
      const [name, value] = Object.entries(cookies)[0];
      const t = await post({ action: 'tap', cafe: c.id, v: 1 }, `${name}=${value}`);
      expect(t.answer.ok).toBe(true);
      expect(t.db).toEqual(['db.tapContext', 'db.addTap']);
      const w = await post({ action: 'taprequests', cafe: c.id, session: c.session });
      expect(w.db).toEqual(['db.cafeOfSession', 'db.tapWaiting']);
      const info = await post({ action: 'cardinfo', cafe: c.id, session: c.session, card: cardId });
      expect(info.db).toEqual(['db.cafeOfSession', 'db.cardWithSaved']);
      const st = await post({ action: 'stamp', cafe: c.id, session: c.session, card: cardId, tap: true, req: 'T'.repeat(20) });
      expect(st.answer).toMatchObject({ ok: true, added: 1 });
      expect(st.db.filter((n) => n !== 'db.finishRequest')).toEqual(['db.cafeOfSession', 'db.claimRequest', 'db.cardWithSaved', 'db.stampIf']);
    } finally { console.log = orig; }
  });
});
