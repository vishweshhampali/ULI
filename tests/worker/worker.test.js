import { describe, it, expect, beforeEach } from 'vitest';
import crypto from 'node:crypto';
import worker, { makeDeps } from '../../worker/src/index.js';
import { handleRequest, base32Encode, parseCardInput, formatShortCode, slugify, decideStamp } from '../../worker/src/core.js';
import { GoogleWalletProvider } from '../../worker/src/wallet.js';
import { verifyGoogleIdToken, resetCertCache, importPrivateKey } from '../../worker/src/google.js';
import { fakeD1 } from './d1.js';

const OWNER = 'owner@example.com';
const OTHER = 'someone@example.com';
const NONCE = 'nonce123';
const idToken = (email) => `good:${email}`;

function fakeWallet() {
  const w = { calls: [], fail: false };
  const rec = (name) => async (...args) => {
    if (w.fail) throw new Error('wallet down 429');
    w.calls.push([name, ...args.map((a) => ({ ...a }))]);
    return name === 'createSaveLink' ? 'https://pay.google.com/gp/v/save/x' : undefined;
  };
  for (const n of ['setupCafe', 'createSaveLink', 'updateCount', 'markRedeemed']) w[n] = rec(n);
  return w;
}

function setup() {
  const env = { DB: fakeD1(), ALLOWED_ORIGINS: 'https://pages.example' };
  const clock = { t: Date.parse('2026-12-02T09:00:00Z') };
  const wallet = fakeWallet();
  const overrides = {
    wallet,
    now: () => clock.t,
    verifyIdToken: async (token, nonce) => (token.startsWith('good:') && nonce === NONCE ? token.slice(5) : null),
  };
  const deps = makeDeps(env, overrides, 'https://w.example');
  const call = (body) => handleRequest(body, deps);
  const tick = (ms) => { clock.t += ms; };

  // Stamping uses the owner's sign-in (one login for everything), so each signed-up café comes with a session.
  const signup = async (name = 'Corner Café', target = 3, email = OWNER) => {
    const r = await call({ action: 'signup', idToken: idToken(email), nonce: NONCE, name, target });
    const { session } = await call({ action: 'login', idToken: idToken(email), nonce: NONCE });
    return { ...r, session, staff: (card, req, stamps) => call({ action: 'stamp', cafe: r.cafe?.id, session, card, req, stamps }) };
  };
  const join = async (cafeId) => {
    const r = await call({ action: 'join', cafe: cafeId });
    const row = env.DB.raw.prepare('SELECT card_id FROM cards ORDER BY rowid DESC LIMIT 1').get();
    return { res: r, cardId: row?.card_id };
  };
  const http = (path, init = {}) => worker.fetch(new Request(`https://w.example${path}`, init), env, {}, overrides);
  return { env, deps, wallet, call, tick, signup, join, http, clock };
}

const rows = (s, sql) => s.env.DB.raw.prepare(sql).all();

describe('ids and codes', () => {
  it('encodes and parses card codes as before', () => {
    expect(base32Encode(new Array(16).fill(255))).toBe('ZZZZZZZZZZZZZZZZZZZZZZZZZW');
    expect(parseCardInput('abcd-efgo')).toEqual({ short: 'ABCDEFG0' });
    expect(parseCardInput('x')).toBeNull();
  });
  it('makes café ids from names', () => {
    expect(slugify('Bean & Leaf Café')).toBe('bean-leaf-cafe');
    expect(slugify('☕')).toBe('cafe');
    expect(slugify('A very long café name that goes on and on')).toHaveLength(24);
  });
});

describe('café sign-up and management', () => {
  let s;
  beforeEach(() => { s = setup(); });

  it('needs a valid Google sign-in', async () => {
    expect(await s.call({ action: 'signup', idToken: 'bad', nonce: NONCE, name: 'X Cafe' })).toEqual({ ok: false, error: 'signin' });
    expect(await s.call({ action: 'signup', idToken: idToken(OWNER), nonce: 'other', name: 'X Cafe' })).toEqual({ ok: false, error: 'signin' });
  });

  it('creates a café the owner can stamp for, and sets up its pass class (no staff link)', async () => {
    const r = await s.signup('Corner Café', 3);
    expect(r.ok).toBe(true);
    expect(r.cafe).toEqual({
      id: expect.any(String), name: 'Corner Café', target: 3, reward: 'A free treat', color: '#5b3a29', logoUrl: null, saveMax: 3, saveDays: 30,
      premium: false, open: true, plan: 'basic', access: 'trial', trialEndsAt: s.clock.t + 30 * 24 * 3600 * 1000, paidUntil: null, graceUntil: null, tap: false, tapVersion: 1,
    });
    expect(r.cafe.id).toMatch(/^corner-cafe-[0-9a-z]{5}$/);
    expect(r).not.toHaveProperty('staffToken');
    const [row] = rows(s, 'SELECT * FROM cafes');
    expect(row.owner_email).toBe(OWNER);
    expect(s.wallet.calls[0][0]).toBe('setupCafe');
    const { cardId } = await s.join(r.cafe.id);
    expect(await r.staff(cardId)).toMatchObject({ ok: true, card: { count: 1, target: 3 } });
  });

  it('checks the name and target', async () => {
    expect((await s.signup('x')).error).toBe('bad_name');
    expect((await s.signup('Good Name', 0)).error).toBe('bad_target');
    expect((await s.signup('Good Name', 21)).error).toBe('bad_target');
  });

  it('limits cafés per owner and sign-ups per hour', async () => {
    for (let i = 0; i < 5; i++) expect((await s.signup(`Cafe ${i}`)).ok).toBe(true);
    expect((await s.signup('Cafe 6')).error).toBe('too_many_cafes');
    s.deps.config.signupsPerHour = 6;
    expect((await s.signup('Cafe 7', 9, OTHER)).ok).toBe(true);
    expect((await s.signup('Cafe 8', 9, OTHER)).error).toBe('busy');
    expect(rows(s, 'SELECT kind FROM alerts')).toEqual([{ kind: 'signups' }]);
  });

  it('owners see and change only their own cafés', async () => {
    const mine = await s.signup('Mine Cafe');
    await s.signup('Theirs Cafe', 9, OTHER);
    const list = await s.call({ action: 'mycafes', idToken: idToken(OWNER), nonce: NONCE });
    expect(list.cafes.map((c) => c.name)).toEqual(['Mine Cafe']);

    const theirs = rows(s, `SELECT id FROM cafes WHERE owner_email = '${OTHER}'`)[0].id;
    expect(await s.call({ action: 'updatecafe', idToken: idToken(OWNER), nonce: NONCE, cafe: theirs, name: 'Hacked' }))
      .toEqual({ ok: false, error: 'not_yours' });
    const up = await s.call({ action: 'updatecafe', idToken: idToken(OWNER), nonce: NONCE, cafe: mine.cafe.id, name: 'Mine Renamed', target: 5 });
    expect(up).toMatchObject({ ok: true, cafe: { name: 'Mine Renamed', target: 5 } });
    expect(s.wallet.calls.at(-1)[0]).toBe('setupCafe');
  });

  it('staff links are gone: no action makes one, and a secret is not accepted for stamping', async () => {
    const r = await s.signup();
    const { cardId } = await s.join(r.cafe.id);
    expect(await s.call({ action: 'newstafflink', idToken: idToken(OWNER), nonce: NONCE, cafe: r.cafe.id })).toEqual({ ok: false, error: 'unknown_action' });
    expect(await s.call({ action: 'stamp', cafe: r.cafe.id, token: 'ANYTHING', card: cardId })).toEqual({ ok: false, error: 'unauthorised' });
  });
});

