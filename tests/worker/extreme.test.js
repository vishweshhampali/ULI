// Extreme and hostile inputs, races and boundaries. Each test states the behaviour we want.
import { describe, it, expect, beforeEach } from 'vitest';
import worker, { makeDeps } from '../../worker/src/index.js';
import { handleRequest, processMessages, TRIAL_MS } from '../../worker/src/core.js';
import { fakeD1 } from './d1.js';

const OWNER = 'owner@example.com';
const NONCE = 'n1';
const DAY = 24 * 3600 * 1000;

function setup() {
  const env = { DB: fakeD1(), ADMIN_EMAILS: 'admin@example.com', CUSTOMER_LINK_SECRET: 'secret' };
  const clock = { t: Date.parse('2026-12-13T10:00:00Z') };
  const wallet = { calls: [] };
  for (const n of ['setupCafe', 'createSaveLink', 'updateCount', 'markRedeemed', 'addMessage']) {
    wallet[n] = async (...a) => { await new Promise((r) => setTimeout(r, 2)); wallet.calls.push([n, ...a]); return n === 'createSaveLink' ? 'https://pay.google.com/x' : undefined; };
  }
  const deps = makeDeps(env, { wallet, now: () => clock.t,
    verifyIdToken: async (t, n) => (t.startsWith('good:') && n === NONCE ? t.slice(5) : null) }, 'https://w.example');
  const call = (body) => handleRequest(body, deps);
  const http = (body, init = {}) => worker.fetch(new Request('https://w.example/api', { method: 'POST', body: typeof body === 'string' ? body : JSON.stringify(body), ...init }), env, {}, { wallet, now: () => clock.t });
  const rows = (sql) => env.DB.raw.prepare(sql).all();
  const login = async (email = OWNER) => (await call({ action: 'login', idToken: `good:${email}`, nonce: NONCE })).session;
  const req = () => `R${Math.random().toString(36).slice(2).padEnd(20, 'x')}`;
  async function cafe({ premium = false, target = 3 } = {}) {
    const session = await login();
    const r = await call({ action: 'signup', session, name: 'Bean Bar', target });
    if (premium) await call({ action: 'setplan', session, cafe: r.cafe.id, plan: 'premium' });
    const id = r.cafe.id;
    const join = async (consent) => {
      await call({ action: 'join', cafe: id, consent });
      return rows('SELECT card_id, pass_id FROM cards ORDER BY rowid DESC LIMIT 1')[0];
    };
    const stamp = (card, stamps = 1, extra = {}) => call({ action: 'stamp', cafe: id, session, card, stamps, req: req(), ...extra });
    return { id, session, join, stamp, owner: (b) => call({ cafe: id, session, ...b }) };
  }
  return { env, deps, wallet, clock, call, http, rows, cafe, login, req };
}

