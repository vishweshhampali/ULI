/**
 * GoogleWalletProvider: the ONLY place that talks to Google Wallet.
 *
 * WalletProvider interface (any other wallet must implement the same):
 *   setupCafe(cafe)                       create or update the café's pass class
 *   createSaveLink(card, cafe) -> url     create the pass and return an "Add to Wallet" link
 *   updateCount(card, cafe)               show the card's current count
 *   markRedeemed(oldCard, newCard, cafe)  switch the pass over to the fresh card
 *   addMessage(card, cafe, msg)           Premium: a message with a notification (Google Wallet only for now)
 *   card.meUrl (optional)                 Premium: link to the customer's own page, shown on the pass
 *   card.tapUrl (optional)                Tap to stamp: link that remembers the card on this phone
 *
 * config: {issuerId, saKeyJson, logoUrl (default logo), gridBaseUrl, fetchFn?}
 * cafe:   {id, name, target, reward?, color?, logoUrl?}  (branding filled in by core.js)
 */
import { importPrivateKey, signJwt } from './google.js';
import { formatShortCode } from './core.js';

const API = 'https://walletobjects.googleapis.com/walletobjects/v1';
const SCOPE = 'https://www.googleapis.com/auth/wallet_object.issuer';

// Kept per Worker instance; a new instance just fetches a new token.
const tokenCache = new Map();