// A real 1x1 PNG.
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

describe('stay signed in (owner sessions)', () => {
  let s;
  beforeEach(() => { s = setup(); });
  const login = () => s.call({ action: 'login', idToken: idToken(OWNER), nonce: NONCE });

  it('Google sign-in gives a 30-day session that works instead of the ID token', async () => {
    const r = await login();
    expect(r).toEqual({ ok: true, session: expect.stringMatching(/^[0-9A-Z]{48}$/), email: OWNER });
    const [row] = rows(s, 'SELECT * FROM sessions');
    expect(row.token_hash).not.toContain(r.session); // only the hash is stored
    expect(row.expires_at - row.created_at).toBe(30 * 24 * 3600 * 1000);
    expect(await s.call({ action: 'signup', session: r.session, name: 'Corner Cafe', reward: 'Free coffee' })).toMatchObject({ ok: true });
    expect((await s.call({ action: 'mycafes', session: r.session })).cafes).toHaveLength(1);
  });

  it('the signed-in owner can stamp and redeem at their own café without the staff link; nobody else can', async () => {
    const mine = await login();
    const cafe = await s.call({ action: 'signup', session: mine.session, name: 'Corner Cafe', reward: 'Free coffee', target: 1 });
    const { cardId } = await s.join(cafe.cafe.id);
    const asOwner = (action, session) => s.call({ action, cafe: cafe.cafe.id, session, card: cardId });
    expect(await asOwner('stamp', mine.session)).toMatchObject({ ok: true, card: { count: 1, full: true } });
    const theirs = await s.call({ action: 'login', idToken: idToken(OTHER), nonce: NONCE });
    expect(await asOwner('redeem', theirs.session)).toEqual({ ok: false, error: 'unauthorised' });
    expect(await asOwner('redeem', 'MADEUP' + 'A'.repeat(42))).toEqual({ ok: false, error: 'unauthorised' });
    // A Google ID token alone is not accepted for stamping: only the session or the staff link.
    expect(await s.call({ action: 'redeem', cafe: cafe.cafe.id, idToken: idToken(OWNER), nonce: NONCE, card: cardId })).toEqual({ ok: false, error: 'unauthorised' });
    expect(await asOwner('redeem', mine.session)).toMatchObject({ ok: true, card: { count: 0 } });
  });

  it('a session in use renews itself; an unused one still ends after 30 days', async () => {
    const DAY = 24 * 3600 * 1000;
    const a = await login();
    for (let i = 0; i < 4; i++) { // 80 days of regular use
      s.tick(20 * DAY);
      expect((await s.call({ action: 'mycafes', session: a.session })).ok).toBe(true);
    }
    s.tick(31 * DAY);
    expect(await s.call({ action: 'mycafes', session: a.session })).toEqual({ ok: false, error: 'signin' });
  });

  it('sign out everywhere ends every session of the account, and only that account', async () => {
    const phone = await login(), laptop = await login();
    const theirs = await s.call({ action: 'login', idToken: idToken(OTHER), nonce: NONCE });
    expect(await s.call({ action: 'logoutall', session: phone.session })).toEqual({ ok: true, ended: 2 });
    expect((await s.call({ action: 'mycafes', session: laptop.session })).error).toBe('signin');
    expect((await s.call({ action: 'mycafes', session: theirs.session })).ok).toBe(true);
    expect(await s.call({ action: 'logoutall', session: phone.session })).toEqual({ ok: false, error: 'signin' });
  });

  it('a bad Google token gets no session', async () => {
    expect(await s.call({ action: 'login', idToken: 'bad', nonce: NONCE })).toEqual({ ok: false, error: 'signin' });
    expect(rows(s, 'SELECT * FROM sessions')).toHaveLength(0);
  });

  it('sessions end after 30 days, on sign-out, and never work when made up', async () => {
    const a = await login();
    s.tick(30 * 24 * 3600 * 1000 + 1);
    expect(await s.call({ action: 'mycafes', session: a.session })).toEqual({ ok: false, error: 'signin' });
    await s.deps.store.cleanup(s.clock.t);
    expect(rows(s, 'SELECT * FROM sessions')).toHaveLength(0);

    const b = await login();
    expect(await s.call({ action: 'logout', session: b.session })).toEqual({ ok: true });
    expect(await s.call({ action: 'mycafes', session: b.session })).toEqual({ ok: false, error: 'signin' });
    expect(await s.call({ action: 'mycafes', session: 'A'.repeat(48) })).toEqual({ ok: false, error: 'signin' });
    expect(await s.call({ action: 'mycafes', session: "x' OR 1=1" })).toEqual({ ok: false, error: 'signin' });
  });

  it("one owner's session cannot touch another owner's café", async () => {
    const theirs = await s.signup('Theirs Cafe', 9, OTHER);
    const mine = await login();
    expect(await s.call({ action: 'cafecards', session: mine.session, cafe: theirs.cafe.id })).toEqual({ ok: false, error: 'not_yours' });
  });
});

