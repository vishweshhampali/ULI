/**
 * Pure logic and request handlers. Everything with side effects comes in through `deps`,
 * so this runs unchanged under Vitest.
 *
 * deps = {
 *   store            D1Store (see store.js)
 *   wallet           WalletProvider {setupCafe, createSaveLink, updateCount, markRedeemed}
 *   now()            ms since epoch
 *   newId()          26-char Crockford base32 (128 random bits)
 *   newSecret()      32-char Crockford base32 (160 random bits)
 *   sha256Hex(s)     async
 *   verifyIdToken(token, nonce) async -> verified email (lowercase) | null   (Google sign-in)
 *   config           {publicBase (this Worker's URL, for logo links), minStampIntervalMs, joinsPerMinute, alertJoinsPerHour, signupsPerHour, maxCafesPerOwner,
 *                     adminEmails: [] (these accounts also see the service's alerts on start.html)}
 * }
 */

export const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
export const CARD_ID_LEN = 26;
export const SHORT_LEN = 8;
export const DEFAULT_TARGET = 9;
export const CAFE_ID_RE = /^[a-z0-9-]{2,40}$/;
const REQ_ID_RE = /^[A-Za-z0-9]{16,64}$/;
const ALERT_QUIET_MS = 6 * 3600 * 1000;

export const DEFAULT_CONFIG = {
  minStampIntervalMs: 60 * 1000,
  joinsPerMinute: 60,
  alertJoinsPerHour: 100,
  signupsPerHour: 30,
  maxCafesPerOwner: 5,
  adminEmails: [],
};
const ALERTS_SHOWN_MS = 7 * 24 * 3600 * 1000;

// ---------- ids and codes ----------

export function base32Encode(bytes) {
  let out = '', value = 0, bits = 0;
  for (const b of bytes) {
    value = (value << 8) | (b & 255);
    bits += 8;
    while (bits >= 5) { out += CROCKFORD[(value >>> (bits - 5)) & 31]; bits -= 5; }
    value &= (1 << bits) - 1;
  }
  if (bits > 0) out += CROCKFORD[(value << (5 - bits)) & 31];
  return out;
}

export function normalizeCode(input) {
  return String(input || '').toUpperCase().replace(/[\s-]/g, '').replace(/O/g, '0').replace(/[IL]/g, '1');
}

/** Scanned card ID or typed short code -> {cardId} | {short} | null. */
export function parseCardInput(input) {
  const s = normalizeCode(input);
  if (!/^[0-9A-HJKMNP-TV-Z]+$/.test(s)) return null;
  if (s.length === CARD_ID_LEN) return { cardId: s };
  if (s.length === SHORT_LEN) return { short: s };
  return null;
}

export const formatShortCode = (cardId) => `${cardId.slice(0, 4)}-${cardId.slice(4, SHORT_LEN)}`;

/** "Bean & Leaf Café" -> "bean-leaf-cafe" (ASCII, max 24 chars). */
export function slugify(name) {
  const s = String(name).normalize('NFKD').replace(/[̀-ͯ]/g, '').toLowerCase()
    .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 24).replace(/-+$/, '');
  return s.length >= 2 ? s : 'cafe';
}

/**
 * n items bought in one go. Items fill the card first. If there are more items than empty slots,
 * one of them is the reward (a reward is never stamped) and the rest start the next card (carry).
 * A full card scanned again: the first item is the reward.
 */
export function decideStamp(card, cafeId, target, nowMs, minIntervalMs, n = 1, save = false) {
  if (!card) return { ok: false, error: 'not_found' };
  if (card.cafeId !== cafeId) return { ok: false, error: 'wrong_cafe' };
  if (card.redeemed) return { ok: false, error: 'redeemed' };
  // last_stamp_at is also set when a card is created, so the guard applies only once stamped.
  if (card.count > 0 && card.lastStampAt && nowMs - card.lastStampAt < minIntervalMs) return { ok: false, error: 'too_soon' };
  const room = Math.max(0, target - card.count);
  if (n <= room) return { ok: true, count: card.count + n, reward: false, carry: 0 };
  // Saving the reward for later: every item in this order is paid for, so every item is stamped.
  const carry = save ? n - room : n - room - 1;
  if (carry >= target) return { ok: false, error: 'too_many' };
  return { ok: true, count: target, reward: true, carry };
}