describe('hostile requests', () => {
  let s;
  beforeEach(() => { s = setup(); });

  it('garbage bodies get a clean error, never a crash', async () => {
    for (const body of ['', 'null', '[]', '"x"', '{', '1e999', JSON.stringify({ action: { toString: 1 } }), JSON.stringify({ action: '__proto__' })]) {
      const res = await s.http(body);
      expect(res.status, body).toBeLessThan(500);
    }
    expect((await s.http('x'.repeat(400 * 1024))).status).toBe(400);
  });

  it('wrong types in every field are refused, not crashed on', async () => {
    const c = await s.cafe();
    const { card_id: card } = await c.join();
    const weird = [null, 1, true, [], {}, 'x'.repeat(10000), '\u0000', '<script>', -1, 1e308, NaN];
    for (const v of weird) {
      for (const body of [
        { action: 'stamp', cafe: c.id, session: c.session, card: v, req: s.req() },
        { action: 'stamp', cafe: c.id, session: c.session, card, stamps: v, req: s.req() },
        { action: 'stamp', cafe: v, session: c.session, card },
        { action: 'cardinfo', cafe: c.id, session: v, card },
        { action: 'join', cafe: v },
        { action: 'join', cafe: c.id, consent: v },
        { action: 'updatecafe', cafe: c.id, session: c.session, name: v },
        { action: 'updatecafe', cafe: c.id, session: c.session, target: v },
        { action: 'mydata', pass: v, t: v },
        { action: 'adminsetplan', session: c.session, cafe: v, paidUntil: v },
      ]) {
        const r = await s.call(body);
        expect(r && typeof r.ok, JSON.stringify(body).slice(0, 120)).toBe('boolean');
      }
    }
    expect(s.rows('SELECT count FROM cards')[0].count).toBeLessThanOrEqual(1);
  });

  it('stamps as a string or fraction are refused', async () => {
    const c = await s.cafe();
    const { card_id: card } = await c.join();
    for (const n of ['3', 2.5, 0, 11, -3]) expect((await c.stamp(card, n)).error).toBe('bad_stamps');
  });

  it('names: control characters, emoji, right-to-left tricks and HTML are stored as text, and limits hold', async () => {
    const session = await s.login();
    const odd = ['<img src=x onerror=alert(1)>', '☕☕ Café 💥', '‮efac', 'A\u0000B'];
    for (const name of odd) {
      const r = await s.call({ action: 'signup', session, name, target: 3 });
      if (r.ok) expect(r.cafe.id).toMatch(/^[a-z0-9-]{2,40}$/);
    }
    expect((await s.call({ action: 'signup', session, name: 'x'.repeat(61), target: 3 })).error).toBe('bad_name');
    expect((await s.call({ action: 'signup', session, name: 'Ok', target: 21 })).error).toBe('bad_target');
  });

  it('control characters never end up in names shown on passes', async () => {
    const session = await s.login();
    const r = await s.call({ action: 'signup', session, name: 'Bean\u0000‮ Bar', target: 3 });
    expect(r.ok ? /[\u0000-\u001f‪-‮]/.test(r.cafe.name) : false).toBe(false);
  });

  it('only five cafés per owner', async () => {
    const session = await s.login();
    for (let i = 0; i < 5; i++) expect((await s.call({ action: 'signup', session, name: `Cafe ${i}`, target: 3 })).ok).toBe(true);
    expect((await s.call({ action: 'signup', session, name: 'Six', target: 3 })).error).toBe('too_many_cafes');
  });

  it('join floods are cut off at 60 a minute per café', async () => {
    const c = await s.cafe();
    const res = await Promise.all(Array.from({ length: 70 }, () => s.call({ action: 'join', cafe: c.id })));
    expect(res.filter((r) => r.ok)).toHaveLength(60);
  });
});

describe('races and double taps', () => {
  let s;
  beforeEach(() => { s = setup(); });

  it('two phones stamping the same card at the same moment: one stamp', async () => {
    const c = await s.cafe({ target: 9 });
    const { card_id: card } = await c.join();
    await c.stamp(card); // first stamp (the interval rule applies only after one)
    s.clock.t += 120000;
    const res = await Promise.all([c.stamp(card), c.stamp(card), c.stamp(card)]);
    expect(s.rows('SELECT count FROM cards WHERE redeemed = 0')[0].count).toBe(2);
    expect(res.filter((r) => r.ok)).toHaveLength(1);
  });

  it('two phones giving the same reward at once: one reward', async () => {
    const c = await s.cafe({ target: 2 });
    const { card_id: card } = await c.join();
    await c.stamp(card, 2);
    const res = await Promise.all([1, 2, 3].map(() => s.call({ action: 'redeem', cafe: c.id, session: c.session, card, req: s.req() })));
    expect(res.filter((r) => r.ok)).toHaveLength(1);
    expect(s.rows('SELECT count(*) n FROM cards WHERE redeemed = 0')[0].n).toBe(1);
  });

  it('the same request sent twice (retry) stamps once', async () => {
    const c = await s.cafe({ target: 9 });
    const { card_id: card } = await c.join();
    const req = s.req();
    const a = await c.stamp(card, 2, { req });
    const b = await c.stamp(card, 2, { req });
    expect(b).toEqual(a);
    expect(s.rows('SELECT count FROM cards')[0].count).toBe(2);
  });

  it('messages: the cron and the send running at the same time do not send twice', async () => {
    const c = await s.cafe({ premium: true });
    for (let i = 0; i < 5; i++) await c.join({ marketing: true });
    const held = [];
    s.deps.defer = (p) => held.push(p); // the after-reply send, still running while two cron runs start
    expect((await c.owner({ action: 'sendmessage', header: 'Hi', body: 'Coffee is on us' })).ok).toBe(true);
    await Promise.all([...held, processMessages(s.deps), processMessages(s.deps)]);
    expect(s.wallet.calls.filter(([n]) => n === 'addMessage')).toHaveLength(5);
  });

  it('three sends at the same moment: still only 2', async () => {
    const c = await s.cafe({ premium: true });
    await c.join({ marketing: true });
    const res = await Promise.all([1, 2, 3].map((i) => c.owner({ action: 'sendmessage', header: 'Hi', body: `Offer ${i}` })));
    expect(res.filter((r) => r.ok)).toHaveLength(2);
  });

  it('two message sends in a row stay within 2 a week, even across the week boundary', async () => {
    const c = await s.cafe({ premium: true });
    await c.join({ marketing: true });
    let sent = 0;
    for (let i = 0; i < 6; i++) { if ((await c.owner({ action: 'sendmessage', header: 'Hi', body: 'Offer ' + i })).ok) sent++; s.clock.t += 0.5 * DAY; }
    expect(sent).toBeLessThanOrEqual(2);
  });
});