describe('closing a café', () => {
  it('needs the owner and the exact café name, then deletes the café and every card', async () => {
    const s = setup();
    const cafe = await s.signup('Corner Cafe', 3);
    const other = await s.signup('Other Cafe', 3, OTHER);
    await s.join(cafe.cafe.id); await s.join(cafe.cafe.id); await s.join(other.cafe.id);
    const close = (confirmName, email = OWNER) => s.call({ action: 'closecafe', idToken: idToken(email), nonce: NONCE, cafe: cafe.cafe.id, confirmName });

    expect(await close('Corner Cafe', OTHER)).toEqual({ ok: false, error: 'not_yours' });
    expect(await close('Corner')).toEqual({ ok: false, error: 'confirm_name' });
    expect(rows(s, 'SELECT * FROM cafes')).toHaveLength(2);

    expect(await close('  corner   cafe ')).toEqual({ ok: true, removed: 2 });
    expect(rows(s, 'SELECT id FROM cafes')).toEqual([{ id: other.cafe.id }]);
    expect(rows(s, 'SELECT cafe_id FROM cards')).toEqual([{ cafe_id: other.cafe.id }]);
    expect(await s.call({ action: 'join', cafe: cafe.cafe.id })).toEqual({ ok: false, error: 'unknown_cafe' });
    expect(await cafe.staff('ABCD-EFGH')).toEqual({ ok: false, error: 'unauthorised' });
  });
});

describe('café branding', () => {
  let s;
  beforeEach(() => { s = setup(); });
  const signupWith = (extra) => s.call({ action: 'signup', idToken: idToken(OWNER), nonce: NONCE, name: 'Bean Bar', target: 8, ...extra });

  it('saves reward, colour and logo, and puts them on the pass design', async () => {
    const r = await signupWith({ reward: 'Free coffee', color: '#1E6B52', logo: PNG });
    expect(r.cafe).toMatchObject({ reward: 'Free coffee', color: '#1e6b52', logoUrl: `https://w.example/logo/${r.cafe.id}.png?v=1` });
    const [, cafeArg] = s.wallet.calls.find((c) => c[0] === 'setupCafe');
    expect(cafeArg).toMatchObject({ reward: 'Free coffee', color: '#1e6b52', logoUrl: r.cafe.logoUrl });

    const res = await s.http(`/logo/${r.cafe.id}.png`);
    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Type')).toBe('image/png');
    expect(Buffer.from(await res.arrayBuffer()).toString('base64')).toBe(PNG);
    expect((await s.http('/logo/nobody.png')).status).toBe(404);
  });

  it('rejects bad branding', async () => {
    expect((await signupWith({ reward: 'x' })).error).toBe('bad_reward');
    expect((await signupWith({ color: 'red' })).error).toBe('bad_color');
    expect((await signupWith({ logo: btoa('GIF89a not allowed') })).error).toBe('bad_logo');
    expect((await signupWith({ logo: 'not base64!!' })).error).toBe('bad_logo');
    expect(rows(s, 'SELECT * FROM cafes')).toHaveLength(0);
  });

  it('a Wallet failure at sign-up leaves no half-made café', async () => {
    s.wallet.fail = true;
    expect((await signupWith({})).error).toBe('wallet_error');
    expect(rows(s, 'SELECT * FROM cafes')).toHaveLength(0);
  });

  it('changing the logo gives it a new link; other fields stay', async () => {
    const r = await signupWith({ reward: 'Free coffee', logo: PNG });
    const up = await s.call({ action: 'updatecafe', idToken: idToken(OWNER), nonce: NONCE, cafe: r.cafe.id, logo: PNG, color: '#000000' });
    expect(up).toMatchObject({ ok: true, walletSynced: true, cafe: { reward: 'Free coffee', color: '#000000', logoUrl: expect.stringMatching(/\?v=2$/) } });
  });

  it('the public café info shows branding and nothing about the owner', async () => {
    const r = await signupWith({ reward: 'Free coffee' });
    const info = await s.call({ action: 'cafeinfo', cafe: r.cafe.id });
    expect(info).toEqual({ ok: true, cafe: { id: r.cafe.id, name: 'Bean Bar', target: 8, reward: 'Free coffee', color: '#5b3a29', logoUrl: null, saveMax: 3, saveDays: 30, premium: false, open: true, tap: false }, apple: false });
    expect(JSON.stringify(info)).not.toContain('trialEndsAt'); // plan dates are for the owner only
    expect(JSON.stringify(info)).not.toContain(OWNER);
    expect(await s.call({ action: 'cafeinfo', cafe: 'nope' })).toEqual({ ok: false, error: 'unknown_cafe' });
  });

  it('stamps send the branded café to the pass', async () => {
    const r = await signupWith({ reward: 'Free coffee', color: '#112233' });
    const { cardId } = await s.join(r.cafe.id);
    const { session } = await s.call({ action: 'login', idToken: idToken(OWNER), nonce: NONCE });
    await s.call({ action: 'stamp', cafe: r.cafe.id, session, card: cardId });
    const [, , cafeArg] = s.wallet.calls.at(-1);
    expect(cafeArg).toMatchObject({ reward: 'Free coffee', color: '#112233' });
  });
});

describe('join', () => {
  let s, cafe;
  beforeEach(async () => { s = setup(); cafe = await s.signup('Corner Cafe', 9); });

  it('creates a random card only, with the pass', async () => {
    const { res } = await s.join(cafe.cafe.id);
    expect(res).toEqual({ ok: true, link: 'https://pay.google.com/gp/v/save/x' });
    const [card] = rows(s, 'SELECT * FROM cards');
    expect(Object.keys(card)).toEqual(['card_id', 'cafe_id', 'pass_id', 'count', 'redeemed', 'last_stamp_at', 'wallet']); // wallet: which app holds the pass, nothing about the person
    expect(card.wallet).toBe('google');
    expect(card.card_id).toMatch(/^[0-9A-HJKMNP-TV-Z]{26}$/);
  });

  it('unknown café', async () => {
    expect(await s.call({ action: 'join', cafe: 'nope' })).toEqual({ ok: false, error: 'unknown_cafe' });
  });

  it('removes the card and alerts when Wallet fails', async () => {
    s.wallet.fail = true;
    expect((await s.join(cafe.cafe.id)).res).toEqual({ ok: false, error: 'wallet_error' });
    expect(rows(s, 'SELECT * FROM cards')).toHaveLength(0);
    expect(rows(s, 'SELECT kind FROM alerts')).toEqual([{ kind: 'wallet' }]);
  });

  it('refuses floods and alerts once', async () => {
    s.deps.config.joinsPerMinute = 3;
    const res = [];
    for (let i = 0; i < 6; i++) res.push((await s.join(cafe.cafe.id)).res);
    expect(res.filter((r) => r.error === 'busy')).toHaveLength(3);
    expect(rows(s, 'SELECT kind FROM alerts')).toEqual([{ kind: `limit:${cafe.cafe.id}` }]);
  });

  it('alerts on an unusual hour', async () => {
    s.deps.config.alertJoinsPerHour = 4;
    for (let i = 0; i < 6; i++) { await s.join(cafe.cafe.id); s.tick(60_000); }
    expect(rows(s, 'SELECT kind FROM alerts')).toEqual([{ kind: `hour:${cafe.cafe.id}` }]);
  });
});