export function decideRedeem(card, cafeId, target) {
  if (!card) return { ok: false, error: 'not_found' };
  if (card.cafeId !== cafeId) return { ok: false, error: 'wrong_cafe' };
  if (card.redeemed) return { ok: false, error: 'redeemed' };
  if (card.count < target) return { ok: false, error: 'not_full' };
  return { ok: true };
}

const cardView = (card, cafe) => ({
  shortCode: formatShortCode(card.cardId),
  count: card.count,
  target: cafe.target,
  full: card.count >= cafe.target,
});

// ---------- entry point ----------

export async function handleRequest(body, deps) {
  body = body && typeof body === 'object' ? body : {};
  const cfg = { ...DEFAULT_CONFIG, ...deps.config };
  const d = { ...deps, config: cfg };
  switch (body.action) {
    case 'join': return join(body, d);
    case 'stamp': return stamp(body, d);
    case 'redeem': return redeem(body, d);
    case 'cardinfo': return cardInfo(body, d);
    case 'savereward': return saveReward(body, d);
    case 'usereward': return useReward(body, d);
    case 'signup': return signup(body, d);
    case 'mycafes': return myCafes(body, d);
    case 'updatecafe': return updateCafe(body, d);
    case 'cafecards': return cafeCards(body, d);
    case 'removecard': return removeCard(body, d);
    case 'cafeinfo': return cafeInfo(body, d);
    case 'login': return login(body, d);
    case 'logout': return logout(body, d);
    case 'logoutall': return logoutAll(body, d);
    case 'closecafe': return closeCafe(body, d);
    default: return { ok: false, error: 'unknown_action' };
  }
}

async function alert(deps, kind, subject, body) {
  try { await deps.store.addAlert(kind, subject, body, deps.now(), ALERT_QUIET_MS); } catch { /* never fail a request over an alert */ }
}

async function walletCall(deps, name, fn) {
  try {
    await fn();
    return true;
  } catch (e) {
    await alert(deps, 'wallet', 'Google Wallet calls are failing',
      `A call to Google Wallet (${name}) failed:\n${String(e?.message || e).slice(0, 300)}\n\n` +
      'Stamps are still saved; passes catch up on the next stamp once Wallet works again.');
    return false;
  }
}

// ---------- customers ----------

/** The wallet a card lives in: Apple Wallet (iPhone) or Google Wallet. Every wallet call goes through it. */
const walletOf = (card, deps) => (card.wallet === 'apple' ? deps.apple : deps.wallet);

async function join(body, deps) {
  const apple = body.wallet === 'apple';
  if (apple && !deps.apple) return { ok: false, error: 'no_apple' };
  const cafe = await deps.store.getCafe(String(body.cafe || ''));
  if (!cafe) return { ok: false, error: 'unknown_cafe' };
  const now = deps.now();
  const perMinute = await deps.store.bump(`join:${cafe.id}:${Math.floor(now / 60000)}`, now + 120000);
  const perHour = await deps.store.bump(`joinh:${cafe.id}:${Math.floor(now / 3600000)}`, now + 7200000);
  if (perMinute > deps.config.joinsPerMinute) {
    await alert(deps, `limit:${cafe.id}`, `Join limit hit at ${cafe.id}`,
      `More than ${deps.config.joinsPerMinute} new cards were requested for "${cafe.id}" within one minute. Extra requests are refused.`);
    return { ok: false, error: 'busy' };
  }
  if (perHour === deps.config.alertJoinsPerHour) {
    await alert(deps, `hour:${cafe.id}`, `Unusual number of new cards at ${cafe.id}`,
      `${perHour} new cards were created for "${cafe.id}" within one hour. A normal café sees a handful.`);
  }
  const card = { cardId: deps.newId(), cafeId: cafe.id, passId: deps.newId(), count: 0, redeemed: false, lastStampAt: now, wallet: apple ? 'apple' : 'google' };
  await deps.store.insertCard(card);
  let link;
  const ok = await walletCall(deps, 'createSaveLink', async () => { link = await walletOf(card, deps).createSaveLink(card, branded(cafe, deps)); });
  if (!ok) {
    await deps.store.deleteCard(card.cardId);
    if (apple) await deps.store.deleteApplePass(card.passId);
    return { ok: false, error: 'wallet_error' };
  }
  return { ok: true, link };
}