describe('boundaries', () => {
  let s;
  beforeEach(() => { s = setup(); });

  it('the trial ends exactly on time: open a millisecond before, closed at the end', async () => {
    const c = await s.cafe();
    const { card_id: card } = await c.join();
    s.clock.t += TRIAL_MS - 1;
    expect((await s.call({ action: 'cafeinfo', cafe: c.id })).cafe.open).toBe(true);
    s.clock.t += 1;
    expect((await s.call({ action: 'cafeinfo', cafe: c.id })).cafe.open).toBe(false);
    expect((await s.call({ action: 'join', cafe: c.id })).error).toBe('subscription_needed');
  });

  it('the owner lowers the stamp target below a card\'s count: the card is full and can be given', async () => {
    const c = await s.cafe({ target: 9 });
    const { card_id: card } = await c.join();
    await c.stamp(card, 7);
    await c.owner({ action: 'updatecafe', target: 5 });
    const info = await s.call({ action: 'cardinfo', cafe: c.id, session: c.session, card });
    expect(info.card.full).toBe(true);
    expect((await s.call({ action: 'redeem', cafe: c.id, session: c.session, card, req: s.req() })).ok).toBe(true);
  });

  it('target 1: every stamp is a reward', async () => {
    const c = await s.cafe({ target: 1 });
    const { card_id: card } = await c.join();
    expect((await c.stamp(card, 1)).card.full).toBe(true);
  });

  it('29 February birthdays are still remembered in other years', async () => {
    const c = await s.cafe({ premium: true });
    await c.join({ name: 'Leap', birthday: '02-29' });
    s.clock.t = Date.parse('2027-02-26T10:00:00Z'); // 2027 is not a leap year
    const session = await s.login();
    await s.call({ action: 'adminsetplan', session: await s.login('admin@example.com'), cafe: c.id, extend: 'year' });
    const i = await s.call({ action: 'insights', cafe: c.id, session });
    expect(i.birthdays.map((b) => b.name)).toContain('Leap');
  });

  it('a customer who turns offers off on an iPhone-less card: no more messages queued', async () => {
    const c = await s.cafe({ premium: true });
    const { pass_id: pass } = await c.join({ marketing: true, email: 'a@b.co' });
    const t = new URL((await import('../../worker/src/core.js')).meUrlOf ? (await (await import('../../worker/src/core.js')).meUrlOf(pass, s.deps)) : '').hash.match(/t=([0-9a-f]+)/)[1];
    expect((await s.call({ action: 'updatemydata', pass, t, consent: { marketing: false } })).ok).toBe(true);
    expect((await c.owner({ action: 'sendmessage', header: 'Hi', body: 'Offer' })).error).toBe('no_recipients');
  });
});