describe('saved rewards', () => {
  const DAY = 24 * 3600 * 1000;
  let s, cafe, cardId;
  const act = (action, card, extra = {}) => s.call({ action, cafe: cafe.cafe.id, session: cafe.session, card, ...extra });
  const savedRows = () => rows(s, 'SELECT used_at, expires_at FROM saved_rewards');
  // Fills the current card of the pass that `cardId` started; returns that card's ID.
  const fill = async (id) => {
    for (let i = 0; i < 3; i++) {
      const r = await act('stamp', id);
      expect(r.ok).toBe(true);
      s.tick(61_000);
    }
    return id;
  };
  const current = () => rows(s, 'SELECT card_id FROM cards WHERE redeemed = 0 ORDER BY rowid DESC')[0].card_id;

  beforeEach(async () => {
    s = setup();
    cafe = await s.signup('Bean Bar', 3);
    cardId = (await s.join(cafe.cafe.id)).cardId;
  });

  it('cards info: count and saved rewards, nothing changed', async () => {
    expect(await act('cardinfo', cardId)).toEqual({ ok: true, card: { shortCode: formatShortCode(cardId), count: 0, target: 3, full: false },
      reward: 'A free treat', saved: [], canSave: true, saveDays: 30 });
    expect(await s.call({ action: 'cardinfo', cafe: cafe.cafe.id, session: 'WRONG' + 'A'.repeat(43), card: cardId })).toEqual({ ok: false, error: 'unauthorised' });
  });

  it('save a full card for later: new card starts, pass shows it, then use it', async () => {
    await fill(cardId);
    const r = await act('savereward', cardId, { req: 'reqSaveReward0000' });
    expect(r).toMatchObject({ ok: true, rewardSaved: true, card: { count: 0 }, canSave: true, savedUntil: s.clock.t + 30 * DAY });
    expect(r.saved).toEqual([s.clock.t + 30 * DAY]);
    expect(s.wallet.calls.at(-1)[0]).toBe('markRedeemed');
    expect(s.wallet.calls.at(-1)[2].saved).toHaveLength(1);
    const next = current();
    expect(next).not.toBe(cardId);

    // Owner sees it as saved, not given.
    const list = await s.call({ action: 'cafecards', cafe: cafe.cafe.id, idToken: idToken(OWNER), nonce: NONCE });
    expect(list.summary).toMatchObject({ rewards: 0, saved: 1 });
    expect(list.cards.find((c) => c.code === formatShortCode(cardId)).reward).toBe('saved');

    // Next visit: staff see it and give it.
    expect((await act('cardinfo', next)).saved).toHaveLength(1);
    expect(await act('usereward', next, { req: 'reqUseReward00000' })).toMatchObject({ ok: true, rewardUsed: true, saved: [], card: { count: 0 } });
    expect(await act('usereward', next, { req: 'reqUseReward00000' })).toMatchObject({ ok: true, rewardUsed: true }); // retry: same answer
    expect(await act('usereward', next)).toEqual({ ok: false, error: 'no_saved' });
    const after = await s.call({ action: 'cafecards', cafe: cafe.cafe.id, idToken: idToken(OWNER), nonce: NONCE });
    expect(after.summary).toMatchObject({ rewards: 1, saved: 0 });
  });

  it('saving during an order: every item is stamped, the extra go on the new card', async () => {
    await act('stamp', cardId); s.tick(61_000);
    await act('stamp', cardId); s.tick(61_000); // 2 of 3
    const r = await act('stamp', cardId, { stamps: 3, reward: 'save' });
    expect(r).toMatchObject({ ok: true, rewardSaved: true, added: 1, carried: 2, card: { count: 2 } });
    expect(savedRows()).toHaveLength(1);
  });

  it('caps saved rewards at the café limit, and refuses to save when off', async () => {
    await s.call({ action: 'updatecafe', cafe: cafe.cafe.id, idToken: idToken(OWNER), nonce: NONCE, saveMax: 1 });
    await fill(cardId);
    expect((await act('savereward', cardId)).ok).toBe(true);
    const next = current();
    await fill(next);
    expect(await act('savereward', next)).toEqual({ ok: false, error: 'save_full' });
    expect(await act('stamp', next, { reward: 'save' })).toEqual({ ok: false, error: 'save_full' });
    expect((await act('cardinfo', next)).canSave).toBe(false);
    // Giving the reward now still works.
    expect(await act('stamp', next)).toMatchObject({ ok: true, rewardGiven: true });

    await s.call({ action: 'updatecafe', cafe: cafe.cafe.id, idToken: idToken(OWNER), nonce: NONCE, saveMax: 0 });
    expect((await act('cardinfo', current())).canSave).toBe(false);
  });

  it('saved rewards expire after the café\'s number of days', async () => {
    await s.call({ action: 'updatecafe', cafe: cafe.cafe.id, idToken: idToken(OWNER), nonce: NONCE, saveDays: 7 });
    await fill(cardId);
    await act('savereward', cardId);
    const next = current();
    s.tick(7 * DAY + 1);
    expect((await act('cardinfo', next)).saved).toEqual([]);
    expect(await act('usereward', next)).toEqual({ ok: false, error: 'no_saved' });
    const list = await s.call({ action: 'cafecards', cafe: cafe.cafe.id, idToken: idToken(OWNER), nonce: NONCE });
    expect(list.cards.find((c) => c.code === formatShortCode(cardId)).reward).toBe('expired');
  });

  it('café settings stay within the limits', async () => {
    const set = (f) => s.call({ action: 'updatecafe', cafe: cafe.cafe.id, idToken: idToken(OWNER), nonce: NONCE, ...f });
    for (const bad of [{ saveMax: 4 }, { saveMax: -1 }, { saveMax: 1.5 }, { saveDays: 6 }, { saveDays: 91 }, { saveDays: 'x' }]) {
      expect(await set(bad)).toEqual({ ok: false, error: 'bad_save' });
    }
    expect((await set({ saveMax: 2, saveDays: 60 })).cafe).toMatchObject({ saveMax: 2, saveDays: 60 });
    expect((await s.call({ action: 'cafeinfo', cafe: cafe.cafe.id })).cafe).toMatchObject({ saveMax: 2, saveDays: 60 });
  });

  it('removing a card or closing the café deletes its saved rewards too', async () => {
    await fill(cardId);
    await act('savereward', cardId);
    await s.call({ action: 'removecard', cafe: cafe.cafe.id, idToken: idToken(OWNER), nonce: NONCE, code: formatShortCode(current()) });
    expect(savedRows()).toHaveLength(0);
    const other = (await s.join(cafe.cafe.id)).cardId;
    await fill(other);
    await act('savereward', other);
    await s.call({ action: 'closecafe', cafe: cafe.cafe.id, idToken: idToken(OWNER), nonce: NONCE, confirmName: 'Bean Bar' });
    expect(savedRows()).toHaveLength(0);
  });
});