// ---------- stamping (at the till) ----------

/** Who may stamp: the café's owner, signed in on this phone (one login for everything; no staff links). */
async function authCafe(body, deps) {
  if (!body.session) return null;
  const r = await ownedCafe({ session: body.session, cafe: body.cafe }, deps);
  return r.cafe || null;
}

async function findCard(parsed, cafe, store) {
  if (parsed.cardId) return { card: await store.getCard(parsed.cardId) };
  const matches = await store.findByShort(cafe.id, parsed.short);
  if (matches.length > 1) return { error: 'ambiguous' };
  return { card: matches[0] || null };
}

/**
 * Runs `work` at most once per request ID. A repeat gets the first answer; a repeat that
 * arrives while the first is still running is told to retry ('in_progress').
 */
async function once(body, cafe, deps, work) {
  const key = REQ_ID_RE.test(String(body.req || '')) ? `${body.action}:${cafe.id}:${body.req}` : null;
  if (!key) return work();
  const claim = await deps.store.claimRequest(key, deps.now());
  if (claim.state === 'done') return claim.answer;
  if (claim.state === 'running') return { ok: false, error: 'in_progress' };
  try {
    const answer = await work();
    await deps.store.finishRequest(key, answer);
    return answer;
  } catch (e) {
    await deps.store.dropRequest(key);
    throw e;
  }
}

const MAX_STAMPS_AT_ONCE = 10;
const DAY_MS = 24 * 3600 * 1000;
// Saved rewards: each café picks within these limits.
export const SAVE_LIMITS = { maxSaved: 3, minDays: 7, maxDays: 90 };
const canSave = (cafe, saved) => cafe.saveMax > 0 && saved.length < cafe.saveMax;
/** What the staff screen needs about a pass's saved rewards: their expiry times, and whether one more may be saved. */
const passInfo = (saved, cafe) => ({ saved: saved.map((s) => s.expiresAt), canSave: canSave(cafe, saved), saveDays: cafe.saveDays });

/** Staff scanned a card: its count and saved rewards, before choosing what to do. Changes nothing. */
async function cardInfo(body, deps) {
  const cafe = await authCafe(body, deps);
  if (!cafe) return { ok: false, error: 'unauthorised' };
  const parsed = parseCardInput(body.card);
  if (!parsed) return { ok: false, error: 'bad_code' };
  const found = await findCard(parsed, cafe, deps.store);
  if (found.error) return { ok: false, error: found.error };
  const card = found.card;
  if (!card) return { ok: false, error: 'not_found' };
  if (card.cafeId !== cafe.id) return { ok: false, error: 'wrong_cafe' };
  if (card.redeemed) return { ok: false, error: 'redeemed' };
  const saved = await deps.store.savedOfPass(card.passId, deps.now());
  return { ok: true, card: cardView(card, cafe), reward: branded(cafe, deps).reward, ...passInfo(saved, cafe) };
}

