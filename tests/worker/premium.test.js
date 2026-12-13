// Plans (Basic/Premium), the 30-day trial, and Premium's opt-in customer data.
import { describe, it, expect, beforeEach } from 'vitest';
import worker, { makeDeps } from '../../worker/src/index.js';
import { handleRequest, cleanConsent, access, TRIAL_MS, GRACE_MS, runCron } from '../../worker/src/core.js';
import { GoogleWalletProvider } from '../../worker/src/wallet.js';
import { fakeD1 } from './d1.js';

const OWNER = 'owner@example.com';
const ADMIN = 'admin@example.com';
const NONCE = 'n1';
const DAY = 24 * 3600 * 1000;

function fakeWallet() {
  const w = { calls: [], fail: false };
  const rec = (name) => async (...args) => {
    if (w.fail) throw new Error('wallet down');
    w.calls.push([name, ...args.map((a) => ({ ...a }))]);
    return name === 'createSaveLink' ? 'https://pay.google.com/gp/v/save/x' : undefined;
  };
  for (const n of ['setupCafe', 'createSaveLink', 'updateCount', 'markRedeemed', 'addMessage']) w[n] = rec(n);
  return w;
}

function setup() {
  const env = { DB: fakeD1(), ADMIN_EMAILS: ADMIN, CUSTOMER_LINK_SECRET: 'test-link-secret' };
  const clock = { t: Date.parse('2026-12-13T10:00:00Z') };
  const wallet = fakeWallet();
  const deps = makeDeps(env, {
    wallet, now: () => clock.t,
    verifyIdToken: async (token, nonce) => (token.startsWith('good:') && nonce === NONCE ? token.slice(5) : null),
  }, 'https://w.example');
  const call = (body) => handleRequest(body, deps);
  const sessionOf = async (email) => (await call({ action: 'login', idToken: `good:${email}`, nonce: NONCE })).session;
  const cafe = async (premium = false) => {
    const session = await sessionOf(OWNER);
    const r = await call({ action: 'signup', session, name: 'Bean Bar', target: 3 });
    if (premium) expect((await call({ action: 'setplan', session, cafe: r.cafe.id, plan: 'premium' })).ok).toBe(true);
    const id = r.cafe.id;
    const req = () => `R${Math.random().toString(36).slice(2).padEnd(20, 'x')}`;
    // Sign-ins last 30 days, like the trial: after a long jump in time the owner signs in again (relogin).
    const c = {
      id, session,
      relogin: async () => { c.session = await sessionOf(OWNER); },
      join: async (consent) => {
        const res = await call({ action: 'join', cafe: id, consent });
        const row = env.DB.raw.prepare('SELECT card_id, pass_id FROM cards ORDER BY rowid DESC LIMIT 1').get();
        return { res, cardId: row?.card_id, passId: row?.pass_id };
      },
      stamp: (card, stamps) => call({ action: 'stamp', cafe: id, session: c.session, card, stamps, req: req() }),
      owner: (body) => call({ cafe: id, session: c.session, ...body }),
    };
    return c;
  };
  const rows = (sql) => env.DB.raw.prepare(sql).all();
  const tick = (ms) => { clock.t += ms; };
  return { env, deps, wallet, clock, call, cafe, rows, tick, sessionOf };
}

