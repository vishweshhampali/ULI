/**
 * Pure logic and request handlers. Everything with side effects comes in through `deps`,
 * so this runs unchanged under Vitest.
 *
 * deps = {
 *   store            D1Store (see store.js)
 *   wallet           WalletProvider {setupCafe, createSaveLink, updateCount, markRedeemed, addMessage}
 *   customerToken(passId) async -> the token in a customer's "Your details" link (HMAC), or absent (link off)
 *   tapSign(text)    async -> HMAC with the tap secret (tap cookie, card link, stamp-page bell ticket), or absent (tap to stamp off)
 *   cookies          this request's tap cookies {tap_<cafeId>: value} (index.js reads them; never logged)
 *   ring(cafeId)     optional: wakes that café's open stamp pages (tap to stamp)
 *   defer(promise)   optional: finish work after the reply (ctx.waitUntil)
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
    case 'unstamp': return unstamp(body, d);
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
    case 'setplan': return setPlan(body, d);
    case 'insights': return insights(body, d);
    case 'customerlist': return customerList(body, d);
    case 'sendmessage': return sendMessage(body, d);
    case 'admincafes': return adminCafes(body, d);
    case 'adminsetplan': return adminSetPlan(body, d);
    case 'adminrefresh': return adminRefresh(body, d);
    case 'mydata': return myData(body, d);
    case 'updatemydata': return updateMyData(body, d);
    case 'deletemydata': return deleteMyData(body, d);
    case 'tap': return tap(body, d);
    case 'taplink': return tapLink(body, d);
    case 'taprequests': return tapRequests(body, d);
    case 'dismisstap': return dismissTap(body, d);
    case 'tapsettings': return tapSettings(body, d);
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
  if (!isOpen(cafe, now)) return { ok: false, error: 'subscription_needed' };
  // Premium cafés may ask for details; only what the customer chose is kept. Basic cafés ignore it.
  const premium = premiumOn(cafe, now);
  const asked = premium ? cleanConsent(body.consent) : { consent: null };
  if (asked.error) return { ok: false, error: asked.error };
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
  if (asked.consent) {
    await deps.store.putCustomer({ ...asked.consent, passId: card.passId, cafeId: cafe.id, consentAt: now, consentVersion: CONSENT_VERSION, updatedAt: now });
  }
  const meUrl = premium ? await meUrlOf(card.passId, deps) : null;
  const tapUrl = await tapUrlOf(cafe, card.passId, deps);
  let link;
  const ok = await walletCall(deps, 'createSaveLink', async () => { link = await walletOf(card, deps).createSaveLink({ ...card, meUrl, tapUrl }, branded(cafe, deps)); });
  if (!ok) {
    await deps.store.deleteCard(card.cardId);
    if (asked.consent) await deps.store.deleteCustomer(card.passId);
    if (apple) await deps.store.deleteApplePass(card.passId);
    return { ok: false, error: 'wallet_error' };
  }
  // Tap to stamp: the customer ticked "remember this card on this phone".
  const remember = body.tap === true && tapUrl ? { _cookie: await tapCookie(cafe.id, card.passId, deps) } : {};
  return { ok: true, link, ...remember };
}

// ---------- stamping (at the till) ----------

/** Who may stamp: the café's owner, signed in on this phone (one login for everything; no staff links). */
async function authCafe(body, deps) {
  const token = String(body.session || '');
  if (!SESSION_RE.test(token)) return null;
  const now = deps.now();
  return deps.store.cafeOfSession(await deps.sha256Hex(token), String(body.cafe || ''), now, now + SESSION_MS);
}

/** For the till: the signed-in owner's café, or an error answer (signed out, or the subscription has ended). */
async function tillCafe(body, deps) {
  const cafe = await authCafe(body, deps);
  if (!cafe) return { error: { ok: false, error: 'unauthorised' } };
  if (access(cafe, deps.now()) === 'expired') return { error: { ok: false, error: 'subscription_needed' } };
  return { cafe };
}

/** Premium, opted in: what to record for this visit (written in the same trip as the stamp). */
const visitOf = (cafe, card, found, now, stamps) => (premiumOn(cafe, now) && found.customer?.visits
  ? { cafeId: cafe.id, passId: card.passId, at: now, stamps } : null);

/** The card as the wallet should show it: with the "Your details" link while that applies. */
async function forWallet(card, cafe, found, deps) {
  const meUrl = premiumOn(cafe, deps.now()) || found.customer ? await meUrlOf(card.passId, deps) : null;
  const tapUrl = await tapUrlOf(cafe, card.passId, deps);
  return { ...card, ...(meUrl ? { meUrl } : {}), ...(tapUrl ? { tapUrl } : {}) };
}

/** The scanned card and its pass's saved rewards (one database trip). */
async function findCard(parsed, cafe, deps) {
  const { cards, saved, customer } = await deps.store.cardWithSaved(parsed, cafe.id, deps.now());
  if (cards.length > 1) return { error: 'ambiguous' };
  return { card: cards[0] || null, saved, customer };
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
    // Stored after the reply goes out when the host allows (saves a trip); a repeat meanwhile is told to retry.
    const finish = deps.store.finishRequest(key, answer);
    if (deps.defer) deps.defer(finish); else await finish;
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
  const { cafe, error: closed } = await tillCafe(body, deps);
  if (closed) return closed;
  const parsed = parseCardInput(body.card);
  if (!parsed) return { ok: false, error: 'bad_code' };
  const found = await findCard(parsed, cafe, deps);
  if (found.error) return { ok: false, error: found.error };
  const card = found.card;
  if (!card) return { ok: false, error: 'not_found' };
  if (card.cafeId !== cafe.id) return { ok: false, error: 'wrong_cafe' };
  if (card.redeemed) return { ok: false, error: 'redeemed' };
  const grace = access(cafe, deps.now()) === 'grace' ? { graceUntil: graceUntil(cafe) } : {};
  return { ok: true, card: cardView(card, cafe), reward: branded(cafe, deps).reward, ...passInfo(found.saved, cafe), ...grace };
}

