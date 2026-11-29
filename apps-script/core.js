/**
 * Pure logic and request handlers. No Google services are used in this file:
 * everything with side effects comes in through `deps`, so it runs under Vitest too.
 *
 * deps = {
 *   getCafe(id)          -> {id, name, target, secretHash} | null
 *   checkSecret(cafe, t) -> boolean
 *   store                -> {get, getByPass, findByShort, insert, save, remove}
 *   wallet               -> WalletProvider {createSaveLink, updateCount, markRedeemed} (Google)
 *   apple                -> WalletProvider for iPhone cards (passId starts with APPLE_PREFIX)
 *   devices              -> {add, remove, passIdsFor, tokensFor} Apple Wallet registrations
 *   checkService(t)      -> boolean: is t the secret shared with the Apple service?
 *   now()                -> ms since epoch
 *   newId()              -> 26-char Crockford base32 string (128 random bits)
 *   withLock(fn)         -> runs fn while holding the script lock
 *   allowJoin(cafeId)    -> boolean (rate limit)
 *   minStampIntervalMs   -> number
 * }
 */

var CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
var CARD_ID_LEN = 26; // 128 bits in base32
var SHORT_LEN = 8; // 40 bits
var DEFAULT_TARGET = 9;
var DEFAULT_MIN_STAMP_INTERVAL_MS = 60 * 1000;
var CAFE_ID_RE = /^[a-z0-9-]{2,32}$/;
var APPLE_PREFIX = 'apple-'; // pass_id prefix that marks an iPhone card, so the Sheet needs no new column