/** A full card: keep its reward for a later visit and start the next card. */
async function saveReward(body, deps) {
  const cafe = await authCafe(body, deps);
  if (!cafe) return { ok: false, error: 'unauthorised' };
  const parsed = parseCardInput(body.card);
  if (!parsed) return { ok: false, error: 'bad_code' };
  return once(body, cafe, deps, async () => {
    const found = await findCard(parsed, cafe, deps.store);
    if (found.error) return { ok: false, error: found.error };
    const old = found.card;
    const d = decideRedeem(old, cafe.id, cafe.target);
    if (!d.ok) return d;
    const now = deps.now();
    if (!canSave(cafe, await deps.store.savedOfPass(old.passId, now))) return { ok: false, error: 'save_full' };
    const save = { expiresAt: now + cafe.saveDays * DAY_MS };
    const fresh = { cardId: deps.newId(), cafeId: cafe.id, passId: old.passId, count: 0, redeemed: false, lastStampAt: now, wallet: old.wallet };
    if (!(await deps.store.completeAndCarry(old, fresh, cafe.target, now, save))) return { ok: false, error: 'redeemed' };
    const saved = await deps.store.savedOfPass(old.passId, now);
    const synced = await walletCall(deps, 'markRedeemed', () => walletOf(old, deps).markRedeemed({ ...old, redeemed: true }, { ...fresh, saved }, branded(cafe, deps)));
    return { ok: true, card: cardView(fresh, cafe), rewardSaved: true, savedUntil: save.expiresAt, reward: branded(cafe, deps).reward, ...passInfo(saved, cafe), walletSynced: synced };
  });
}

/** Give one saved reward (the one that expires first). */
async function useReward(body, deps) {
  const cafe = await authCafe(body, deps);
  if (!cafe) return { ok: false, error: 'unauthorised' };
  const parsed = parseCardInput(body.card);
  if (!parsed) return { ok: false, error: 'bad_code' };
  return once(body, cafe, deps, async () => {
    const found = await findCard(parsed, cafe, deps.store);
    if (found.error) return { ok: false, error: found.error };
    const card = found.card;
    if (!card) return { ok: false, error: 'not_found' };
    if (card.cafeId !== cafe.id) return { ok: false, error: 'wrong_cafe' };
    if (card.redeemed) return { ok: false, error: 'redeemed' };
    const now = deps.now();
    if (!(await deps.store.useSaved(card.passId, now))) return { ok: false, error: 'no_saved' };
    const saved = await deps.store.savedOfPass(card.passId, now);
    const synced = await walletCall(deps, 'updateCount', () => walletOf(card, deps).updateCount({ ...card, saved }, branded(cafe, deps)));
    return { ok: true, card: cardView(card, cafe), rewardUsed: true, reward: branded(cafe, deps).reward, ...passInfo(saved, cafe), walletSynced: synced };
  });
}