describe('stamp', () => {
  let s, cafe, cardId;
  beforeEach(async () => { s = setup(); cafe = await s.signup('Corner Cafe', 9); cardId = (await s.join(cafe.cafe.id)).cardId; });

  it('stamps by full ID or short code and updates the pass', async () => {
    expect(await cafe.staff(cardId)).toEqual({ ok: true, walletSynced: true, added: 1, reward: 'A free treat', saved: [], canSave: true, saveDays: 30,
      card: { shortCode: formatShortCode(cardId), count: 1, target: 9, full: false } });
    s.tick(61_000);
    expect(await cafe.staff(formatShortCode(cardId).toLowerCase())).toMatchObject({ ok: true, card: { count: 2 } });
    expect(s.wallet.calls.at(-1)[0]).toBe('updateCount');
  });

  it('adds several stamps in one go, capped at the target, and a retry does not add more', async () => {
    expect(await cafe.staff(cardId, 'reqTwoStamps0000', 2)).toMatchObject({ ok: true, added: 2, card: { count: 2, full: false } });
    expect(await cafe.staff(cardId, 'reqTwoStamps0000', 2)).toMatchObject({ ok: true, added: 2, card: { count: 2 } }); // same request: same answer
    s.tick(61_000);
    expect(await cafe.staff(cardId, undefined, 7)).toMatchObject({ ok: true, added: 7, reward: 'A free treat', card: { count: 9, full: true } });
    for (const bad of [0, 11, 1.5, 'x']) {
      expect(await cafe.staff(cardId, undefined, bad)).toEqual({ ok: false, error: 'bad_stamps' });
    }
  });

  it('decideStamp: several stamps at once, never past the target; the 1-minute guard still applies', () => {
    const base = { cardId: 'X', cafeId: 'cafe-a', count: 2, redeemed: false, lastStampAt: 0 };
    expect(decideStamp(base, 'cafe-a', 9, 61_000, 60_000, 2)).toEqual({ ok: true, count: 4, reward: false, carry: 0 });
    expect(decideStamp({ ...base, count: 8 }, 'cafe-a', 9, 61_000, 60_000, 1)).toEqual({ ok: true, count: 9, reward: false, carry: 0 });
    // 8 of 9 and 4 items: 1 stamp fills the card, 1 item is the reward, 2 go on the next card.
    expect(decideStamp({ ...base, count: 8 }, 'cafe-a', 9, 61_000, 60_000, 4)).toEqual({ ok: true, count: 9, reward: true, carry: 2 });
    // A full card scanned again: the first item is the reward.
    expect(decideStamp({ ...base, count: 9 }, 'cafe-a', 9, 61_000, 60_000, 1)).toEqual({ ok: true, count: 9, reward: true, carry: 0 });
    expect(decideStamp({ ...base, count: 0 }, 'cafe-a', 3, 61_000, 60_000, 10)).toEqual({ ok: false, error: 'too_many' });
    expect(decideStamp({ ...base, lastStampAt: 1000 }, 'cafe-a', 9, 30_000, 60_000, 2)).toEqual({ ok: false, error: 'too_soon' });
  });

  it('blocks a second stamp within a minute', async () => {
    await cafe.staff(cardId);
    s.tick(59_000);
    expect(await cafe.staff(cardId)).toEqual({ ok: false, error: 'too_soon' });
  });

  it('rejects other cafés, bad secrets and bad codes', async () => {
    const other = await s.signup('Other Cafe', 3, OTHER);
    expect(await other.staff(cardId)).toEqual({ ok: false, error: 'wrong_cafe' });
    expect(await other.staff(formatShortCode(cardId))).toEqual({ ok: false, error: 'not_found' });
    expect(await s.call({ action: 'stamp', cafe: cafe.cafe.id, session: 'nope', card: cardId })).toEqual({ ok: false, error: 'unauthorised' });
    expect(await cafe.staff('hello!')).toEqual({ ok: false, error: 'bad_code' });
  });

  it('a full card says so; the next scan gives the reward and starts a new card', async () => {
    for (let i = 0; i < 8; i++) { await cafe.staff(cardId); s.tick(61_000); }
    expect(await cafe.staff(cardId)).toMatchObject({ ok: true, card: { count: 9, full: true } });
    s.tick(61_000);
    const r = await cafe.staff(cardId);
    expect(r).toMatchObject({ ok: true, rewardGiven: true, added: 0, carried: 0, card: { count: 0, full: false } });
    expect(rows(s, 'SELECT count, redeemed FROM cards ORDER BY rowid')).toEqual([{ count: 9, redeemed: 1 }, { count: 0, redeemed: 0 }]);
    expect(s.wallet.calls.at(-1)[0]).toBe('markRedeemed');
  });

  it('8 of 9 and 4 items: card completed, one item free, 2 stamps carried to the new card on the same pass', async () => {
    for (let i = 0; i < 8; i++) { await cafe.staff(cardId); s.tick(61_000); }
    const r = await cafe.staff(cardId, 'reqFourItems0000', 4);
    expect(r).toMatchObject({ ok: true, rewardGiven: true, added: 1, carried: 2, card: { count: 2, target: 9 } });
    expect(await cafe.staff(cardId, 'reqFourItems0000', 4)).toEqual(r); // a retry gives the same answer, nothing more
    const cards = rows(s, 'SELECT card_id, pass_id, count, redeemed FROM cards ORDER BY rowid');
    expect(cards.map((c) => [c.count, c.redeemed])).toEqual([[9, 1], [2, 0]]);
    expect(cards[0].pass_id).toBe(cards[1].pass_id);
    expect(r.card.shortCode).toBe(formatShortCode(cards[1].card_id));
    // The old card (and an old screenshot of it) is done.
    s.tick(61_000);
    expect(await cafe.staff(cardId)).toEqual({ ok: false, error: 'redeemed' });
  });

  it('keeps the stamp when Wallet fails, and alerts once', async () => {
    s.wallet.fail = true;
    expect(await cafe.staff(cardId)).toMatchObject({ ok: true, walletSynced: false, card: { count: 1 } });
    s.tick(61_000);
    await cafe.staff(cardId);
    expect(rows(s, 'SELECT kind FROM alerts')).toEqual([{ kind: 'wallet' }]);
  });

  it('a stale write is refused, so two staff phones cannot both count one stamp', async () => {
    const card = await s.deps.store.getCard(cardId);
    expect(await s.deps.store.stampIf(card, 1, s.clock.t)).toBe(true);
    expect(await s.deps.store.stampIf(card, 1, s.clock.t)).toBe(false);
  });
});