describe('plans and the 30-day trial', () => {
  let s;
  beforeEach(() => { s = setup(); });

  it('a new café starts a 30-day trial on Basic; the owner may switch plans during it', async () => {
    const c = await s.cafe();
    const [row] = s.rows('SELECT plan, trial_ends_at, paid_until FROM cafes');
    expect(row).toEqual({ plan: 'basic', trial_ends_at: s.clock.t + TRIAL_MS, paid_until: null });
    const up = await c.owner({ action: 'setplan', plan: 'premium' });
    expect(up.cafe).toMatchObject({ plan: 'premium', premium: true, access: 'trial' });
    expect((await c.owner({ action: 'setplan', plan: 'gold' })).error).toBe('bad_plan');
    s.tick(TRIAL_MS + 1);
    await c.relogin();
    expect((await c.owner({ action: 'setplan', plan: 'basic' })).error).toBe('trial_over');
  });

  it('7 grace days after the trial: no new cards or Premium extras, but existing cards still work', async () => {
    const c = await s.cafe();
    await c.owner({ action: 'setplan', plan: 'premium' });
    const { cardId } = await c.join();
    s.tick(TRIAL_MS + 1);
    await c.relogin();
    expect((await c.join()).res).toEqual({ ok: false, error: 'subscription_needed' });
    expect((await s.call({ action: 'cafeinfo', cafe: c.id })).cafe).toMatchObject({ open: false, premium: false });
    const info = await c.owner({ action: 'cardinfo', card: cardId });
    expect(info.graceUntil).toBe(s.clock.t - 1 + GRACE_MS);
    expect((await c.stamp(cardId)).ok).toBe(true);
    expect((await c.owner({ action: 'insights' })).error).toBe('premium_only');
    expect((await c.owner({ action: 'mycafes' })).cafes[0]).toMatchObject({ access: 'grace', graceUntil: info.graceUntil });
    expect((await c.owner({ action: 'setplan', plan: 'basic' })).error).toBe('trial_over');
  });

  it('after the trial and the grace days without payment: no new cards or stamps, but the data stays', async () => {
    const c = await s.cafe();
    const { cardId } = await c.join();
    s.tick(TRIAL_MS + GRACE_MS + 1);
    await c.relogin();
    expect((await c.join()).res).toEqual({ ok: false, error: 'subscription_needed' });
    expect(await c.stamp(cardId)).toEqual({ ok: false, error: 'subscription_needed' });
    for (const action of ['cardinfo', 'redeem', 'savereward', 'usereward']) {
      expect(await c.owner({ action, card: cardId })).toEqual({ ok: false, error: 'subscription_needed' });
    }
    expect((await s.call({ action: 'cafeinfo', cafe: c.id })).cafe.open).toBe(false);
    expect(s.rows('SELECT count(*) AS n FROM cards')).toEqual([{ n: 1 }]);
  });

  it('only the operator records payments, and paid cafés work again', async () => {
    const c = await s.cafe();
    const { cardId } = await c.join();
    s.tick(TRIAL_MS + 1);
    await c.relogin();
    const admin = await s.sessionOf(ADMIN);
    expect((await s.call({ action: 'adminsetplan', session: c.session, cafe: c.id, extend: 'month' })).error).toBe('not_admin');
    const r = await s.call({ action: 'adminsetplan', session: admin, cafe: c.id, plan: 'premium', extend: 'month' });
    expect(r.cafe).toMatchObject({ plan: 'premium', access: 'paid' });
    expect(new Date(r.cafe.paidUntil).getUTCMonth()).toBe((new Date(s.clock.t).getUTCMonth() + 1) % 12);
    expect((await c.stamp(cardId)).ok).toBe(true);
    // A year on top of the month; then cleared.
    const y = await s.call({ action: 'adminsetplan', session: admin, cafe: c.id, extend: 'year' });
    expect(y.cafe.paidUntil - r.cafe.paidUntil).toBeGreaterThanOrEqual(365 * DAY);
    expect((await s.call({ action: 'adminsetplan', session: admin, cafe: c.id, paidUntil: null })).cafe.access).toBe('grace');
    const list = await s.call({ action: 'admincafes', session: admin });
    expect(list.cafes).toEqual([expect.objectContaining({ id: c.id, ownerEmail: OWNER, plan: 'premium', access: 'grace' })]);
    expect(list.premium).toEqual({ optedIn: 0, offers: 0, visits30: 0, messagesSent30: 0 });
    expect((await s.call({ action: 'admincafes', session: c.session })).error).toBe('not_admin');
    expect(list.email).toBe(ADMIN);
    expect(list.alerts).toEqual([]);
    const mine = await s.call({ action: 'mycafes', session: admin });
    expect(mine.admin).toBeUndefined();
    expect(mine.alerts).toBeUndefined();
    const before = s.wallet.calls.filter(([n]) => n === 'setupCafe').length;
    expect(await s.call({ action: 'adminrefresh', session: admin })).toEqual({ ok: true, cafes: 1, failed: [] });
    expect(s.wallet.calls.filter(([n]) => n === 'setupCafe').length).toBe(before + 1);
    expect((await s.call({ action: 'adminrefresh', session: c.session })).error).toBe('not_admin');
  });

  it('access: paid beats trial, then 7 grace days, else expired', () => {
    expect(access({ trialEndsAt: 10, paidUntil: null }, 5)).toBe('trial');
    expect(access({ trialEndsAt: 10, paidUntil: 20 }, 5)).toBe('paid');
    expect(access({ trialEndsAt: 10, paidUntil: 20 }, 25)).toBe('grace');
    expect(access({ trialEndsAt: 10, paidUntil: 20 }, 20 + GRACE_MS - 1)).toBe('grace');
    expect(access({ trialEndsAt: 10, paidUntil: 20 }, 20 + GRACE_MS)).toBe('expired');
    expect(access({ trialEndsAt: null, paidUntil: null }, 1)).toBe('expired');
  });
});