async function stamp(body, deps) {
  const cafe = await authCafe(body, deps);
  if (!cafe) return { ok: false, error: 'unauthorised' };
  const parsed = parseCardInput(body.card);
  if (!parsed) return { ok: false, error: 'bad_code' };
  const n = body.stamps === undefined ? 1 : body.stamps;
  if (!Number.isInteger(n) || n < 1 || n > MAX_STAMPS_AT_ONCE) return { ok: false, error: 'bad_stamps' };
  const saveMode = body.reward === 'save';

  return once(body, cafe, deps, async () => {
    for (let attempt = 0; attempt < 3; attempt++) {
      const found = await findCard(parsed, cafe, deps.store);
      if (found.error) return { ok: false, error: found.error };
      const card = found.card;
      const now = deps.now();
      const d = decideStamp(card, cafe.id, cafe.target, now, deps.config.minStampIntervalMs, n, saveMode);
      if (!d.ok) return d;
      const added = d.count - card.count;
      const reward = branded(cafe, deps).reward;
      if (d.reward) {
        // Fill the card, then give the reward (or save it) and start the next card with the carried stamps, all at once.
        if (saveMode && !canSave(cafe, await deps.store.savedOfPass(card.passId, now))) return { ok: false, error: 'save_full' };
        const save = saveMode ? { expiresAt: now + cafe.saveDays * DAY_MS } : null;
        const full = { ...card, count: d.count, redeemed: true, lastStampAt: now };
        const fresh = { cardId: deps.newId(), cafeId: cafe.id, passId: card.passId, count: d.carry, redeemed: false, lastStampAt: now, wallet: card.wallet };
        if (!(await deps.store.completeAndCarry(card, fresh, cafe.target, now, save))) continue;
        const saved = await deps.store.savedOfPass(card.passId, now);
        const synced = await walletCall(deps, 'markRedeemed', () => walletOf(card, deps).markRedeemed(full, { ...fresh, saved }, branded(cafe, deps)));
        return {
          ok: true, card: cardView(fresh, cafe), added, carried: d.carry, reward,
          ...(save ? { rewardSaved: true, savedUntil: save.expiresAt } : { rewardGiven: true }),
          ...passInfo(saved, cafe), walletSynced: synced,
        };
      }
      if (!(await deps.store.stampIf(card, d.count, now))) continue; // changed under us: read again
      const updated = { ...card, count: d.count, lastStampAt: now };
      const saved = await deps.store.savedOfPass(card.passId, now);
      const synced = await walletCall(deps, 'updateCount', () => walletOf(card, deps).updateCount({ ...updated, saved }, branded(cafe, deps)));
      return { ok: true, card: cardView(updated, cafe), added, reward, ...passInfo(saved, cafe), walletSynced: synced };
    }
    return { ok: false, error: 'in_progress' };
  });
}

async function redeem(body, deps) {
  const cafe = await authCafe(body, deps);
  if (!cafe) return { ok: false, error: 'unauthorised' };
  const parsed = parseCardInput(body.card);
  if (!parsed) return { ok: false, error: 'bad_code' };

  return once(body, cafe, deps, async () => {
    const found = await findCard(parsed, cafe, deps.store);
    if (found.error) return { ok: false, error: found.error };
    const old = found.card;
    const d = decideRedeem(old, cafe.id, cafe.target);
    if (!d.ok) return d;
    // Same wallet pass, new card ID and barcode: an old screenshot is refused from now on.
    const fresh = { cardId: deps.newId(), cafeId: cafe.id, passId: old.passId, count: 0, redeemed: false, lastStampAt: deps.now(), wallet: old.wallet };
    if (!(await deps.store.redeemSwap(old, fresh, cafe.target))) return { ok: false, error: 'redeemed' };
    const saved = await deps.store.savedOfPass(old.passId, deps.now());
    const synced = await walletCall(deps, 'markRedeemed', () => walletOf(old, deps).markRedeemed({ ...old, redeemed: true }, { ...fresh, saved }, branded(cafe, deps)));
    return { ok: true, card: cardView(fresh, cafe), ...passInfo(saved, cafe), walletSynced: synced };
  });
}

// ---------- café owners (Google sign-in) ----------

const SESSION_MS = 30 * 24 * 3600 * 1000;
const SESSION_RE = /^[0-9A-Z]{40,64}$/;

/** The signed-in owner's email: from a session token, or (first sign-in) a Google ID token. */
async function owner(body, deps) {
  if (body.session) {
    const token = String(body.session);
    if (!SESSION_RE.test(token)) return null;
    // A session in use renews itself, so a phone at the till that stamps every day stays signed in.
    const now = deps.now();
    return deps.store.sessionEmail(await deps.sha256Hex(token), now, now + SESSION_MS);
  }
  return deps.verifyIdToken(String(body.idToken || ''), String(body.nonce || ''));
}

