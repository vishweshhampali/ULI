/**
 * Web app entry point and Apps Script wiring. Logic lives in core.js.
 *
 * Script Properties:
 *   ISSUER_ID, SA_KEY_JSON   Google Wallet issuer and service-account key (never commit)
 *   LOGO_URL                 public HTTPS PNG for the pass, e.g. GitHub Pages web/assets/logo.png
 *   PAGES_BASE               e.g. https://you.github.io/ULI/web  (used to print links)
 *   SHEET_ID                 set automatically on first run
 *   CAFES                    set by addCafe(); JSON {id: {id, name, target, secretHash}}
 *   CAFE_ID / CAFE_NAME / CAFE_TARGET   inputs for addCafe() and newStaffLink(); kept
 *   REMOVE_CARD_CODE         input for removeCard(): the 8-character code a customer shows
 *   ALERT_EMAIL              optional; alerts go to the script owner if not set
 *   ALERT_JOINS_PER_HOUR     optional; new cards per café per hour that trigger an alert (default 100)
 */

var REPLAY_SECONDS = 10 * 60; // how long a stamp/redeem answer is kept for safe retries

var JOINS_PER_MINUTE_PER_CAFE = 60;
var DEFAULT_ALERT_JOINS_PER_HOUR = 100;
var ALERT_QUIET_SECONDS = 6 * 60 * 60; // at most one email per kind of alert every 6 hours

function props_() { return PropertiesService.getScriptProperties(); }

function cafes_() { return JSON.parse(props_().getProperty('CAFES') || '{}'); }

/**
 * Emails the owner, at most once per `kind` every 6 hours. Alerts are for the person running
 * the service, never for customers, and say nothing about any customer.
 */
function alertOwner_(kind, subject, body) {
  var cache = CacheService.getScriptCache();
  if (cache.get('alert:' + kind)) return;
  cache.put('alert:' + kind, '1', ALERT_QUIET_SECONDS);
  try {
    var to = props_().getProperty('ALERT_EMAIL') || Session.getEffectiveUser().getEmail();
    MailApp.sendEmail(to, '[Stamp card] ' + subject, body + '\n\nYou get at most one email like this every 6 hours.');
  } catch (e) {
    console.error('alert email failed: ' + e);
  }
}

/** Counts joins per café per minute (the limit) and per hour (the alert). Stores no caller data. */
function allowJoin_(cafeId) {
  var cache = CacheService.getScriptCache();
  var now = Date.now();
  var bump = function (key, seconds) {
    var n = Number(cache.get(key) || 0) + 1;
    cache.put(key, String(n), seconds);
    return n;
  };
  var perMinute = bump('join:' + cafeId + ':' + Math.floor(now / 60000), 120);
  var perHour = bump('joinh:' + cafeId + ':' + Math.floor(now / 3600000), 7200);
  var hourAlert = Number(props_().getProperty('ALERT_JOINS_PER_HOUR')) || DEFAULT_ALERT_JOINS_PER_HOUR;

  if (perMinute > JOINS_PER_MINUTE_PER_CAFE) {
    alertOwner_('limit:' + cafeId, 'Join limit hit at ' + cafeId,
      'More than ' + JOINS_PER_MINUTE_PER_CAFE + ' new cards were requested for "' + cafeId + '" within one minute. ' +
      'Extra requests are being refused with "busy".\n\n' + joinAdvice_(cafeId));
  } else if (perHour === hourAlert) {
    alertOwner_('hour:' + cafeId, 'Unusual number of new cards at ' + cafeId,
      hourAlert + ' new cards were created for "' + cafeId + '" within the last hour. A normal café sees a handful.\n\n' +
      joinAdvice_(cafeId));
  }
  return perMinute <= JOINS_PER_MINUTE_PER_CAFE;
}

function joinAdvice_(cafeId) {
  return 'If this is not a real rush, someone may be calling the public join page in a loop. ' +
    'Each new card uses part of the daily Google quota that keeps every pass up to date.\n' +
    'Check the "cards" Sheet for a burst of rows with cafe_id "' + cafeId + '" and count 0.';
}