/** A full card: keep its reward for a later visit and start the next card. */
async function saveReward(body, deps) {
  const { cafe, error: closed } = await tillCafe(body, deps);
  if (closed) return closed;
  const parsed = parseCardInput(body.card);
  if (!parsed) return { ok: false, error: 'bad_code' };
  return once(body, cafe, deps, async () => {
    const found = await findCard(parsed, cafe, deps);
    if (found.error) return { ok: false, error: found.error };
    const old = found.card;
    const d = decideRedeem(old, cafe.id, cafe.target);
    if (!d.ok) return d;
    const now = deps.now();
    if (!canSave(cafe, found.saved)) return { ok: false, error: 'save_full' };
    const save = { expiresAt: now + cafe.saveDays * DAY_MS };
    const fresh = { cardId: deps.newId(), cafeId: cafe.id, passId: old.passId, count: 0, redeemed: false, lastStampAt: now, wallet: old.wallet };
    const saved = await deps.store.completeAndCarry(old, fresh, cafe.target, now, save, visitOf(cafe, old, found, now, 0));
    if (!saved) return { ok: false, error: 'redeemed' };
    const next = await forWallet({ ...fresh, saved }, cafe, found, deps);
    const synced = await walletCall(deps, 'markRedeemed', () => walletOf(old, deps).markRedeemed({ ...old, redeemed: true }, next, branded(cafe, deps)));
    return { ok: true, card: cardView(fresh, cafe), rewardSaved: true, savedUntil: save.expiresAt, reward: branded(cafe, deps).reward, ...passInfo(saved, cafe), walletSynced: synced };
  });
}

/** Give one saved reward (the one that expires first). */
async function useReward(body, deps) {
  const { cafe, error: closed } = await tillCafe(body, deps);
  if (closed) return closed;
  const parsed = parseCardInput(body.card);
  if (!parsed) return { ok: false, error: 'bad_code' };
  return once(body, cafe, deps, async () => {
    const found = await findCard(parsed, cafe, deps);
    if (found.error) return { ok: false, error: found.error };
    const card = found.card;
    if (!card) return { ok: false, error: 'not_found' };
    if (card.cafeId !== cafe.id) return { ok: false, error: 'wrong_cafe' };
    if (card.redeemed) return { ok: false, error: 'redeemed' };
    const now = deps.now();
    const saved = await deps.store.useSaved(card.passId, now, visitOf(cafe, card, found, now, 0));
    if (!saved) return { ok: false, error: 'no_saved' };
    const shown = await forWallet({ ...card, saved }, cafe, found, deps);
    const synced = await walletCall(deps, 'updateCount', () => walletOf(card, deps).updateCount(shown, branded(cafe, deps)));
    return { ok: true, card: cardView(card, cafe), rewardUsed: true, reward: branded(cafe, deps).reward, ...passInfo(saved, cafe), walletSynced: synced };
  });
}

async function stamp(body, deps) {
  const { cafe, error: closed } = await tillCafe(body, deps);
  if (closed) return closed;
  const parsed = parseCardInput(body.card);
  if (!parsed) return { ok: false, error: 'bad_code' };
  const n = body.stamps === undefined ? 1 : body.stamps;
  if (!Number.isInteger(n) || n < 1 || n > MAX_STAMPS_AT_ONCE) return { ok: false, error: 'bad_stamps' };
  const saveMode = body.reward === 'save';
  const fromTap = body.tap === true; // chosen from the tap list: that request is done once stamped

  return once(body, cafe, deps, async () => {
    for (let attempt = 0; attempt < 3; attempt++) {
      const found = await findCard(parsed, cafe, deps);
      if (found.error) return { ok: false, error: found.error };
      const card = found.card;
      const now = deps.now();
      const d = decideStamp(card, cafe.id, cafe.target, now, deps.config.minStampIntervalMs, n, saveMode);
      if (!d.ok) return d;
      const added = d.count - card.count;
      const reward = branded(cafe, deps).reward;
      if (d.reward) {
        // Fill the card, then give the reward (or save it) and start the next card with the carried stamps, all at once.
        if (saveMode && !canSave(cafe, found.saved)) return { ok: false, error: 'save_full' };
        const save = saveMode ? { expiresAt: now + cafe.saveDays * DAY_MS } : null;
        const full = { ...card, count: d.count, redeemed: true, lastStampAt: now };
        const fresh = { cardId: deps.newId(), cafeId: cafe.id, passId: card.passId, count: d.carry, redeemed: false, lastStampAt: now, wallet: card.wallet };
        const saved = await deps.store.completeAndCarry(card, fresh, cafe.target, now, save, visitOf(cafe, card, found, now, n), fromTap);
        if (!saved) continue;
        const next = await forWallet({ ...fresh, saved }, cafe, found, deps);
        const synced = await walletCall(deps, 'markRedeemed', () => walletOf(card, deps).markRedeemed(full, next, branded(cafe, deps)));
        return {
          ok: true, card: cardView(fresh, cafe), added, carried: d.carry, reward,
          ...(save ? { rewardSaved: true, savedUntil: save.expiresAt } : { rewardGiven: true }),
          ...passInfo(saved, cafe), walletSynced: synced,
        };
      }
      if (!(await deps.store.stampIf(card, d.count, now, visitOf(cafe, card, found, now, n), fromTap))) continue; // changed under us: read again
      const updated = { ...card, count: d.count, lastStampAt: now };
      const saved = found.saved; // a stamp does not change saved rewards
      const shown = await forWallet({ ...updated, saved }, cafe, found, deps);
      const synced = await walletCall(deps, 'updateCount', () => walletOf(card, deps).updateCount(shown, branded(cafe, deps)));
      return { ok: true, card: cardView(updated, cafe), added, reward, ...passInfo(saved, cafe), walletSynced: synced };
    }
    return { ok: false, error: 'in_progress' };
  });
}