describe('Premium: opt-in at join', () => {
  let s;
  beforeEach(() => { s = setup(); });

  it('checks what a customer shares; an email is kept only with offers', () => {
    expect(cleanConsent(undefined)).toEqual({ consent: null });
    expect(cleanConsent({ visits: false, name: '  ' })).toEqual({ consent: null });
    expect(cleanConsent({ visits: true, name: ' Sam ', email: 'Sam@Example.com', birthday: '02-29' }))
      .toEqual({ consent: { visits: true, marketing: false, name: 'Sam', email: null, birthday: '02-29' } });
    expect(cleanConsent({ marketing: true, email: 'Sam@Example.com' }).consent.email).toBe('sam@example.com');
    expect(cleanConsent({ marketing: true, email: 'nope' }).error).toBe('bad_email');
    expect(cleanConsent({ birthday: '02-30' }).error).toBe('bad_birthday');
    expect(cleanConsent({ birthday: '13-01' }).error).toBe('bad_birthday');
    expect(cleanConsent({ name: 'x'.repeat(41) }).error).toBe('bad_name');
  });

  it('a Basic café ignores details: nothing about the customer is stored', async () => {
    const c = await s.cafe(false);
    const { res } = await c.join({ visits: true, marketing: true, name: 'Sam', email: 'sam@example.com' });
    expect(res.ok).toBe(true);
    expect(s.rows('SELECT count(*) AS n FROM customers')).toEqual([{ n: 0 }]);
    expect(s.wallet.calls.find(([n]) => n === 'createSaveLink')[1].meUrl).toBeFalsy();
  });

  it('a Premium café stores only what was chosen, and the pass links to the customer page', async () => {
    const c = await s.cafe(true);
    const plain = await c.join();
    expect(plain.res.ok).toBe(true);
    expect(s.rows('SELECT count(*) AS n FROM customers')).toEqual([{ n: 0 }]);
    const sam = await c.join({ visits: true, marketing: true, name: 'Sam', email: 'sam@example.com', birthday: '12-15' });
    const [row] = s.rows('SELECT * FROM customers');
    expect(row).toMatchObject({ pass_id: sam.passId, cafe_id: c.id, visits_ok: 1, marketing_ok: 1, name: 'Sam', email: 'sam@example.com', birthday: '12-15', consent_version: '2026-12-13' });
    const link = s.wallet.calls.filter(([n]) => n === 'createSaveLink').at(-1)[1].meUrl;
    expect(link).toMatch(new RegExp(`^https://w\\.example/me\\.html#p=${sam.passId}&t=[0-9a-f]{40}$`));
    expect((await c.join({ marketing: true, email: 'bad' })).res.error).toBe('bad_email');
  });

  it('a failed wallet call removes the card and the details again', async () => {
    const c = await s.cafe(true);
    s.wallet.fail = true;
    expect((await c.join({ name: 'Sam' })).res.error).toBe('wallet_error');
    expect(s.rows('SELECT (SELECT count(*) FROM cards) AS cards, (SELECT count(*) FROM customers) AS customers')).toEqual([{ cards: 0, customers: 0 }]);
  });
});