/** Wraps a wallet provider so a failure (for example the daily quota running out) emails the owner. */
function alertingWallet_(provider) {
  var wrapped = {};
  Object.keys(provider).forEach(function (name) {
    wrapped[name] = function () {
      try {
        return provider[name].apply(null, arguments);
      } catch (e) {
        alertOwner_('wallet', 'Google Wallet updates are failing',
          'A call to Google Wallet (' + name + ') failed:\n' + String(e.message || e).slice(0, 300) + '\n\n' +
          'Stamps are still saved in the Sheet; passes catch up on the next stamp once Wallet works again. ' +
          'If the error mentions a quota or "too many times", the daily limit has run out and resets within 24 hours.');
        throw e;
      }
    };
  });
  return wrapped;
}

function wallet_() {
  return alertingWallet_(rawWallet_());
}

function rawWallet_() {
  var p = props_();
  return GoogleWalletProvider({
    issuerId: p.getProperty('ISSUER_ID'),
    saKeyJson: p.getProperty('SA_KEY_JSON'),
    logoUrl: p.getProperty('LOGO_URL'),
    gridBaseUrl: p.getProperty('PAGES_BASE') ? pagesBase_() + '/assets/grid' : null
  });
}

function sha256Hex_(s) {
  return Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, s, Utilities.Charset.UTF_8)
    .map(function (b) { return ((b & 255) + 256).toString(16).slice(1); }).join('');
}