export const UNDO_MS = 10 * 60 * 1000;

/** Staff stamped by mistake (wrong card, wrong number): take the stamps back, within 10 minutes of the last stamp. */
async function unstamp(body, deps) {
  const { cafe, error: closed } = await tillCafe(body, deps);
  if (closed) return closed;
  const parsed = parseCardInput(body.card);
  if (!parsed) return { ok: false, error: 'bad_code' };
  const n = body.stamps === undefined ? 1 : body.stamps;
  if (!Number.isInteger(n) || n < 1 || n > MAX_STAMPS_AT_ONCE) return { ok: false, error: 'bad_stamps' };
  return once(body, cafe, deps, async () => {
    const found = await findCard(parsed, cafe, deps);
    if (found.error) return { ok: false, error: found.error };
    const card = found.card;
    if (!card) return { ok: false, error: 'not_found' };
    if (card.cafeId !== cafe.id) return { ok: false, error: 'wrong_cafe' };
    if (card.redeemed) return { ok: false, error: 'redeemed' };
    const now = deps.now();
    if (card.count < n) return { ok: false, error: 'nothing_to_undo' };
    if (!card.lastStampAt || now - card.lastStampAt > UNDO_MS) return { ok: false, error: 'undo_too_late' };
    const count = card.count - n;
    const release = now - deps.config.minStampIntervalMs - 1;
    if (!(await deps.store.unstampIf(card, count, release, now - UNDO_MS))) return { ok: false, error: 'in_progress' };
    const updated = { ...card, count, lastStampAt: release };
    const shown = await forWallet({ ...updated, saved: found.saved }, cafe, found, deps);
    const synced = await walletCall(deps, 'updateCount', () => walletOf(card, deps).updateCount(shown, branded(cafe, deps)));
    return { ok: true, card: cardView(updated, cafe), removed: n, walletSynced: synced };
  });
}