/** Google sign-in -> a 30-day session. Only a hash of the token is stored. */
async function login(body, deps) {
  const email = await deps.verifyIdToken(String(body.idToken || ''), String(body.nonce || ''));
  if (!email) return { ok: false, error: 'signin' };
  const token = deps.newSecret() + deps.newSecret().slice(0, 16); // 48 chars, 240 random bits
  const now = deps.now();
  await deps.store.createSession(await deps.sha256Hex(token), email, now, now + SESSION_MS);
  return { ok: true, session: token, email };
}

/** Lost a phone? Ends every session of this account, on every phone (this one too). */
async function logoutAll(body, deps) {
  const email = body.session ? await owner({ session: body.session }, deps) : null;
  if (!email) return { ok: false, error: 'signin' };
  return { ok: true, ended: await deps.store.deleteSessionsOf(email) };
}

async function logout(body, deps) {
  const token = String(body.session || '');
  if (SESSION_RE.test(token)) await deps.store.deleteSession(await deps.sha256Hex(token));
  return { ok: true };
}

// ---------- branding ----------

export const DEFAULT_COLOR = '#5b3a29';
export const DEFAULT_REWARD = 'A free treat';
const MAX_LOGO_BYTES = 200 * 1024;

/** The public logo link, versioned so Google Wallet and browsers fetch a new logo after a change. */
const logoUrlOf = (cafe, deps) => (cafe.logoVersion > 0 && deps.config.publicBase
  ? `${deps.config.publicBase}/logo/${cafe.id}.png?v=${cafe.logoVersion}` : null);

/** What the wallet provider and pages need: defaults filled in, logo link added. */
export const branded = (cafe, deps) => ({
  ...cafe,
  reward: cafe.reward || DEFAULT_REWARD,
  color: cafe.color || DEFAULT_COLOR,
  logoUrl: logoUrlOf(cafe, deps),
});

const publicView = (c) => ({
  id: c.id, name: c.name, target: c.target, reward: c.reward, color: c.color, logoUrl: c.logoUrl,
  saveMax: c.saveMax ?? 3, saveDays: c.saveDays ?? 30,
});
const ownerView = (c, deps) => publicView(branded(c, deps));

function cleanReward(r) {
  const s = String(r ?? '').replace(/\s+/g, ' ').trim();
  return s.length >= 2 && s.length <= 40 ? s : null;
}
function cleanColor(c) {
  return /^#[0-9a-f]{6}$/i.test(String(c || '')) ? String(c).toLowerCase() : null;
}
/** Base64 PNG or JPEG (no data: prefix), at most 200 KB -> bytes, or null if not acceptable. */
export function decodeLogo(b64) {
  try {
    const bin = atob(String(b64 || ''));
    if (!bin.length || bin.length > MAX_LOGO_BYTES) return null;
    const bytes = Uint8Array.from(bin, (ch) => ch.charCodeAt(0));
    const png = bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47;
    const jpg = bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
    return png || jpg ? bytes : null;
  } catch {
    return null;
  }
}

/** Validates the optional branding fields of a request. Returns {fields} or {error}. */
function brandingOf(body) {
  const f = {};
  if (body.reward !== undefined) { f.reward = cleanReward(body.reward); if (!f.reward) return { error: 'bad_reward' }; }
  if (body.color !== undefined) { f.color = cleanColor(body.color); if (!f.color) return { error: 'bad_color' }; }
  if (body.logo !== undefined && body.logo !== null) { f.logo = decodeLogo(body.logo); if (!f.logo) return { error: 'bad_logo' }; }
  if (body.saveMax !== undefined) {
    const n = Number(body.saveMax);
    if (!Number.isInteger(n) || n < 0 || n > SAVE_LIMITS.maxSaved) return { error: 'bad_save' };
    f.saveMax = n;
  }
  if (body.saveDays !== undefined) {
    const n = Number(body.saveDays);
    if (!Number.isInteger(n) || n < SAVE_LIMITS.minDays || n > SAVE_LIMITS.maxDays) return { error: 'bad_save' };
    f.saveDays = n;
  }
  return { fields: f };
}