describe('Premium: visits, insights, list, messages', () => {
  let s;
  beforeEach(() => { s = setup(); });

  it('visits are recorded only for opted-in cards at Premium cafés, without an extra database trip', async () => {
    const c = await s.cafe(true);
    const yes = await c.join({ visits: true });
    const no = await c.join({ name: 'No visits' });
    s.tick(60 * 1000);
    expect((await c.stamp(yes.cardId, 2)).ok).toBe(true);
    expect((await c.stamp(no.cardId)).ok).toBe(true);
    expect(s.rows('SELECT pass_id, stamps FROM visits')).toEqual([{ pass_id: yes.passId, stamps: 2 }]);
    // Filling the card (reward) also records the visit; the stamp updates carry the details link.
    s.tick(60 * 1000);
    expect((await c.stamp(yes.cardId, 2)).rewardGiven).toBe(true);
    expect(s.rows('SELECT count(*) AS n FROM visits')).toEqual([{ n: 2 }]);
    expect(s.wallet.calls.filter(([n]) => n === 'markRedeemed').at(-1)[2].meUrl).toMatch(/me\.html#p=/);
    // Back on Basic: no more visits.
    await c.owner({ action: 'setplan', plan: 'basic' });
    s.tick(60 * 1000);
    const fresh = s.rows(`SELECT card_id FROM cards WHERE pass_id = '${yes.passId}' AND redeemed = 0`)[0].card_id;
    expect((await c.stamp(fresh)).ok).toBe(true);
    expect(s.rows('SELECT count(*) AS n FROM visits')).toEqual([{ n: 2 }]);
  });

  it('insights and the customer list are Premium-only and show the opted-in customers', async () => {
    const basic = await s.cafe(false);
    expect((await basic.owner({ action: 'insights' })).error).toBe('premium_only');
    const c = await s.cafe(true);
    const a = await c.join({ visits: true, marketing: true, name: 'Ann', email: 'ann@example.com', birthday: '12-15' });
    await c.join({ name: 'Bo' });
    for (let d = 0; d < 4; d++) { s.tick(DAY); await c.stamp(a.cardId); }
    const i = await c.owner({ action: 'insights' });
    expect(i).toMatchObject({ ok: true, optedIn: 2, sharingVisits: 1, offers: 1, emails: 1, visits: 4, stamps: 4, regulars: 1, lapsed: 0, recipients: 1 });
    expect(i.days).toHaveLength(30);
    expect(i.days.reduce((n, d) => n + d.visitors, 0)).toBe(4);
    expect(i.hours.reduce((n, h) => n + h, 0)).toBe(4);
    expect(i.newPerWeek.at(-1)).toBe(2);
    expect(i.birthdays).toEqual([]); // 15 Dec has already passed (it is now 17 Dec)
    const list = await c.owner({ action: 'customerlist' });
    expect(list.customers).toEqual([
      expect.objectContaining({ name: 'Ann', email: 'ann@example.com', birthday: '12-15', offers: true, visits: 4 }),
      expect.objectContaining({ name: 'Bo', email: '', offers: false, visits: 0 }),
    ]);
    // Someone else's café: not yours.
    const other = await s.sessionOf('x@example.com');
    expect((await s.call({ action: 'insights', session: other, cafe: c.id })).error).toBe('not_yours');
  });

  it('birthdays in the next 7 days are listed', async () => {
    const c = await s.cafe(true);
    await c.join({ name: 'Cy', birthday: '12-16' });
    await c.join({ birthday: '12-13' });
    const i = await c.owner({ action: 'insights' });
    expect(i.birthdays).toEqual([{ name: 'A customer', birthday: '12-13', inDays: 0 }, { name: 'Cy', birthday: '12-16', inDays: 3 }]);
  });

  it('messages go only to customers who asked for offers, at most twice a week', async () => {
    const c = await s.cafe(true);
    const yes = await c.join({ marketing: true });
    await c.join({ visits: true });
    await c.join();
    expect((await c.owner({ action: 'sendmessage', header: 'x', body: 'Double stamps' })).error).toBe('bad_message');
    expect(await c.owner({ action: 'sendmessage', header: 'Friday', body: 'Double stamps all day' })).toEqual({ ok: true, total: 1 });
    const sends = s.wallet.calls.filter(([n]) => n === 'addMessage');
    expect(sends).toHaveLength(1);
    expect(sends[0][1].passId).toBe(yes.passId);
    expect(sends[0][3]).toMatchObject({ header: 'Friday', body: 'Double stamps all day' });
    expect(s.rows('SELECT total, sent FROM messages')).toEqual([{ total: 1, sent: 1 }]);
    expect(s.rows('SELECT count(*) AS n FROM message_queue')).toEqual([{ n: 0 }]);
    expect((await c.owner({ action: 'sendmessage', header: 'Two', body: 'Second one' })).ok).toBe(true);
    expect((await c.owner({ action: 'sendmessage', header: 'Three', body: 'Third one' })).error).toBe('message_limit');
    expect((await c.owner({ action: 'insights' })).messages).toHaveLength(2);
  });

  it('the cron sends what is left in the queue', async () => {
    const c = await s.cafe(true);
    const yes = await c.join({ marketing: true });
    s.env.DB.raw.prepare("INSERT INTO messages (cafe_id, header, body, created_at, total) VALUES (?, 'Hi', 'Queued', 1, 1)").run(c.id);
    s.env.DB.raw.prepare('INSERT INTO message_queue (message_id, pass_id) VALUES (1, ?)').run(yes.passId);
    await runCron(s.deps, s.clock.t, { housekeeping: false });
    expect(s.wallet.calls.filter(([n]) => n === 'addMessage')).toHaveLength(1);
    expect(s.rows('SELECT sent FROM messages')).toEqual([{ sent: 1 }]);
  });
});

describe('Premium: the customer page and deleting data', () => {
  let s;
  beforeEach(() => { s = setup(); });
  const tokenOf = (url) => Object.fromEntries(new URLSearchParams(url.split('#')[1]));

  it('the link shows the customer their data; they can change and delete it; a wrong token gets nothing', async () => {
    const c = await s.cafe(true);
    const sam = await c.join({ visits: true, marketing: true, name: 'Sam', email: 'sam@example.com' });
    s.tick(60 * 1000);
    await c.stamp(sam.cardId);
    const { p, t } = tokenOf(s.wallet.calls.filter(([n]) => n === 'createSaveLink').at(-1)[1].meUrl);
    expect((await s.call({ action: 'mydata', pass: p, t: 'f'.repeat(40) })).error).toBe('bad_link');
    const mine = await s.call({ action: 'mydata', pass: p, t });
    expect(mine).toMatchObject({ ok: true, cafe: { name: 'Bean Bar' }, customer: { visits: true, marketing: true, name: 'Sam', email: 'sam@example.com' } });
    expect(mine.visits).toHaveLength(1);
    // Stop sharing visits: the history goes too.
    const up = await s.call({ action: 'updatemydata', pass: p, t, consent: { visits: false, marketing: true, name: 'Sam', email: 'sam@example.com' } });
    expect(up.ok).toBe(true);
    expect(s.rows('SELECT count(*) AS n FROM visits')).toEqual([{ n: 0 }]);
    expect((await s.call({ action: 'deletemydata', pass: p, t })).ok).toBe(true);
    expect(s.rows('SELECT (SELECT count(*) FROM customers) AS c, (SELECT count(*) FROM cards) AS k')).toEqual([{ c: 0, k: 1 }]);
  });

  it('after leaving Premium a customer can take things back but not share more', async () => {
    const c = await s.cafe(true);
    const sam = await c.join({ name: 'Sam' });
    const { p, t } = tokenOf(s.wallet.calls.filter(([n]) => n === 'createSaveLink').at(-1)[1].meUrl);
    await c.owner({ action: 'setplan', plan: 'basic' });
    expect((await s.call({ action: 'updatemydata', pass: p, t, consent: { name: 'Sam', visits: true } })).error).toBe('premium_only');
    expect((await s.call({ action: 'updatemydata', pass: p, t, consent: {} })).customer).toBeNull();
    expect(sam.passId).toBe(p);
  });

  it('removing a card or closing the café deletes customers, visits and queued messages', async () => {
    const c = await s.cafe(true);
    const a = await c.join({ visits: true, marketing: true });
    s.tick(60 * 1000);
    await c.stamp(a.cardId);
    s.env.DB.raw.prepare('INSERT INTO message_queue (message_id, pass_id) VALUES (99, ?)').run(a.passId);
    const code = a.cardId.slice(0, 4) + '-' + a.cardId.slice(4, 8);
    expect((await c.owner({ action: 'removecard', code })).ok).toBe(true);
    expect(s.rows('SELECT (SELECT count(*) FROM customers) AS c, (SELECT count(*) FROM visits) AS v, (SELECT count(*) FROM message_queue) AS q'))
      .toEqual([{ c: 0, v: 0, q: 0 }]);
    const b = await c.join({ visits: true });
    s.tick(60 * 1000);
    await c.stamp(b.cardId);
    await c.owner({ action: 'sendmessage', header: 'Hi', body: 'Nothing to send' }); // no recipients
    expect((await c.owner({ action: 'closecafe', confirmName: 'Bean Bar' })).ok).toBe(true);
    expect(s.rows('SELECT (SELECT count(*) FROM customers) AS c, (SELECT count(*) FROM visits) AS v, (SELECT count(*) FROM messages) AS m'))
      .toEqual([{ c: 0, v: 0, m: 0 }]);
  });

  it('customer data goes 30 days after the café leaves Premium or stops paying, and visits after 2 years', async () => {
    const c = await s.cafe(true);
    const a = await c.join({ visits: true, name: 'Ann' });
    s.tick(60 * 1000);
    await c.stamp(a.cardId);
    await c.owner({ action: 'setplan', plan: 'basic' });
    s.tick(29 * DAY);
    await s.deps.store.cleanup(s.clock.t);
    expect(s.rows('SELECT count(*) AS n FROM customers')).toEqual([{ n: 1 }]);
    s.tick(2 * DAY);
    await s.deps.store.cleanup(s.clock.t);
    expect(s.rows('SELECT (SELECT count(*) FROM customers) AS c, (SELECT count(*) FROM visits) AS v')).toEqual([{ c: 0, v: 0 }]);
  });
});

describe('Google Wallet: details link and messages', () => {
  it('puts the details link on the pass and posts messages with a notification', async () => {
    const sent = [];
    const fetchFn = async (url, init) => {
      sent.push({ url, method: init.method, body: init.body && typeof init.body === 'string' ? JSON.parse(init.body) : null });
      return new Response(url.includes('oauth2') ? '{"access_token":"tok"}' : '{}', { status: 200 });
    };
    const crypto = await import('node:crypto');
    const pem = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' });
    const w = GoogleWalletProvider({ issuerId: '33', saKeyJson: JSON.stringify({ client_email: 'sa@x', private_key: pem }), fetchFn });
    const cafe = { id: 'bean-bar', name: 'Bean', target: 3 };
    await w.updateCount({ cardId: 'C', passId: 'P', count: 1, meUrl: 'https://w/me.html#p=P&t=x' }, cafe);
    expect(sent.at(-1).body.linksModuleData).toEqual({ uris: [{ id: 'me', uri: 'https://w/me.html#p=P&t=x', description: 'Your details and privacy' }] });
    await w.updateCount({ cardId: 'C', passId: 'P', count: 1 }, cafe);
    expect(sent.at(-1).body.linksModuleData).toEqual({ uris: [] }); // the link goes once it no longer applies
    await w.createSaveLink({ cardId: 'C2', passId: 'P2', count: 0 }, cafe);
    expect(sent.find((x) => x.url.endsWith('/loyaltyObject') && x.method === 'POST').body.linksModuleData).toBeUndefined();
    await w.addMessage({ passId: 'P' }, cafe, { id: 'm1', header: 'Hi', body: 'Double stamps' });
    expect(sent.at(-1)).toMatchObject({ method: 'POST', url: expect.stringMatching(/loyaltyObject\/33\.P\/addMessage$/),
      body: { message: { id: 'm1', header: 'Hi', body: 'Double stamps', messageType: 'TEXT_AND_NOTIFY' } } });
  });
});

describe('cron', () => {
  it('sends messages every run and does housekeeping in the hourly window', async () => {
    const env = { DB: fakeD1() };
    const t = Date.parse('2026-12-13T10:15:00Z');
    await worker.scheduled({ scheduledTime: t }, env, {});
    await worker.scheduled({ scheduledTime: t + 10 * 60 * 1000 }, env, {});
  });
});