async function redeem(body, deps) {
  const { cafe, error: closed } = await tillCafe(body, deps);
  if (closed) return closed;
  const parsed = parseCardInput(body.card);
  if (!parsed) return { ok: false, error: 'bad_code' };

  return once(body, cafe, deps, async () => {
    const found = await findCard(parsed, cafe, deps);
    if (found.error) return { ok: false, error: found.error };
    const old = found.card;
    const d = decideRedeem(old, cafe.id, cafe.target);
    if (!d.ok) return d;
    // Same wallet pass, new card ID and barcode: an old screenshot is refused from now on.
    const now = deps.now();
    const fresh = { cardId: deps.newId(), cafeId: cafe.id, passId: old.passId, count: 0, redeemed: false, lastStampAt: now, wallet: old.wallet };
    const saved = await deps.store.redeemSwap(old, fresh, cafe.target, now, visitOf(cafe, old, found, now, 0));
    if (!saved) return { ok: false, error: 'redeemed' };
    const next = await forWallet({ ...fresh, saved }, cafe, found, deps);
    const synced = await walletCall(deps, 'markRedeemed', () => walletOf(old, deps).markRedeemed({ ...old, redeemed: true }, next, branded(cafe, deps)));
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

/** What anyone may see about a café (join page, poster). `open`: taking new cards and stamps. */
const publicView = (c, now) => ({
  id: c.id, name: c.name, target: c.target, reward: c.reward, color: c.color, logoUrl: c.logoUrl,
  saveMax: c.saveMax ?? 3, saveDays: c.saveDays ?? 30,
  premium: premiumOn(c, now), open: isOpen(c, now), tap: !!c.tapEnabled,
});
/** The owner's view adds the plan and its dates. */
const ownerView = (c, deps) => {
  const now = deps.now();
  return {
    ...publicView(branded(c, deps), now),
    plan: c.plan || 'basic', access: access(c, now), trialEndsAt: c.trialEndsAt ?? null, paidUntil: c.paidUntil ?? null,
    graceUntil: access(c, now) === 'grace' ? graceUntil(c) : null,
    tapVersion: c.tapVersion ?? 1,
  };
};

/** Text shown on passes and pages: control and direction-changing characters removed, spaces tidied. */
export const plainText = (v) => String(v ?? '').replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ')
  .replace(/[\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/g, '').replace(/\s+/g, ' ').trim();

function cleanReward(r) {
  const s = plainText(r);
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
  return { ok: true, cafe: publicView(branded(cafe, deps), deps.now()), apple: !!deps.apple };
}

function cleanName(name) {
  const s = plainText(name);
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
    plan: 'basic', trialEndsAt: now + TRIAL_MS, paidUntil: null,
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
  // Only the signed-in owner's own cafés. The operator's view of every café is a separate page (admin.html).
  return { ok: true, email, cafes: (await deps.store.cafesByOwner(email)).map((c) => ownerView(c, deps)) };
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
  const found = await findCard(parsed, cafe, deps);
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

// ---------- plans: Basic and Premium, 30-day trial ----------

export const TRIAL_MS = 30 * DAY_MS;
export const PLANS = ['basic', 'premium'];
/** After the trial or payment ends: 7 days in which cards customers already hold still work (owner's decision 2026-12-13). */
export const GRACE_MS = 7 * DAY_MS;
const endsAt = (cafe) => Math.max(cafe.trialEndsAt || 0, cafe.paidUntil || 0);
/** When stamping stops, for a café in its grace days. */
export const graceUntil = (cafe) => endsAt(cafe) + GRACE_MS;
/**
 * 'paid' while paid up, 'trial' during the free trial, 'grace' for 7 days after either ends (existing cards
 * can still be stamped and rewards given; no new cards, no Premium extras), else 'expired' (all paused; data kept).
 */
export function access(cafe, now) {
  if (cafe.paidUntil && now < cafe.paidUntil) return 'paid';
  if (cafe.trialEndsAt && now < cafe.trialEndsAt) return 'trial';
  if (endsAt(cafe) && now < graceUntil(cafe)) return 'grace';
  return 'expired';
}
/** Taking new cards (and Premium extras): paid up or in the trial. */
export const isOpen = (cafe, now) => { const a = access(cafe, now); return a === 'paid' || a === 'trial'; };
/** Premium features run while the café is on Premium and paid up (or in its trial). */
export const premiumOn = (cafe, now) => cafe.plan === 'premium' && isOpen(cafe, now);

/** The owner picks Basic or Premium during the trial. After it, plans change through the operator (payments come later). */
async function setPlan(body, deps) {
  const { cafe, error } = await ownedCafe(body, deps);
  if (error) return { ok: false, error };
  const plan = String(body.plan || '');
  if (!PLANS.includes(plan)) return { ok: false, error: 'bad_plan' };
  const now = deps.now();
  if (access(cafe, now) !== 'trial') return { ok: false, error: 'trial_over' };
  await deps.store.setPlan(cafe.id, { plan }, now);
  return { ok: true, cafe: ownerView({ ...cafe, plan, basicSince: plan === 'basic' && cafe.plan === 'premium' ? now : cafe.basicSince }, deps) };
}

/** The operator (admin.html): every café with its plan, service alerts, and Premium totals (numbers only). */
async function adminCafes(body, deps) {
  const email = await owner(body, deps);
  if (!email) return { ok: false, error: 'signin' };
  if (!deps.config.adminEmails.includes(email)) return { ok: false, error: 'not_admin' };
  const now = deps.now();
  const cafes = (await deps.store.allCafes()).map((c) => ({
    id: c.id, name: c.name, ownerEmail: c.ownerEmail, plan: c.plan, access: access(c, now), graceUntil: graceUntil(c),
    trialEndsAt: c.trialEndsAt, paidUntil: c.paidUntil, createdAt: c.createdAt,
  }));
  const day = usageDay(now);
  const [premium, alerts, used] = await Promise.all([
    deps.store.premiumTotals(now - 30 * DAY_MS), deps.store.recentAlerts(now - ALERTS_SHOWN_MS), deps.store.usageOn(day),
  ]);
  return { ok: true, email, cafes, premium, alerts, usage: { day, ...used, limits: FREE_LIMITS, warnAt: USAGE_WARN } };
}

/** The operator re-sends every café's card design to Google Wallet (e.g. after the default logo changed). */
async function adminRefresh(body, deps) {
  const email = await owner(body, deps);
  if (!email) return { ok: false, error: 'signin' };
  if (!deps.config.adminEmails.includes(email)) return { ok: false, error: 'not_admin' };
  const failed = [];
  const cafes = await deps.store.allCafes();
  for (const c of cafes) {
    if (!(await walletCall(deps, 'setupCafe', () => deps.wallet.setupCafe(branded(c, deps))))) failed.push(c.id);
  }
  return { ok: true, cafes: cafes.length, failed };
}

/** The operator records a payment by hand: plan, and paid until (+1 month, +1 year, a date, or cleared). */
async function adminSetPlan(body, deps) {
  const email = await owner(body, deps);
  if (!email) return { ok: false, error: 'signin' };
  if (!deps.config.adminEmails.includes(email)) return { ok: false, error: 'not_admin' };
  const cafe = await deps.store.getCafe(String(body.cafe || ''));
  if (!cafe) return { ok: false, error: 'unknown_cafe' };
  const now = deps.now();
  const change = {};
  if (body.plan !== undefined) {
    if (!PLANS.includes(body.plan)) return { ok: false, error: 'bad_plan' };
    change.plan = body.plan;
  }
  if (body.extend === 'month' || body.extend === 'year') {
    const from = new Date(Math.max(now, cafe.paidUntil || 0));
    if (body.extend === 'month') from.setUTCMonth(from.getUTCMonth() + 1); else from.setUTCFullYear(from.getUTCFullYear() + 1);
    change.paidUntil = from.getTime();
  } else if (body.paidUntil === null) {
    change.paidUntil = null;
  } else if (body.paidUntil !== undefined) {
    const t = Number(body.paidUntil);
    if (!Number.isFinite(t) || t < 0) return { ok: false, error: 'bad_date' };
    change.paidUntil = t;
  }
  if (!Object.keys(change).length) return { ok: false, error: 'nothing_to_change' };
  await deps.store.setPlan(cafe.id, change, now);
  const next = { ...cafe, ...change };
  return { ok: true, cafe: { id: next.id, name: next.name, plan: next.plan, access: access(next, now), trialEndsAt: next.trialEndsAt, paidUntil: next.paidUntil, graceUntil: graceUntil(next) } };
}

// ---------- Premium: opt-in customer details, visits, insights, messages ----------

/** Shown with the join form and stored with each opt-in, so we know which wording a customer agreed to. */
export const CONSENT_VERSION = '2026-12-13';
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const MONTH_DAYS = [31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];

/** What a customer chose to share: {consent} (null = nothing) or {error}. An email is kept only with offers. */
export function cleanConsent(c) {
  if (!c || typeof c !== 'object') return { consent: null };
  const visits = c.visits === true;
  const marketing = c.marketing === true;
  const text = (v) => (v === undefined || v === null || typeof v === 'object' ? '' : plainText(v));
  const name = text(c.name) || null;
  if (name && name.length > 40) return { error: 'bad_name' };
  let email = text(c.email).toLowerCase() || null;
  if (email && (email.length > 100 || !EMAIL_RE.test(email))) return { error: 'bad_email' };
  if (!marketing) email = null;
  let birthday = text(c.birthday) || null;
  if (birthday) {
    const m = /^(\d{2})-(\d{2})$/.exec(birthday);
    if (!m || +m[1] < 1 || +m[1] > 12 || +m[2] < 1 || +m[2] > MONTH_DAYS[+m[1] - 1]) return { error: 'bad_birthday' };
  }
  if (!visits && !marketing && !name && !birthday) return { consent: null };
  return { consent: { visits, marketing, name, email, birthday } };
}

/** The customer's own page for this card: see, change or delete what they shared. */
export async function meUrlOf(passId, deps) {
  if (!deps.customerToken || !deps.config.publicBase) return null;
  return `${deps.config.publicBase}/me.html#p=${passId}&t=${await deps.customerToken(passId)}`;
}

async function premiumCafe(body, deps) {
  const { cafe, error } = await ownedCafe(body, deps);
  if (error) return { error };
  if (!premiumOn(cafe, deps.now())) return { error: 'premium_only' };
  return { cafe };
}

// Dates and hours as the café sees them (UK time, summer time included).
const LONDON = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/London', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23' });
function london(ms) {
  const p = Object.fromEntries(LONDON.formatToParts(new Date(ms)).map((x) => [x.type, x.value]));
  return { date: `${p.year}-${p.month}-${p.day}`, md: `${p.month}-${p.day}`, hour: Number(p.hour) };
}

/** Premium dashboard numbers. Visits only of customers who opted in. */
async function insights(body, deps) {
  const { cafe, error } = await premiumCafe(body, deps);
  if (error) return { ok: false, error };
  const now = deps.now();
  const since = now - 30 * DAY_MS;
  const [recent, stats, customers, messages, recipients] = await Promise.all([
    deps.store.visitsOfCafeSince(cafe.id, since),
    deps.store.visitStatsOfCafe(cafe.id),
    deps.store.customersOfCafe(cafe.id),
    deps.store.messagesOfCafe(cafe.id),
    deps.store.messageRecipients(cafe.id),
  ]);
  // Visitors per day (a card counts once a day), busiest hours, and regulars (4+ visit days in 30 days).
  const dayKeys = Array.from({ length: 30 }, (_, i) => london(now - (29 - i) * DAY_MS).date);
  const perDay = new Map(dayKeys.map((d) => [d, new Set()]));
  const hours = new Array(24).fill(0);
  const daysOf = new Map();
  let stamps = 0;
  for (const v of recent) {
    const t = london(v.at);
    perDay.get(t.date)?.add(v.passId);
    hours[t.hour] += 1;
    stamps += v.stamps;
    if (!daysOf.has(v.passId)) daysOf.set(v.passId, new Set());
    daysOf.get(v.passId).add(t.date);
  }
  const regulars = [...daysOf.values()].filter((d) => d.size >= 4).length;
  const lapsed = stats.filter((s) => s.lastAt < since).length;
  // New opted-in customers per week, last 8 weeks (oldest first).
  const weeks = new Array(8).fill(0);
  for (const c of customers) {
    const w = Math.floor((now - c.consentAt) / (7 * DAY_MS));
    if (w >= 0 && w < 8) weeks[7 - w] += 1;
  }
  // Birthdays in the next 7 days (today included).
  const soon = new Map(Array.from({ length: 7 }, (_, i) => [london(now + i * DAY_MS).md, i]));
  // 29 February birthdays are celebrated on 28 February in other years.
  if (soon.has('02-28') && !soon.has('02-29') && london(now + (soon.get('02-28') + 1) * DAY_MS).md === '03-01') soon.set('02-29', soon.get('02-28'));
  const birthdays = customers.filter((c) => c.birthday && soon.has(c.birthday))
    .map((c) => ({ name: c.name || 'A customer', birthday: c.birthday, inDays: soon.get(c.birthday) }))
    .sort((a, b) => a.inDays - b.inDays);
  return {
    ok: true,
    optedIn: customers.length,
    sharingVisits: customers.filter((c) => c.visits).length,
    offers: customers.filter((c) => c.marketing).length,
    emails: customers.filter((c) => c.marketing && c.email).length,
    days: dayKeys.map((d) => ({ date: d, visitors: perDay.get(d).size })),
    hours, stamps, visits: recent.length, regulars, lapsed, newPerWeek: weeks, birthdays,
    messages, recipients,
  };
}

/** Premium: the opted-in customers, for the café's own spreadsheet. */
async function customerList(body, deps) {
  const { cafe, error } = await premiumCafe(body, deps);
  if (error) return { ok: false, error };
  const [customers, stats] = await Promise.all([deps.store.customersOfCafe(cafe.id), deps.store.visitStatsOfCafe(cafe.id)]);
  const byPass = new Map(stats.map((s) => [s.passId, s]));
  return {
    ok: true,
    customers: customers.map((c) => ({
      customer: c.passId.slice(0, 6), name: c.name || '', email: c.marketing ? c.email || '' : '', birthday: c.birthday || '',
      offers: c.marketing, visitsShared: c.visits, visits: byPass.get(c.passId)?.visits || 0,
      lastVisit: byPass.get(c.passId)?.lastAt || null, joined: c.consentAt,
    })),
  };
}

const MESSAGES_PER_WEEK = 2;
export const MESSAGE_BATCH = 40;

/** Premium: a short message on the cards of customers who asked for offers (both wallets show a notification). */
async function sendMessage(body, deps) {
  const { cafe, error } = await premiumCafe(body, deps);
  if (error) return { ok: false, error };
  const header = plainText(body.header);
  const text = plainText(body.body);
  if (header.length < 2 || header.length > 40 || text.length < 2 || text.length > 200) return { ok: false, error: 'bad_message' };
  const now = deps.now();
  if (!(await deps.store.messageRecipients(cafe.id))) return { ok: false, error: 'no_recipients' };
  // At most 2 in any 7 days (rolling). Checked in the same database step that saves it, so taps at once can't add a third.
  const queued = await deps.store.queueMessage(cafe.id, header, text, now, { max: MESSAGES_PER_WEEK, since: now - 7 * DAY_MS });
  if (!queued) return { ok: false, error: 'message_limit' };
  const { total } = queued;
  // The first batch goes out after the reply; the cron sends the rest every 10 minutes.
  const work = processMessages(deps, MESSAGE_BATCH);
  if (deps.defer) deps.defer(work); else await work;
  return { ok: true, total };
}

/** Sends up to `limit` queued messages. Passes whose card is gone, or cafés no longer on Premium, are skipped. */
export async function processMessages(deps, limit = MESSAGE_BATCH) {
  const rows = await deps.store.nextMessages(limit);
  const cafes = new Map();
  let sent = 0;
  for (const r of rows) {
    if (!cafes.has(r.cafeId)) cafes.set(r.cafeId, await deps.store.getCafe(r.cafeId));
    const cafe = cafes.get(r.cafeId);
    let ok = false;
    if (cafe && r.cardId && premiumOn(cafe, deps.now())) {
      const card = { cardId: r.cardId, passId: r.passId, cafeId: r.cafeId, wallet: r.wallet };
      const wallet = walletOf(card, deps);
      if (wallet) {
        ok = await walletCall(deps, 'addMessage', () => wallet.addMessage(card, branded(cafe, deps),
          { id: `m${r.messageId}`, messageId: r.messageId, header: r.header, body: r.body }));
      }
    }
    await deps.store.messageDone(r.messageId, r.passId, ok);
    if (ok) sent += 1;
  }
  return { tried: rows.length, sent };
}

/** The cron (every 10 minutes): queued messages; housekeeping once an hour. */
export async function runCron(deps, now, { housekeeping = true } = {}) {
  await processMessages(deps, MESSAGE_BATCH);
  await checkUsage(deps, now);
  if (housekeeping) await deps.store.cleanup(now);
}

// ---------- Free plan use (owner's decision 2026-12-25: Workers Free plan always) ----------
// Cloudflare's Free plan allows 100,000 Worker requests a day and 100,000 Durable Object requests a day
// (reset at midnight UTC). Going over doesn't bill: requests fail. index.js counts both (in batches, so it
// costs about one database write per 20 requests); the admin page shows them, and an alert goes out at 70%.
export const FREE_LIMITS = { worker: 100000, bell: 100000 };
export const USAGE_WARN = 0.7;
/** Cloudflare's day: the UTC date, as YYYY-MM-DD. */
export const usageDay = (ms) => new Date(ms).toISOString().slice(0, 10);

async function checkUsage(deps, now) {
  const day = usageDay(now);
  const used = await deps.store.usageOn(day);
  for (const [k, label] of [['worker', 'Worker requests'], ['bell', 'tap doorbell (Durable Object) requests']]) {
    const limit = FREE_LIMITS[k];
    if (used[k] < limit * USAGE_WARN) continue;
    await alert(deps, `usage:${k}:${day}`, `Near the Free plan's daily limit: ${label}`,
      `${used[k].toLocaleString('en-GB')} ${label} so far today (UTC), of ${limit.toLocaleString('en-GB')} allowed a day on Cloudflare's Free plan.\n` +
      'Past the limit, requests fail until midnight UTC: stamping and joining stop working. ' +
      'Check what is using them (Cloudflare dashboard), or move to the Workers Paid plan ($5 a month).');
  }
}

// ---------- the customer's own page (/me.html): see, change or delete what they shared ----------

const PASS_RE = /^[0-9A-Z]{26}$/;
/** The pass, if the link's token is right. Compared as hashes so timing says nothing about the token. */
async function myPass(body, deps) {
  const pass = String(body.pass || '');
  const t = String(body.t || '');
  if (!deps.customerToken || !PASS_RE.test(pass) || !t) return null;
  const good = await deps.customerToken(pass);
  return (await deps.sha256Hex(t)) === (await deps.sha256Hex(good)) ? pass : null;
}

async function myCard(pass, deps) {
  const cards = await deps.store.cardsOfPass(pass);
  return cards.find((c) => !c.redeemed) || cards[0] || null;
}

async function myData(body, deps) {
  const pass = await myPass(body, deps);
  if (!pass) return { ok: false, error: 'bad_link' };
  const card = await myCard(pass, deps);
  if (!card) return { ok: false, error: 'not_found' };
  const cafe = await deps.store.getCafe(card.cafeId);
  if (!cafe) return { ok: false, error: 'not_found' };
  const [customer, visits] = await Promise.all([deps.store.getCustomer(pass), deps.store.visitsOfPass(pass)]);
  return {
    ok: true,
    cafe: publicView(branded(cafe, deps), deps.now()),
    card: { count: card.count, target: cafe.target },
    customer: customer && {
      visits: customer.visits, marketing: customer.marketing, name: customer.name, email: customer.email,
      birthday: customer.birthday, since: customer.consentAt,
    },
    visits: visits.map((v) => v.at),
  };
}

async function updateMyData(body, deps) {
  const pass = await myPass(body, deps);
  if (!pass) return { ok: false, error: 'bad_link' };
  const card = await myCard(pass, deps);
  if (!card) return { ok: false, error: 'not_found' };
  const cafe = await deps.store.getCafe(card.cafeId);
  if (!cafe) return { ok: false, error: 'not_found' };
  const asked = cleanConsent(body.consent);
  if (asked.error) return { ok: false, error: asked.error };
  const now = deps.now();
  const before = await deps.store.getCustomer(pass);
  if (!asked.consent) {
    await deps.store.deleteCustomer(pass);
    if (before) await refreshIphone(card, cafe, deps);
    return { ok: true, customer: null };
  }
  // Sharing more is only possible while the café is on Premium; taking things back always is.
  if (!premiumOn(cafe, now)) {
    const more = (k) => asked.consent[k] && !(before && before[k]);
    if (!before || more('visits') || more('marketing') || (asked.consent.name && !before.name) || (asked.consent.birthday && !before.birthday)
      || (asked.consent.email && !before.email)) return { ok: false, error: 'premium_only' };
  }
  await deps.store.putCustomer({
    ...asked.consent, passId: pass, cafeId: cafe.id, consentAt: now, consentVersion: CONSENT_VERSION, updatedAt: now,
  });
  if (before?.visits && !asked.consent.visits) await deps.store.deleteVisitsOf(pass);
  if (before?.marketing && !asked.consent.marketing) await refreshIphone(card, cafe, deps);
  return { ok: true, customer: { ...asked.consent, since: now } };
}

async function deleteMyData(body, deps) {
  const pass = await myPass(body, deps);
  if (!pass) return { ok: false, error: 'bad_link' };
  await deps.store.deleteCustomer(pass);
  const card = await myCard(pass, deps);
  const cafe = card && (await deps.store.getCafe(card.cafeId));
  if (cafe) await refreshIphone(card, cafe, deps);
  return { ok: true };
}

/** iPhone passes show the latest offer and details note themselves: after a change, ask the iPhone to fetch the pass again. */
async function refreshIphone(card, cafe, deps) {
  if (card.wallet !== 'apple' || card.redeemed || !deps.apple) return;
  await walletCall(deps, 'updateCount', () => deps.apple.updateCount(card, branded(cafe, deps)));
}


// ---------- tap to stamp (owner's decision 2026-12-25: plain NFC stickers, staff always confirm) ----------
// A plain sticker at the till opens tap.html?c=<café>&v=<version>. The customer's phone holds a tap cookie
// for their card (set when they join, or from the link on their card). The tap puts that card on the stamp
// page's waiting list; staff check the short code on the customer's screen and confirm with the normal stamp.
// A tap alone never adds a stamp.

export const TAP_MS = 2 * 60 * 1000; // a request waits this long
export const TAP_MAX_WAITING = 20; // per café
const TAP_AGAIN_MS = 60 * 1000; // one tap per pass a minute
const BELL_TICKET_MS = 60 * 1000; // the stamp page's ticket to listen for taps
const TAP_COOKIE_RE = /^([0-9A-Z]{26})\.([0-9a-f]{40})$/;

/** Compares two strings as hashes, so the time taken says nothing about either. */
const sameSecret = async (a, b, deps) => (await deps.sha256Hex(String(a))) === (await deps.sha256Hex(String(b)));

/** The tap cookie for a pass at a café: name tap_<café>, value "<pass>.<signature>". */
async function tapCookie(cafeId, passId, deps) {
  return { name: `tap_${cafeId}`, value: `${passId}.${await deps.tapSign(`tap:${cafeId}:${passId}`)}` };
}
/** The pass in this request's tap cookie for the café, if its signature is right. */
async function passFromCookie(cafeId, deps) {
  const m = TAP_COOKIE_RE.exec(String(deps.cookies?.[`tap_${cafeId}`] || ''));
  if (!m || !deps.tapSign) return null;
  return (await sameSecret(m[2], await deps.tapSign(`tap:${cafeId}:${m[1]}`), deps)) ? m[1] : null;
}
/** The "Use tap to stamp on this phone" link on a pass, while the café has tap to stamp on. */
export async function tapUrlOf(cafe, passId, deps) {
  if (!cafe.tapEnabled || !deps.tapSign || !deps.config.publicBase) return null;
  return `${deps.config.publicBase}/tap-link.html#p=${passId}&t=${await deps.tapSign(`link:${passId}`)}`;
}

/** The customer tapped the sticker at the till. */
async function tap(body, deps) {
  const cafeId = String(body.cafe || '');
  if (!CAFE_ID_RE.test(cafeId)) return { ok: false, error: 'unknown_cafe' };
  const passId = await passFromCookie(cafeId, deps);
  const { cafe, card } = await deps.store.tapContext(cafeId, passId);
  if (!cafe) return { ok: false, error: 'unknown_cafe' };
  const now = deps.now();
  if (!cafe.tapEnabled || !deps.tapSign) return { ok: false, error: 'tap_off' };
  if (String(body.v ?? '') !== String(cafe.tapVersion)) return { ok: false, error: 'old_sticker' };
  if (access(cafe, now) === 'expired') return { ok: false, error: 'subscription_needed' };
  if (!passId || !card) return { ok: false, error: 'no_card' };
  const added = await deps.store.addTap({ passId, cafeId, cardId: card.cardId, at: now }, now - TAP_MS, now - TAP_AGAIN_MS, TAP_MAX_WAITING);
  if (added === 'busy') return { ok: false, error: 'busy' };
  if (added === 'added' && deps.ring) deps.ring(cafe.id);
  return { ok: true, shortCode: formatShortCode(card.cardId), cafeName: cafe.name };
}

/** The link on a customer's card: remember this card on this phone (sets the tap cookie). */
async function tapLink(body, deps) {
  const pass = String(body.pass || '');
  const t = String(body.t || '');
  if (!deps.tapSign || !PASS_RE.test(pass) || !t) return { ok: false, error: 'bad_link' };
  if (!(await sameSecret(t, await deps.tapSign(`link:${pass}`), deps))) return { ok: false, error: 'bad_link' };
  const card = (await deps.store.cardsOfPass(pass)).find((c) => !c.redeemed);
  if (!card) return { ok: false, error: 'bad_link' };
  const cafe = await deps.store.getCafe(card.cafeId);
  if (!cafe) return { ok: false, error: 'bad_link' };
  if (!cafe.tapEnabled) return { ok: false, error: 'tap_off', cafeName: cafe.name };
  return { ok: true, cafeName: cafe.name, shortCode: formatShortCode(card.cardId), _cookie: await tapCookie(cafe.id, pass, deps) };
}

/** The stamp page: who is waiting at the till, and a short-lived ticket to hear new taps. */
async function tapRequests(body, deps) {
  const { cafe, error: closed } = await tillCafe(body, deps);
  if (closed) return closed;
  if (!cafe.tapEnabled || !deps.tapSign) return { ok: true, tap: false, waiting: [] };
  const now = deps.now();
  const list = await deps.store.tapWaiting(cafe.id, now - TAP_MS);
  const exp = now + BELL_TICKET_MS;
  return {
    ok: true, tap: true,
    waiting: list.map((r) => ({ card: r.cardId, shortCode: formatShortCode(r.cardId), ageSec: Math.max(0, Math.round((now - r.at) / 1000)) })),
    bell: `${cafe.id}.${exp}.${await deps.tapSign(`bell:${cafe.id}:${exp}`)}`,
  };
}

/** Staff take a request off the list without stamping (not the customer at the till). */
async function dismissTap(body, deps) {
  const { cafe, error: closed } = await tillCafe(body, deps);
  if (closed) return closed;
  const parsed = parseCardInput(body.card);
  if (!parsed?.cardId) return { ok: false, error: 'bad_code' };
  await deps.store.dismissTap(cafe.id, parsed.cardId);
  return { ok: true };
}

/** The owner turns tap to stamp on or off, or makes a new sticker link (older stickers stop working). */
async function tapSettings(body, deps) {
  const { cafe, error } = await ownedCafe(body, deps);
  if (error) return { ok: false, error };
  if (body.enabled !== undefined && typeof body.enabled !== 'boolean') return { ok: false, error: 'bad_request' };
  if (body.enabled && !deps.tapSign) return { ok: false, error: 'tap_unavailable' };
  const next = await deps.store.setTap(cafe.id, body.enabled, body.newLink === true);
  return { ok: true, cafe: ownerView(next, deps) };
}

/** For the Worker's bell route: whether a stamp page's ticket is genuine and still fresh. Returns the café ID or null. */
export async function checkBellTicket(ticket, deps) {
  const m = /^([a-z0-9-]{2,40})\.(\d{10,16})\.([0-9a-f]{40})$/.exec(String(ticket || ''));
  if (!m || !deps.tapSign || Number(m[2]) < deps.now()) return null;
  return (await sameSecret(m[3], await deps.tapSign(`bell:${m[1]}:${m[2]}`), deps)) ? m[1] : null;
}