/** Public: what the join page and poster show. Nothing about the owner. */
async function cafeInfo(body, deps) {
  const cafe = await deps.store.getCafe(String(body.cafe || ''));
  if (!cafe) return { ok: false, error: 'unknown_cafe' };
  return { ok: true, cafe: ownerView(cafe, deps), apple: !!deps.apple };
}

function cleanName(name) {
  const s = String(name || '').replace(/\s+/g, ' ').trim();
  return s.length >= 2 && s.length <= 60 ? s : null;
}
function cleanTarget(t) {
  const n = Number(t);
  return Number.isInteger(n) && n >= 1 && n <= 20 ? n : null;
}

async function signup(body, deps) {
  const email = await owner(body, deps);
  if (!email) return { ok: false, error: 'signin' };
  const name = cleanName(body.name);
  const target = cleanTarget(body.target ?? DEFAULT_TARGET);
  if (!name) return { ok: false, error: 'bad_name' };
  if (!target) return { ok: false, error: 'bad_target' };
  const brand = brandingOf(body);
  if (brand.error) return { ok: false, error: brand.error };

  const now = deps.now();
  if ((await deps.store.cafesByOwner(email)).length >= deps.config.maxCafesPerOwner) return { ok: false, error: 'too_many_cafes' };
  const perHour = await deps.store.bump(`signup:${Math.floor(now / 3600000)}`, now + 7200000);
  if (perHour > deps.config.signupsPerHour) {
    await alert(deps, 'signups', 'Sign-up limit hit',
      `More than ${deps.config.signupsPerHour} cafés signed up within one hour. Extra sign-ups are refused for now.`);
    return { ok: false, error: 'busy' };
  }

  const id = `${slugify(name)}-${deps.newId().slice(0, 5).toLowerCase()}`;
  const secret = deps.newSecret(); // secret_hash is required by the table; staff links are retired, so it's never handed out
  const cafe = {
    id, name, target, secretHash: await deps.sha256Hex(secret), ownerEmail: email, createdAt: now,
    reward: brand.fields.reward ?? null, color: brand.fields.color ?? null, logoVersion: 0,
    saveMax: brand.fields.saveMax ?? 3, saveDays: brand.fields.saveDays ?? 30,
  };
  // Saved first so the logo link works when Google Wallet fetches it for the pass design.
  await deps.store.insertCafe(cafe);
  if (brand.fields.saveMax !== undefined || brand.fields.saveDays !== undefined) {
    await deps.store.updateCafe(id, { saveMax: cafe.saveMax, saveDays: cafe.saveDays });
  }
  if (brand.fields.logo) cafe.logoVersion = await deps.store.setLogo(id, brand.fields.logo);
  const ok = await walletCall(deps, 'setupCafe', () => deps.wallet.setupCafe(branded(cafe, deps)));
  if (!ok) {
    await deps.store.deleteCafe(id);
    return { ok: false, error: 'wallet_error' };
  }
  return { ok: true, cafe: ownerView(cafe, deps) };
}

async function ownedCafe(body, deps) {
  const email = await owner(body, deps);
  if (!email) return { error: 'signin' };
  const cafe = await deps.store.getCafe(String(body.cafe || ''));
  if (!cafe || cafe.ownerEmail !== email) return { error: 'not_yours' };
  return { cafe };
}

async function myCafes(body, deps) {
  const email = await owner(body, deps);
  if (!email) return { ok: false, error: 'signin' };
  const res = { ok: true, email, cafes: (await deps.store.cafesByOwner(email)).map((c) => ownerView(c, deps)) };
  if (deps.config.adminEmails.includes(email)) res.alerts = await deps.store.recentAlerts(deps.now() - ALERTS_SHOWN_MS);
  return res;
}

/**
 * The café's cards for its owner: totals, and one row per card for the download.
 * Short codes only (never the full card ID a QR code carries); "customer" is the first
 * 6 characters of the pass ID, so a card and its finished cards group together.
 */