describe('safe retries', () => {
  const REQ = 'a1b2c3d4e5f60718293a4b5c6d7e8f90';
  let s, cafe, cardId;
  beforeEach(async () => { s = setup(); cafe = await s.signup('Corner Cafe', 9); cardId = (await s.join(cafe.cafe.id)).cardId; });

  it('the same request ID gets the first answer, never a second stamp', async () => {
    const first = await cafe.staff(cardId, REQ);
    s.tick(120_000);
    expect(await cafe.staff(cardId, REQ)).toEqual(first);
    expect(rows(s, 'SELECT count FROM cards')[0].count).toBe(1);
  });

  it('a repeat while the first is still running is told to retry', async () => {
    await s.deps.store.claimRequest(`stamp:${cafe.cafe.id}:${REQ}`, s.clock.t);
    expect(await cafe.staff(cardId, REQ)).toEqual({ ok: false, error: 'in_progress' });
  });

  it('old requests are cleaned up after 10 minutes', async () => {
    await cafe.staff(cardId, REQ);
    await s.deps.store.cleanup(s.clock.t + 11 * 60_000);
    expect(rows(s, 'SELECT * FROM requests')).toHaveLength(0);
  });
});

describe('redeem', () => {
  let s, cafe, cardId;
  const fill = async () => { for (let i = 0; i < 3; i++) { await cafe.staff(cardId); s.tick(61_000); } };
  const redeem = (req) => s.call({ action: 'redeem', cafe: cafe.cafe.id, session: cafe.session, card: cardId, req });
  beforeEach(async () => { s = setup(); cafe = await s.signup('Corner Cafe', 3); cardId = (await s.join(cafe.cafe.id)).cardId; });

  it('refuses a card that is not full', async () => {
    expect(await redeem()).toEqual({ ok: false, error: 'not_full' });
  });

  it('issues a fresh card on the same pass; the old one is kept as history', async () => {
    await fill();
    const r = await redeem();
    expect(r).toMatchObject({ ok: true, walletSynced: true, card: { count: 0, target: 3 } });
    const all = rows(s, 'SELECT * FROM cards ORDER BY rowid');
    expect(all).toHaveLength(2);
    expect(all[0]).toMatchObject({ card_id: cardId, redeemed: 1, count: 3 });
    expect(all[1]).toMatchObject({ pass_id: all[0].pass_id, redeemed: 0, count: 0 });
    expect(s.wallet.calls.at(-1)[0]).toBe('markRedeemed');
    expect(await cafe.staff(cardId)).toEqual({ ok: false, error: 'redeemed' }); // old screenshot
  });

  it('two redeems at once give one reward', async () => {
    await fill();
    const both = await Promise.all([redeem('r1r1r1r1r1r1r1r1r1r1'), redeem('r2r2r2r2r2r2r2r2r2r2')]);
    expect(both.filter((r) => r.ok)).toHaveLength(1);
    expect(rows(s, 'SELECT * FROM cards')).toHaveLength(2);
  });
});

describe('café owner: cards, download data, removal, alerts', () => {
  let s, cafe;
  const owner = (body, email = OWNER) => s.call({ idToken: idToken(email), nonce: NONCE, ...body });
  beforeEach(async () => { s = setup(); cafe = await s.signup('Corner Cafe', 2); });

  it('gives the owner totals and one row per card, short codes only', async () => {
    const a = (await s.join(cafe.cafe.id)).cardId;
    const b = (await s.join(cafe.cafe.id)).cardId;
    await cafe.staff(a); s.tick(61_000); await cafe.staff(a); s.tick(61_000);
    await s.call({ action: 'redeem', cafe: cafe.cafe.id, session: cafe.session, card: a });
    await cafe.staff(b);
    const r = await owner({ action: 'cafecards', cafe: cafe.cafe.id });
    expect(r.summary).toEqual({ customers: 2, collecting: 2, stamps: 3, rewards: 1, saved: 0 });
    expect(r.cards).toHaveLength(3);
    expect(r.cards.find((c) => c.code === formatShortCode(a))).toMatchObject({ count: 2, redeemed: true, reward: 'given' });
    expect(JSON.stringify(r)).not.toContain(a);
    expect(JSON.stringify(r)).not.toContain(b);
    const passA = rows(s, `SELECT pass_id FROM cards WHERE card_id = '${a}'`)[0].pass_id;
    expect(r.cards.filter((c) => c.customer === passA.slice(0, 6))).toHaveLength(2); // card and its fresh card
  });

  it('only the owner can see or remove cards', async () => {
    await s.join(cafe.cafe.id);
    expect(await owner({ action: 'cafecards', cafe: cafe.cafe.id }, OTHER)).toEqual({ ok: false, error: 'not_yours' });
    expect(await owner({ action: 'removecard', cafe: cafe.cafe.id, code: 'ABCD-EFGH' }, OTHER)).toEqual({ ok: false, error: 'not_yours' });
    expect(await s.call({ action: 'cafecards', cafe: cafe.cafe.id, idToken: 'bad', nonce: NONCE })).toEqual({ ok: false, error: 'signin' });
  });

  it("removes a customer's card and its finished cards when they ask", async () => {
    const keep = (await s.join(cafe.cafe.id)).cardId;
    const gone = (await s.join(cafe.cafe.id)).cardId;
    for (let i = 0; i < 2; i++) { await cafe.staff(gone); s.tick(61_000); }
    const fresh = await s.call({ action: 'redeem', cafe: cafe.cafe.id, session: cafe.session, card: gone });
    expect(await owner({ action: 'removecard', cafe: cafe.cafe.id, code: fresh.card.shortCode.toLowerCase() })).toEqual({ ok: true, removed: 2 });
    expect(rows(s, 'SELECT card_id FROM cards')).toEqual([{ card_id: keep }]);
    expect(await owner({ action: 'removecard', cafe: cafe.cafe.id, code: fresh.card.shortCode })).toEqual({ ok: false, error: 'not_found' });
    expect(await owner({ action: 'removecard', cafe: cafe.cafe.id, code: 'nonsense!' })).toEqual({ ok: false, error: 'bad_code' });
  });

  it('shows recent alerts on the admin page only, never in the café dashboard', async () => {
    s.deps.config.adminEmails = ['admin@example.com'];
    await s.deps.store.addAlert('wallet', 'Google Wallet calls are failing', 'details', s.clock.t, 1000);
    expect((await owner({ action: 'mycafes' })).alerts).toBeUndefined();
    expect((await owner({ action: 'admincafes' })).error).toBe('not_admin');
    expect((await owner({ action: 'mycafes' }, 'admin@example.com')).alerts).toBeUndefined();
    const admin = await owner({ action: 'admincafes' }, 'admin@example.com');
    expect(admin.alerts).toEqual([{ kind: 'wallet', subject: 'Google Wallet calls are failing', body: 'details', createdAt: s.clock.t }]);
    s.tick(8 * 24 * 3600 * 1000);
    expect((await owner({ action: 'admincafes' }, 'admin@example.com')).alerts).toEqual([]);
  });
});