function safeEqual_(a, b) {
  if (a.length !== b.length) return false;
  var diff = 0;
  for (var i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/** n random bytes (n <= 32): SHA-256 over three v4 UUIDs (SecureRandom), first n bytes. */
function randomBytes_(n) {
  var seed = Utilities.getUuid() + Utilities.getUuid() + Utilities.getUuid();
  return Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, seed).slice(0, n);
}
function newId_() { return base32Encode(randomBytes_(16)); }

function deps_() {
  return {
    getCafe: function (id) { return cafes_()[id] || null; },
    checkSecret: function (cafe, token) { return !!token && safeEqual_(sha256Hex_(token), cafe.secretHash); },
    store: SheetStore(openCardsSheet_()),
    wallet: wallet_(),
    now: function () { return Date.now(); },
    newId: newId_,
    withLock: function (fn) {
      var lock = LockService.getScriptLock();
      lock.waitLock(10000);
      try { return fn(); } finally { lock.releaseLock(); }
    },
    allowJoin: allowJoin_,
    minStampIntervalMs: DEFAULT_MIN_STAMP_INTERVAL_MS,
    // Answers to stamp/redeem requests, keyed by café and the page's random request ID,
    // so a retry after a lost connection gets the same answer instead of a second stamp.
    recall: function (key) {
      var hit = CacheService.getScriptCache().get('req:' + key);
      return hit ? JSON.parse(hit) : null;
    },
    remember: function (key, answer) {
      CacheService.getScriptCache().put('req:' + key, JSON.stringify(answer), REPLAY_SECONDS);
    }
  };
}

function json_(x) {
  return ContentService.createTextOutput(JSON.stringify(x)).setMimeType(ContentService.MimeType.JSON);
}

function doGet() {
  return json_({ ok: true });
}

/** Bodies are sent as text/plain JSON so browsers skip the CORS preflight. */
function doPost(e) {
  try {
    return json_(handleRequest(JSON.parse(e.postData.contents), deps_()));
  } catch (err) {
    console.error(err); // no request contents are logged
    return json_({ ok: false, error: 'server_error' });
  }
}

// ---------- Admin: run from the Apps Script editor ----------

function cafeInput_() {
  var p = props_();
  var id = (p.getProperty('CAFE_ID') || '').trim();
  var name = (p.getProperty('CAFE_NAME') || '').trim();
  var target = Number(p.getProperty('CAFE_TARGET') || DEFAULT_TARGET);
  if (!id) throw new Error('Add the Script Property CAFE_ID (e.g. friend-cafe), then run again.');
  if (!CAFE_ID_RE.test(id)) throw new Error('CAFE_ID "' + id + '" is not allowed: use 2-32 lowercase letters, digits or dashes, e.g. friend-cafe');
  if (!name) throw new Error('Add the Script Property CAFE_NAME (e.g. Friend Cafe), then run again.');
  if (!(target >= 1 && target <= 20)) throw new Error('CAFE_TARGET must be a number from 1 to 20');
  return { id: id, name: name, target: target };
}

function pagesBase_() {
  return (props_().getProperty('PAGES_BASE') || '<PAGES_BASE>').replace(/\/$/, '');
}

function saveCafe_(cafe) {
  var all = cafes_();
  all[cafe.id] = cafe;
  props_().setProperty('CAFES', JSON.stringify(all));
}

function logStaffLink_(cafe, secret) {
  Logger.log('Staff stamping link (keep private, open once on each staff phone):\n' +
    pagesBase_() + '/stamp.html#c=' + cafe.id + '&k=' + secret);
}

/**
 * Creates or updates the café named by the Script Properties CAFE_ID, CAFE_NAME and
 * (optional) CAFE_TARGET. Safe to run again: an existing café keeps its staff secret,
 * so staff phones keep working. A staff link is printed only when the café is new.
 */
function addCafe() {
  var input = cafeInput_();
  openCardsSheet_();
  var existing = cafes_()[input.id];
  var secret = null;
  var cafe = { id: input.id, name: input.name, target: input.target };
  if (existing) {
    cafe.secretHash = existing.secretHash;
  } else {
    secret = base32Encode(randomBytes_(20));
    cafe.secretHash = sha256Hex_(secret);
  }
  wallet_().setupCafe(cafe);
  saveCafe_(cafe);

  Logger.log('Cafe "' + cafe.name + '" ' + (existing ? 'updated' : 'created') + ', target ' + cafe.target + '.');
  Logger.log('Customer join link:  ' + pagesBase_() + '/join.html?c=' + cafe.id);
  Logger.log('Counter QR page (print it):  ' + pagesBase_() + '/counter.html?c=' + cafe.id);
  if (secret) logStaffLink_(cafe, secret);
  else Logger.log('Staff link unchanged; existing staff phones keep working. Run newStaffLink for a new one.');
}

/**
 * Makes a new staff link for CAFE_ID. The old link stops working on every phone,
 * so open the new one on each staff phone. Cards are not affected.
 */
function newStaffLink() {
  var id = cafeInput_().id;
  var cafe = cafes_()[id];
  if (!cafe) throw new Error('No cafe "' + id + '" yet. Run addCafe first.');
  var secret = base32Encode(randomBytes_(20));
  cafe.secretHash = sha256Hex_(secret);
  saveCafe_(cafe);
  Logger.log('New staff link for "' + cafe.name + '". The old link no longer works.');
  logStaffLink_(cafe, secret);
}

/**
 * Removes a customer's card when they ask (see privacy.html): set CAFE_ID and
 * REMOVE_CARD_CODE (the code under their QR, e.g. ABCD-EFGH), then run this.
 * Deletes the card's row and its finished rows. The pass in their Wallet stops working.
 */
function removeCard() {
  var id = (props_().getProperty('CAFE_ID') || '').trim();
  if (!cafes_()[id]) throw new Error('Set CAFE_ID to an existing cafe first.');
  var parsed = parseCardInput(props_().getProperty('REMOVE_CARD_CODE'));
  if (!parsed) throw new Error('Set REMOVE_CARD_CODE to the code under the QR, e.g. ABCD-EFGH.');
  var d = deps_();
  var n = d.withLock(function () {
    var cards = parsed.cardId ? [d.store.get(parsed.cardId)] : d.store.findByShort(id, parsed.short);
    cards = cards.filter(function (c) { return c && c.cafeId === id && !c.redeemed; });
    if (cards.length !== 1) return cards.length ? -1 : 0;
    return d.store.removePass(cards[0].passId);
  });
  if (n === 0) throw new Error('No current card with that code at "' + id + '".');
  if (n < 0) throw new Error('That code matches more than one card. Use the full code from a QR scan.');
  Logger.log('Removed ' + n + ' row(s) for that card.');
}

/** Sends a test alert, so you can check where alerts go. Run it once after setting up. */
function testAlert() {
  CacheService.getScriptCache().remove('alert:test');
  alertOwner_('test', 'Test alert', 'Alerts from your stamp card service will arrive here.');
  Logger.log('Test alert sent to ' + (props_().getProperty('ALERT_EMAIL') || Session.getEffectiveUser().getEmail()));
}