async function cafeCards(body, deps) {
  const { cafe, error } = await ownedCafe(body, deps);
  if (error) return { ok: false, error };
  const cards = await deps.store.cardsOfCafe(cafe.id);
  const customers = new Set(cards.map((c) => c.passId));
  const savedBy = new Map((await deps.store.savedOfCafe(cafe.id)).map((s) => [s.cardId, s]));
  const now = deps.now();
  // A completed card's reward: given (now, or later from saved), saved (waiting), or expired unused.
  const rewardOf = (c) => {
    if (!c.redeemed) return '';
    const s = savedBy.get(c.cardId);
    if (!s || s.usedAt) return 'given';
    return s.expiresAt > now ? 'saved' : 'expired';
  };
  const list = cards.map((c) => ({
    code: formatShortCode(c.cardId), customer: c.passId.slice(0, 6), count: c.count, redeemed: c.redeemed,
    reward: rewardOf(c), lastStampAt: c.lastStampAt,
  }));
  return {
    ok: true,
    cafe: ownerView(cafe, deps),
    summary: {
      customers: customers.size,
      collecting: cards.filter((c) => !c.redeemed).length,
      stamps: cards.reduce((n, c) => n + c.count, 0),
      rewards: list.filter((c) => c.reward === 'given').length,
      saved: list.filter((c) => c.reward === 'saved').length,
    },
    cards: list,
  };
}

/** A customer asked to be removed (privacy.html): delete their current card and its finished ones. */
async function removeCard(body, deps) {
  const { cafe, error } = await ownedCafe(body, deps);
  if (error) return { ok: false, error };
  const parsed = parseCardInput(body.code);
  if (!parsed) return { ok: false, error: 'bad_code' };
  const found = await findCard(parsed, cafe, deps.store);
  if (found.error) return { ok: false, error: found.error };
  const card = found.card;
  if (!card || card.cafeId !== cafe.id || card.redeemed) return { ok: false, error: 'not_found' };
  return { ok: true, removed: await deps.store.removePass(card.passId) };
}

async function updateCafe(body, deps) {
  const { cafe, error } = await ownedCafe(body, deps);
  if (error) return { ok: false, error };
  const name = body.name === undefined ? cafe.name : cleanName(body.name);
  const target = body.target === undefined ? cafe.target : cleanTarget(body.target);
  if (!name) return { ok: false, error: 'bad_name' };
  if (!target) return { ok: false, error: 'bad_target' };
  const brand = brandingOf(body);
  if (brand.error) return { ok: false, error: brand.error };
  const { logo, ...fields } = brand.fields;
  await deps.store.updateCafe(cafe.id, { name, target, ...fields });
  const next = { ...cafe, name, target, ...fields };
  if (logo) next.logoVersion = await deps.store.setLogo(cafe.id, logo);
  // The pass design is shared by every card, so all passes show the change.
  const synced = await walletCall(deps, 'setupCafe', () => deps.wallet.setupCafe(branded(next, deps)));
  // iPhone passes pick up the new design the next time each one updates.
  if (deps.apple) await walletCall(deps, 'setupCafe', () => deps.apple.setupCafe(branded(next, deps)));
  return { ok: true, cafe: ownerView(next, deps), walletSynced: synced };
}

/**
 * The owner closes the café: every card and the café's settings are deleted. They must type
 * the café's name to confirm. Passes already in customers' wallets stay there but stop working.
 */
async function closeCafe(body, deps) {
  const { cafe, error } = await ownedCafe(body, deps);
  if (error) return { ok: false, error };
  const typed = String(body.confirmName || '').replace(/\s+/g, ' ').trim().toLowerCase();
  if (typed !== cafe.name.toLowerCase()) return { ok: false, error: 'confirm_name' };
  const removed = await deps.store.closeCafe(cafe.id);
  return { ok: true, removed };
}