/** Bytes (signed or unsigned ints) to Crockford base32, no padding. */
function base32Encode(bytes) {
  var out = '';
  var value = 0;
  var bits = 0;
  for (var i = 0; i < bytes.length; i++) {
    value = (value << 8) | (bytes[i] & 255);
    bits += 8;
    while (bits >= 5) {
      out += CROCKFORD[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
    value &= (1 << bits) - 1;
  }
  if (bits > 0) out += CROCKFORD[(value << (5 - bits)) & 31];
  return out;
}

/** Uppercase, drop spaces and dashes, map look-alike letters (Crockford rules). */
function normalizeCode(input) {
  return String(input || '')
    .toUpperCase()
    .replace(/[\s-]/g, '')
    .replace(/O/g, '0')
    .replace(/[IL]/g, '1');
}

function isBase32(s) {
  return /^[0-9A-HJKMNP-TV-Z]+$/.test(s);
}

/** Scanned card ID or typed short code -> {cardId} | {short} | null. */
function parseCardInput(input) {
  var s = normalizeCode(input);
  if (!isBase32(s)) return null;
  if (s.length === CARD_ID_LEN) return { cardId: s };
  if (s.length === SHORT_LEN) return { short: s };
  return null;
}

function shortCodeOf(cardId) {
  return cardId.slice(0, SHORT_LEN);
}

function formatShortCode(cardId) {
  var s = shortCodeOf(cardId);
  return s.slice(0, 4) + '-' + s.slice(4);
}

/** Can this card take a stamp at this café now? Returns {ok:true,count} or {ok:false,error}. */
function decideStamp(card, cafeId, target, nowMs, minIntervalMs) {
  if (!card) return { ok: false, error: 'not_found' };
  if (card.cafeId !== cafeId) return { ok: false, error: 'wrong_cafe' };
  if (card.redeemed) return { ok: false, error: 'redeemed' };
  if (card.count >= target) return { ok: false, error: 'full' };
  // last_stamp_at is also set when a card is created or reissued, so the
  // double-stamp guard only applies once the card has at least one stamp.
  if (card.count > 0 && card.lastStampAt && nowMs - card.lastStampAt < minIntervalMs) {
    return { ok: false, error: 'too_soon' };
  }
  return { ok: true, count: card.count + 1 };
}

function decideRedeem(card, cafeId, target) {
  if (!card) return { ok: false, error: 'not_found' };
  if (card.cafeId !== cafeId) return { ok: false, error: 'wrong_cafe' };
  if (card.redeemed) return { ok: false, error: 'redeemed' };
  if (card.count < target) return { ok: false, error: 'not_full' };
  return { ok: true };
}

// ---------- Handlers ----------

function handleRequest(body, deps) {
  body = body || {};
  switch (body.action) {
    case 'join': return handleJoin_(body, deps);
    case 'stamp': return handleStamp_(body, deps);
    case 'redeem': return handleRedeem_(body, deps);
    case 'applePass':
    case 'appleRegister':
    case 'appleUnregister':
    case 'appleSerials': return handleApple_(body, deps);
    default: return { ok: false, error: 'unknown_action' };
  }
}

function isApple_(card) { return card.passId.indexOf(APPLE_PREFIX) === 0; }
function walletFor_(card, deps) { return isApple_(card) ? deps.apple : deps.wallet; }

function cardView_(card, cafe) {
  return {
    shortCode: formatShortCode(card.cardId),
    count: card.count,
    target: cafe.target,
    full: card.count >= cafe.target
  };
}

function handleJoin_(body, deps) {
  var cafe = deps.getCafe(String(body.cafe || ''));
  if (!cafe) return { ok: false, error: 'unknown_cafe' };
  if (!deps.allowJoin(cafe.id)) return { ok: false, error: 'busy' };
  var card = {
    cardId: deps.newId(),
    cafeId: cafe.id,
    passId: (body.wallet === 'apple' ? APPLE_PREFIX : '') + deps.newId(),
    count: 0,
    redeemed: false,
    lastStampAt: deps.now()
  };
  deps.store.insert(card);
  try {
    return { ok: true, link: walletFor_(card, deps).createSaveLink(card, cafe) };
  } catch (e) {
    // Deleting shifts rows up, so it must not run while a stamp holds a row number.
    deps.withLock(function () { deps.store.remove(card); });
    return { ok: false, error: 'wallet_error' };
  }
}

function authCafe_(body, deps) {
  var cafe = deps.getCafe(String(body.cafe || ''));
  if (!cafe || !deps.checkSecret(cafe, String(body.token || ''))) return null;
  return cafe;
}

/** Look up by full card ID (any café, so a wrong café is reported) or by short code within this café. */
function findCard_(parsed, cafe, store) {
  if (parsed.cardId) return { card: store.get(parsed.cardId) };
  var matches = store.findByShort(cafe.id, parsed.short).filter(function (c) { return !c.redeemed; });
  if (matches.length > 1) return { error: 'ambiguous' };
  return { card: matches[0] || null };
}

function handleStamp_(body, deps) {
  var cafe = authCafe_(body, deps);
  if (!cafe) return { ok: false, error: 'unauthorised' };
  var parsed = parseCardInput(body.card);
  if (!parsed) return { ok: false, error: 'bad_code' };

  var result = deps.withLock(function () {
    var found = findCard_(parsed, cafe, deps.store);
    if (found.error) return { ok: false, error: found.error };
    var card = found.card;
    var d = decideStamp(card, cafe.id, cafe.target, deps.now(), deps.minStampIntervalMs);
    if (!d.ok) {
      return card && d.error === 'full' ? { ok: false, error: 'full', card: cardView_(card, cafe) } : d;
    }
    card.count = d.count;
    card.lastStampAt = deps.now();
    deps.store.save(card);
    return { ok: true, card: card };
  });
  if (!result.ok) return result;

  // Outside the lock: the Sheet is the truth, the pass is only a display.
  var synced = true;
  try { walletFor_(result.card, deps).updateCount(result.card, cafe); } catch (e) { synced = false; }
  return { ok: true, card: cardView_(result.card, cafe), walletSynced: synced };
}

function handleRedeem_(body, deps) {
  var cafe = authCafe_(body, deps);
  if (!cafe) return { ok: false, error: 'unauthorised' };
  var parsed = parseCardInput(body.card);
  if (!parsed) return { ok: false, error: 'bad_code' };

  var result = deps.withLock(function () {
    var found = findCard_(parsed, cafe, deps.store);
    if (found.error) return { ok: false, error: found.error };
    var old = found.card;
    var d = decideRedeem(old, cafe.id, cafe.target);
    if (!d.ok) return d;
    if (isApple_(old)) {
      // An iPhone pass can't change its barcode, so the same card starts again at 0.
      old.count = 0;
      old.lastStampAt = deps.now();
      deps.store.save(old);
      return { ok: true, old: old, fresh: old };
    }
    old.redeemed = true;
    deps.store.save(old);
    var fresh = {
      cardId: deps.newId(),
      cafeId: cafe.id,
      passId: old.passId, // same wallet pass, new card ID and barcode
      count: 0,
      redeemed: false,
      lastStampAt: deps.now()
    };
    deps.store.insert(fresh);
    return { ok: true, old: old, fresh: fresh };
  });
  if (!result.ok) return result;

  var synced = true;
  try { walletFor_(result.fresh, deps).markRedeemed(result.old, result.fresh, cafe); } catch (e) { synced = false; }
  return { ok: true, card: cardView_(result.fresh, cafe), walletSynced: synced };
}

// ---------- Apple service (called only by the Cloud Run service in apple/) ----------

function applePassView_(passId, deps) {
  if (passId.indexOf(APPLE_PREFIX) !== 0) return null;
  var card = deps.store.getByPass(passId);
  var cafe = card && deps.getCafe(card.cafeId);
  if (!cafe) return null;
  return {
    passId: passId, cardId: card.cardId, shortCode: formatShortCode(card.cardId),
    count: card.count, target: cafe.target, cafeName: cafe.name, updatedAt: card.lastStampAt
  };
}

function handleApple_(body, deps) {
  if (!deps.checkService(String(body.service || ''))) return { ok: false, error: 'unauthorised' };
  var device = String(body.device || '');
  if (body.action === 'appleUnregister') {
    // Before any card lookup, so a phone's row goes even if its card is already gone.
    var passId = String(body.passId || '');
    deps.withLock(function () { deps.devices.remove(device, passId); });
    return { ok: true };
  }
  if (body.action === 'appleSerials') {
    var since = Number(body.since) || 0;
    var changed = deps.devices.passIdsFor(device)
      .map(function (id) { return applePassView_(id, deps); })
      .filter(function (v) { return v && v.updatedAt > since; });
    var last = changed.reduce(function (m, v) { return Math.max(m, v.updatedAt); }, since);
    return { ok: true, serials: changed.map(function (v) { return v.passId; }), lastUpdated: String(last) };
  }
  var pass = applePassView_(String(body.passId || ''), deps);
  if (!pass) return { ok: false, error: 'not_found' };
  if (body.action === 'applePass') return { ok: true, pass: pass };
  if (!device) return { ok: false, error: 'bad_request' };
  if (body.action === 'appleRegister') {
    var token = String(body.pushToken || '');
    if (!token) return { ok: false, error: 'bad_request' };
    return { ok: true, created: deps.withLock(function () { return deps.devices.add(device, token, pass.passId); }) };
  }
  return { ok: false, error: 'unknown_action' };
}

if (typeof module !== 'undefined') {
  module.exports = {
    CARD_ID_LEN: CARD_ID_LEN, SHORT_LEN: SHORT_LEN, DEFAULT_TARGET: DEFAULT_TARGET,
    DEFAULT_MIN_STAMP_INTERVAL_MS: DEFAULT_MIN_STAMP_INTERVAL_MS, CAFE_ID_RE: CAFE_ID_RE, APPLE_PREFIX: APPLE_PREFIX,
    base32Encode: base32Encode, normalizeCode: normalizeCode, parseCardInput: parseCardInput,
    shortCodeOf: shortCodeOf, formatShortCode: formatShortCode,
    decideStamp: decideStamp, decideRedeem: decideRedeem, handleRequest: handleRequest
  };
}