describe('HTTP endpoints', () => {
  let s;
  beforeEach(() => { s = setup(); });

  it('answers the pages with CORS only for allowed origins', async () => {
    const ok = await s.http('/api', { method: 'POST', headers: { Origin: 'https://pages.example' }, body: '{"action":"join","cafe":"x"}' });
    expect(ok.headers.get('Access-Control-Allow-Origin')).toBe('https://pages.example');
    expect(await ok.json()).toEqual({ ok: false, error: 'unknown_cafe' });
    const other = await s.http('/api', { method: 'POST', headers: { Origin: 'https://evil.example' }, body: '{}' });
    expect(other.headers.get('Access-Control-Allow-Origin')).toBeNull();
    expect((await s.http('/api', { method: 'POST', body: '{nope' })).status).toBe(400);
    expect((await s.http('/nothing-here')).status).toBe(404);
    // The old address still answers, for pages opened before the move.
    expect(await (await s.http('/', { method: 'POST', body: '{"action":"join","cafe":"x"}' })).json()).toEqual({ ok: false, error: 'unknown_cafe' });
  });

  it('has no internal endpoints any more', async () => {
    expect((await s.http('/internal/import', { method: 'POST', headers: { Authorization: 'Bearer svc-secret' }, body: '{"cafes":[],"cards":[]}' })).status).toBe(404);
  });
});

// ---------- real crypto: Wallet JWTs and Google sign-in ----------

const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const PEM = privateKey.export({ type: 'pkcs8', format: 'pem' });

describe('GoogleWalletProvider', () => {
  it('signs the save link, patches silently, and shows the grid picture', async () => {
    const sent = [];
    const fetchFn = async (url, init) => {
      sent.push({ url, method: init.method, body: init.body && typeof init.body === 'string' ? JSON.parse(init.body) : null });
      const body = url.includes('oauth2') ? '{"access_token":"tok"}' : '{}';
      return new Response(body, { status: 200 });
    };
    const w = GoogleWalletProvider({
      issuerId: '338', saKeyJson: JSON.stringify({ client_email: `sa${Math.random()}@x`, private_key: PEM }),
      logoUrl: 'https://p/logo.png', gridBaseUrl: 'https://p/assets/grid', fetchFn,
    });
    const cafe = { id: 'corner-cafe', name: 'Corner', target: 3, reward: 'Free coffee', color: '#112233', logoUrl: 'https://w/logo/corner-cafe.png?v=1' };
    await w.setupCafe(cafe);
    const cls = sent.find((x) => x.url.endsWith('/loyaltyClass')).body;
    expect(cls).toMatchObject({ hexBackgroundColor: '#112233', programLogo: { sourceUri: { uri: cafe.logoUrl } },
      textModulesData: [{ id: 'reward', header: 'Reward', body: 'Collect 3 stamps, get Free coffee.' }] });
    const card = { cardId: 'ABCDEFGHJKMNPQRSTVWXYZ0123', passId: 'PASS', count: 0 };
    const link = await w.createSaveLink(card, cafe);
    const [h, p, sig] = link.split('/save/')[1].split('.');
    expect(crypto.verify('sha256', Buffer.from(`${h}.${p}`), publicKey, Buffer.from(sig, 'base64url'))).toBe(true);
    expect(JSON.parse(Buffer.from(p, 'base64url'))).toMatchObject({ aud: 'google', typ: 'savetowallet' });
    const created = sent.find((x) => x.url.endsWith('/loyaltyObject'));
    expect(created.body).toMatchObject({ id: '338.PASS', classId: '338.cafe_corner_cafe', barcode: { value: card.cardId, alternateText: 'ABCD-EFGH' } });

    await w.updateCount({ ...card, count: 2 }, cafe);
    const patch = sent.at(-1);
    expect(patch.method).toBe('PATCH');
    expect(patch.body).toEqual({
      loyaltyPoints: { label: 'Stamps', balance: { string: '2 / 3' } },
      secondaryLoyaltyPoints: { label: 'Reward', balance: { string: 'Free coffee' } },
      heroImage: { sourceUri: { uri: 'https://p/assets/grid/3-2.png' }, contentDescription: { defaultValue: { language: 'en', value: '2 of 3 stamps' } } },
      textModulesData: [],
      linksModuleData: { uris: [] },
    });
    // A full card says so on the pass.
    await w.updateCount({ ...card, count: 3 }, cafe);
    expect(sent.at(-1).body).toMatchObject({
      secondaryLoyaltyPoints: { label: 'Reward ready!', balance: { string: 'Free coffee' } },
      textModulesData: [{ id: 'status', header: 'Card complete!', body: 'Show this card at the counter to collect your reward: Free coffee.' }],
    });
    // Saved rewards show on the pass with the date the first one runs out.
    await w.updateCount({ ...card, count: 0, saved: [{ expiresAt: Date.UTC(2027, 0, 10) }, { expiresAt: Date.UTC(2027, 1, 1) }] }, cafe);
    expect(sent.at(-1).body.textModulesData).toEqual([
      { id: 'saved', header: 'Saved rewards: 2', body: 'Free coffee. Ask at the counter. Use by 10 Jan 2027 (the first one).' },
    ]);
    // ...and on the front, in place of the reward line.
    expect(sent.at(-1).body.secondaryLoyaltyPoints).toEqual({ label: 'Saved rewards: 2', balance: { string: 'Free coffee, until 10 Jan' } });
    await w.updateCount({ ...card, count: 1, saved: [{ expiresAt: Date.UTC(2027, 0, 10) }] }, cafe);
    expect(sent.at(-1).body.secondaryLoyaltyPoints).toEqual({ label: 'Saved reward', balance: { string: 'Free coffee, until 10 Jan' } });
    // The café's saving rule is in the pass details.
    await w.setupCafe({ ...cafe, saveMax: 3, saveDays: 30 });
    expect(sent.at(-1).body.textModulesData[0].body).toBe(
      'Collect 3 stamps, get Free coffee. You can save a reward for later: it lasts 30 days, and you can keep up to 3.');
    await w.setupCafe({ ...cafe, saveMax: 0, saveDays: 30 });
    expect(sent.at(-1).body.textModulesData[0].body).toBe('Collect 3 stamps, get Free coffee.');
    expect(sent.filter((x) => x.url.includes('oauth2'))).toHaveLength(1); // token reused
  });
});

