/**
 * GoogleWalletProvider: the ONLY place that talks to Google Wallet.
 *
 * WalletProvider interface (any other wallet must implement the same):
 *   setupCafe(cafe)                     create or update the café's pass class
 *   createSaveLink(card, cafe) -> url   create the pass and return an "Add to Wallet" link
 *   updateCount(card, cafe)             show the card's current count
 *   markRedeemed(oldCard, newCard, cafe) switch the pass over to the fresh card
 *
 * Config (Script Properties): ISSUER_ID, SA_KEY_JSON, LOGO_URL, PAGES_BASE (for the stamp-grid pictures).
 */

var GW_API = 'https://walletobjects.googleapis.com/walletobjects/v1';
var GW_SCOPE = 'https://www.googleapis.com/auth/wallet_object.issuer';

function GoogleWalletProvider(config) {
  var key = JSON.parse(config.saKeyJson);
  var issuer = config.issuerId;

  function b64url(bytes) {
    return Utilities.base64EncodeWebSafe(bytes).replace(/=+$/, '');
  }
  function sign(claims) {
    var head = b64url(Utilities.newBlob(JSON.stringify({ alg: 'RS256', typ: 'JWT' })).getBytes());
    var body = b64url(Utilities.newBlob(JSON.stringify(claims)).getBytes());
    return head + '.' + body + '.' + b64url(Utilities.computeRsaSha256Signature(head + '.' + body, key.private_key));
  }
  function token() {
    var cache = CacheService.getScriptCache();
    var hit = cache.get('gw_token');
    if (hit) return hit;
    var now = Math.floor(Date.now() / 1000);
    var res = UrlFetchApp.fetch('https://oauth2.googleapis.com/token', {
      method: 'post',
      payload: {
        grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
        assertion: sign({ iss: key.client_email, scope: GW_SCOPE, aud: 'https://oauth2.googleapis.com/token', iat: now, exp: now + 3600 })
      },
      muteHttpExceptions: true
    });
    if (res.getResponseCode() !== 200) throw new Error('wallet token ' + res.getResponseCode());
    var tok = JSON.parse(res.getContentText()).access_token;
    cache.put('gw_token', tok, 50 * 60);
    return tok;
  }
  function call(method, path, body) {
    var opts = { method: method, contentType: 'application/json', headers: { Authorization: 'Bearer ' + token() }, muteHttpExceptions: true };
    if (body) opts.payload = JSON.stringify(body);
    var res = UrlFetchApp.fetch(GW_API + path, opts);
    return { code: res.getResponseCode(), text: res.getContentText() };
  }
  function must(r, what) {
    if (r.code < 200 || r.code >= 300) throw new Error(what + ' ' + r.code + ' ' + r.text);
    return r;
  }

  function classId(cafe) { return issuer + '.cafe_' + cafe.id.replace(/-/g, '_'); }
  function objectId(card) { return issuer + '.' + card.passId; }
  function points(card, cafe) { return { label: 'Stamps', balance: { string: card.count + ' / ' + cafe.target } }; }
  // Stamp-grid picture for this count, pre-made by scripts/grid.mjs and served by GitHub Pages.
  function grid(card, cafe) {
    if (!config.gridBaseUrl) return undefined;
    var count = Math.min(card.count, cafe.target);
    return {
      sourceUri: { uri: config.gridBaseUrl + '/' + cafe.target + '-' + count + '.png' },
      contentDescription: { defaultValue: { language: 'en', value: count + ' of ' + cafe.target + ' stamps' } }
    };
  }
  function barcode(card) { return { type: 'QR_CODE', value: card.cardId, alternateText: formatShortCode(card.cardId) }; }

  return {
    setupCafe: function (cafe) {
      var cls = {
        id: classId(cafe),
        issuerName: cafe.name,
        programName: cafe.name + ' stamp card',
        programLogo: { sourceUri: { uri: config.logoUrl } },
        hexBackgroundColor: '#5b3a29',
        reviewStatus: 'UNDER_REVIEW'
      };
      var r = call('post', '/loyaltyClass', cls);
      if (r.code === 409) r = call('put', '/loyaltyClass/' + encodeURIComponent(cls.id), cls);
      must(r, 'setupCafe');
    },

    createSaveLink: function (card, cafe) {
      must(call('post', '/loyaltyObject', {
        id: objectId(card),
        classId: classId(cafe),
        state: 'ACTIVE',
        loyaltyPoints: points(card, cafe),
        heroImage: grid(card, cafe),
        barcode: barcode(card)
      }), 'createPass');
      var jwt = sign({
        iss: key.client_email,
        aud: 'google',
        typ: 'savetowallet',
        origins: [],
        payload: { loyaltyObjects: [{ id: objectId(card), classId: classId(cafe) }] }
      });
      return 'https://pay.google.com/gp/v/save/' + jwt;
    },

    // Plain PATCH with no notifyPreference: silent (confirmed in Phase 0).
    updateCount: function (card, cafe) {
      must(call('patch', '/loyaltyObject/' + encodeURIComponent(objectId(card)), {
        loyaltyPoints: points(card, cafe),
        heroImage: grid(card, cafe)
      }), 'updateCount');
    },

    markRedeemed: function (oldCard, newCard, cafe) {
      must(call('patch', '/loyaltyObject/' + encodeURIComponent(objectId(newCard)), {
        loyaltyPoints: points(newCard, cafe),
        heroImage: grid(newCard, cafe),
        barcode: barcode(newCard)
      }), 'markRedeemed');
    }
  };
}