export function GoogleWalletProvider(config) {
  // Read the key only when a Wallet call needs it, so pages and other requests work without it.
  let saCache;
  const account = () => {
    if (!saCache) {
      if (!config.saKeyJson) throw new Error('Wallet key (SA_KEY_JSON) is not set');
      saCache = JSON.parse(config.saKeyJson);
    }
    return saCache;
  };
  const issuer = config.issuerId;
  const fetchFn = config.fetchFn || fetch;
  let keyPromise;
  const key = () => (keyPromise ||= importPrivateKey(account().private_key));

  async function token() {
    const sa = account();
    const hit = tokenCache.get(sa.client_email);
    if (hit && hit.until > Date.now()) return hit.token;
    const now = Math.floor(Date.now() / 1000);
    const assertion = await signJwt({ iss: sa.client_email, scope: SCOPE, aud: 'https://oauth2.googleapis.com/token', iat: now, exp: now + 3600 }, await key());
    const res = await fetchFn('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion }),
    });
    if (!res.ok) throw new Error(`wallet token ${res.status}`);
    const tok = (await res.json()).access_token;
    tokenCache.set(sa.client_email, { token: tok, until: Date.now() + 50 * 60 * 1000 });
    return tok;
  }

  async function call(method, path, body) {
    const res = await fetchFn(API + path, {
      method,
      headers: { Authorization: `Bearer ${await token()}`, 'Content-Type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
    });
    return { code: res.status, text: await res.text() };
  }
  const must = (r, what) => {
    if (r.code < 200 || r.code >= 300) throw new Error(`${what} ${r.code} ${r.text.slice(0, 200)}`);
    return r;
  };

  const classId = (cafe) => `${issuer}.cafe_${cafe.id.replace(/-/g, '_')}`;
  const objectId = (card) => `${issuer}.${card.passId}`;
  const points = (card, cafe) => ({ label: 'Stamps', balance: { string: `${card.count} / ${cafe.target}` } });
  // The reward, next to the stamp count on the front of the pass.
  const reward = (cafe) => (cafe.reward ? { label: 'Reward', balance: { string: cafe.reward } } : undefined);
  // A full card says so on the pass itself (a silent update: no notification).
  const isFull = (card, cafe) => card.count >= cafe.target && !card.redeemed;
  const day = (ms) => new Date(ms).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });
  const status = (card, cafe) => {
    const out = [];
    if (isFull(card, cafe)) {
      out.push({ id: 'status', header: 'Card complete!', body: `Show this card at the counter to collect your reward${cafe.reward ? `: ${cafe.reward}` : ''}.` });
    }
    // Saved rewards (card.saved: soonest to expire first). The date is when the next one runs out.
    const saved = card.saved || [];
    if (saved.length) {
      out.push({ id: 'saved', header: `Saved rewards: ${saved.length}`,
        body: `${cafe.reward || 'Reward'}. Ask at the counter. Use by ${day(saved[0].expiresAt)}${saved.length > 1 ? ' (the first one)' : ''}.` });
    }
    return out;
  };
  // The second line on the front of the pass: reward ready, else saved rewards with their date, else the reward.
  const dayMonth = (ms) => new Date(ms).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', timeZone: 'UTC' });
  const rewardLine = (card, cafe) => {
    if (isFull(card, cafe)) return { label: 'Reward ready!', balance: { string: cafe.reward || 'Show at the counter' } };
    const saved = card.saved || [];
    if (saved.length) {
      return {
        label: saved.length === 1 ? 'Saved reward' : `Saved rewards: ${saved.length}`,
        balance: { string: `${cafe.reward || 'Reward'}, until ${dayMonth(saved[0].expiresAt)}` },
      };
    }
    return reward(cafe);
  };
  // The café's saving rule, in the pass details (changes with the café's settings).
  const savingRule = (cafe) => (cafe.saveMax > 0
    ? ` You can save a reward for later: it lasts ${cafe.saveDays} days${cafe.saveMax > 1 ? `, and you can keep up to ${cafe.saveMax}` : ''}.`
    : '');
  // Premium: the customer's own page ("Your details and privacy"), on the back of the pass.
  // An empty list on updates removes the link once it no longer applies (the café left Premium, details deleted).
  // Tap to stamp: "Use tap to stamp on this phone" while the café has it on.
  const links = (card, update = true) => {
    const uris = [];
    if (card.meUrl) uris.push({ id: 'me', uri: card.meUrl, description: 'Your details and privacy' });
    if (card.tapUrl) uris.push({ id: 'tap', uri: card.tapUrl, description: 'Use tap to stamp on this phone' });
    return uris.length ? { uris } : update ? { uris: [] } : undefined;
  };
  const barcode = (card) => ({ type: 'QR_CODE', value: card.cardId, alternateText: formatShortCode(card.cardId) });
  // Stamp-grid picture for this count (scripts/grid.mjs, served by GitHub Pages).
  const grid = (card, cafe) => {
    if (!config.gridBaseUrl) return undefined;
    const count = Math.min(card.count, cafe.target);
    return {
      sourceUri: { uri: `${config.gridBaseUrl}/${cafe.target}-${count}.png` },
      contentDescription: { defaultValue: { language: 'en', value: `${count} of ${cafe.target} stamps` } },
    };
  };

  return {
    async setupCafe(cafe) {
      const cls = {
        id: classId(cafe),
        issuerName: cafe.name,
        programName: `${cafe.name} stamp card`,
        programLogo: { sourceUri: { uri: cafe.logoUrl || config.logoUrl } },
        hexBackgroundColor: cafe.color || '#5b3a29',
        reviewStatus: 'UNDER_REVIEW',
        textModulesData: cafe.reward
          ? [{ id: 'reward', header: 'Reward', body: `Collect ${cafe.target} stamps, get ${cafe.reward}.${savingRule(cafe)}` }]
          : undefined,
      };
      let r = await call('POST', '/loyaltyClass', cls);
      if (r.code === 409) r = await call('PUT', `/loyaltyClass/${encodeURIComponent(cls.id)}`, cls);
      must(r, 'setupCafe');
    },

    async createSaveLink(card, cafe) {
      must(await call('POST', '/loyaltyObject', {
        id: objectId(card),
        classId: classId(cafe),
        state: 'ACTIVE',
        loyaltyPoints: points(card, cafe),
        secondaryLoyaltyPoints: reward(cafe),
        heroImage: grid(card, cafe),
        barcode: barcode(card),
        linksModuleData: links(card, false),
      }), 'createPass');
      const jwt = await signJwt({
        iss: account().client_email,
        aud: 'google',
        typ: 'savetowallet',
        origins: [],
        payload: { loyaltyObjects: [{ id: objectId(card), classId: classId(cafe) }] },
      }, await key());
      return `https://pay.google.com/gp/v/save/${jwt}`;
    },

    // Plain PATCH with no notifyPreference: silent (confirmed in Phase 0).
    async updateCount(card, cafe) {
      must(await call('PATCH', `/loyaltyObject/${encodeURIComponent(objectId(card))}`, {
        loyaltyPoints: points(card, cafe),
        secondaryLoyaltyPoints: rewardLine(card, cafe),
        heroImage: grid(card, cafe),
        textModulesData: status(card, cafe),
        linksModuleData: links(card),
      }), 'updateCount');
    },

    async markRedeemed(oldCard, newCard, cafe) {
      must(await call('PATCH', `/loyaltyObject/${encodeURIComponent(objectId(newCard))}`, {
        loyaltyPoints: points(newCard, cafe),
        secondaryLoyaltyPoints: rewardLine(newCard, cafe),
        heroImage: grid(newCard, cafe),
        textModulesData: status(newCard, cafe),
        barcode: barcode(newCard),
        linksModuleData: links(newCard),
      }), 'markRedeemed');
    },

    // Premium: a message on one pass. TEXT_AND_NOTIFY makes Google Wallet show a notification
    // (Google allows a few per pass per day). Only sent to customers who opted in to offers.
    async addMessage(card, cafe, msg) {
      must(await call('POST', `/loyaltyObject/${encodeURIComponent(objectId(card))}/addMessage`, {
        message: { id: msg.id, header: msg.header, body: msg.body, messageType: 'TEXT_AND_NOTIFY' },
      }), 'addMessage');
    },
  };
}