it('a missing Wallet key breaks only Wallet calls, not the pages or the rest of the API', async () => {
  const env = { DB: fakeD1() };
  const res = await worker.fetch(new Request('https://w.example/api', { method: 'POST', body: '{"action":"cafeinfo","cafe":"x"}' }), env, {});
  expect(await res.json()).toEqual({ ok: false, error: 'unknown_cafe' });
  const w = GoogleWalletProvider({ issuerId: '1', saKeyJson: undefined, fetchFn: async () => new Response('{}') });
  await expect(w.setupCafe({ id: 'a', name: 'A', target: 3 })).rejects.toThrow('SA_KEY_JSON');
});

describe('Google sign-in token check', () => {
  const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'k1', alg: 'RS256', use: 'sig' };
  const fetchFn = async () => new Response(JSON.stringify({ keys: [jwk] }), { status: 200 });
  const now = Date.parse('2026-12-02T09:00:00Z');
  const base = { iss: 'https://accounts.google.com', aud: 'client-1', exp: now / 1000 + 600, nonce: NONCE, email: 'Owner@Example.com', email_verified: true };
  const check = (t, nonce = NONCE) => verifyGoogleIdToken(t, nonce, { clientId: 'client-1', fetchFn, nowMs: now });
  beforeEach(resetCertCache);

  it('accepts a valid token and returns the email in lower case', async () => {
    const key = await importPrivateKey(PEM);
    const head = Buffer.from(JSON.stringify({ alg: 'RS256', kid: 'k1' })).toString('base64url');
    const body = Buffer.from(JSON.stringify(base)).toString('base64url');
    const sig = Buffer.from(await crypto.webcrypto.subtle.sign('RSASSA-PKCS1-v1_5', key, Buffer.from(`${head}.${body}`))).toString('base64url');
    expect(await check(`${head}.${body}.${sig}`)).toBe('owner@example.com');
    expect(await check(`${head}.${body}.${sig}`, 'wrong-nonce')).toBeNull();
  });

  it('rejects bad signatures, audiences, expiry and unverified emails', async () => {
    const sign = async (claims, pem = PEM) => {
      const key = await importPrivateKey(pem);
      const head = Buffer.from(JSON.stringify({ alg: 'RS256', kid: 'k1' })).toString('base64url');
      const body = Buffer.from(JSON.stringify(claims)).toString('base64url');
      const sig = Buffer.from(await crypto.webcrypto.subtle.sign('RSASSA-PKCS1-v1_5', key, Buffer.from(`${head}.${body}`))).toString('base64url');
      return `${head}.${body}.${sig}`;
    };
    const otherPem = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' });
    expect(await check(await sign(base, otherPem))).toBeNull();
    expect(await check(await sign({ ...base, aud: 'someone-else' }))).toBeNull();
    expect(await check(await sign({ ...base, exp: now / 1000 - 1 }))).toBeNull();
    expect(await check(await sign({ ...base, email_verified: false }))).toBeNull();
    expect(await check(await sign({ ...base, iss: 'https://evil.example' }))).toBeNull();
    expect(await check('not.a.token')).toBeNull();
  });
});

describe('speed check (TIMING)', () => {
  it('logs step names and milliseconds only, and sends Server-Timing', async () => {
    const logs = [];
    const orig = console.log;
    console.log = (m) => logs.push(m);
    try {
      const env = { DB: fakeD1(), TIMING: '1' };
      const res = await worker.fetch(new Request('https://w.example/api', { method: 'POST', body: JSON.stringify({ action: 'cafeinfo', cafe: 'no-such-cafe' }) }), env, {});
      expect(res.headers.get('Server-Timing')).toMatch(/0-db\.getCafe;dur=\d+, total;dur=\d+/);
      const line = JSON.parse(logs.find((l) => String(l).includes('"timing"')));
      expect(line).toMatchObject({ timing: 'cafeinfo', result: 'unknown_cafe' });
      expect(line.steps[0]).toMatch(/^db\.getCafe \d+$/);
      expect(String(logs)).not.toContain('no-such-cafe'); // never the request's values
    } finally { console.log = orig; }
  });

  it('a scan check takes 2 database trips and a stamp 4; the stored answer for retries is written after the reply', async () => {
    const s = setup();
    const { cafe, session } = await s.signup();
    const { cardId } = await s.join(cafe.id);
    s.env.TIMING = '1';
    const orig = console.log;
    console.log = () => {};
    try {
      const pending = [];
      const post = async (body) => {
        const res = await worker.fetch(new Request('https://w.example/api', { method: 'POST', body: JSON.stringify(body) }), s.env, { waitUntil: (p) => pending.push(p) }, { wallet: s.wallet, now: s.deps.now });
        const db = (res.headers.get('Server-Timing') || '').split(', ').map((x) => x.replace(/^\d+-/, '').split(';')[0]).filter((n) => n.startsWith('db.'));
        return { answer: await res.json(), db };
      };
      const info = await post({ action: 'cardinfo', cafe: cafe.id, session, card: cardId });
      expect(info.answer.ok).toBe(true);
      expect(info.db).toEqual(['db.cafeOfSession', 'db.cardWithSaved']);
      const req = 'R'.repeat(20);
      const st = await post({ action: 'stamp', cafe: cafe.id, session, card: cardId, req });
      expect(st.answer).toMatchObject({ ok: true, added: 1 });
      expect(st.db.filter((n) => n !== 'db.finishRequest')).toEqual(['db.cafeOfSession', 'db.claimRequest', 'db.cardWithSaved', 'db.stampIf']);
      expect(pending.length).toBeGreaterThan(0);
      await Promise.all(pending);
      // A retry gets the first answer back and adds nothing.
      expect((await post({ action: 'stamp', cafe: cafe.id, session, card: cardId, req })).answer).toEqual(st.answer);
      expect(rows(s, `SELECT count FROM cards WHERE card_id = '${cardId}'`)).toEqual([{ count: 1 }]);
    } finally { console.log = orig; }
  });
});
