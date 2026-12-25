/**
 * AppleWalletProvider: the ONLY place that talks to Apple Wallet (iPhone passes).
 * Same WalletProvider interface as GoogleWalletProvider (wallet.js):
 *   setupCafe(cafe)                       the café's design changed: its iPhone passes count as changed
 *   createSaveLink(card, cafe) -> url     register the pass and return its download link (.pkpass)
 *   updateCount(card, cafe)               tell the iPhones holding the pass to fetch it again (silent push)
 *   markRedeemed(oldCard, newCard, cafe)  same, for the fresh card (new QR code)
 *   addMessage(card, cafe, msg)           Premium offer: the pass shows it on its back, with a notification
 * Plus what Apple's update web service needs (see apple-service.js):
 *   passFile({card, cafe, saved, logoPng}) -> .pkpass bytes, authToken(passId), checkAuth(header, passId)
 *
 * How Apple updates work: the iPhone registers (device ID + push token) at our web service; after a change we
 * send an empty silent push; the iPhone then asks which passes changed and downloads them again.
 * Stamps and design changes never show a notification. The one exception is a Premium café's offer, sent only to
 * customers who asked for offers: that back field has a changeMessage, so Wallet shows it on the lock screen.
 *
 * config: {passTypeId, teamId, passCertPem, passKeyPem, apnsKeyPem, apnsKeyId, authSecret, publicBase,
 *          store, assets(path) -> bytes, fetchFn?, nowMs?}
 */
import { formatShortCode } from './core.js';
import { signDetached, pemToDer } from './der.js';
import { zip } from './zip.js';
import { WWDR_G4_BASE64 } from './apple-wwdr.js';
import { b64url } from './google.js';

const APNS = 'https://api.push.apple.com/3/device/';
// Silent update for Wallet: empty payload, background push to the Pass Type ID topic.
const PUSH_HEADERS = { 'apns-push-type': 'background', 'apns-priority': '5' };
const enc = new TextEncoder();
const hex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');

/** True when every Apple setting is present; otherwise iPhone passes stay switched off. */
export const appleConfigured = (env) => !!(env.APPLE_PASS_TYPE_ID && env.APPLE_TEAM_ID && env.APPLE_PASS_CERT
  && env.APPLE_PASS_KEY && env.APPLE_APNS_KEY && env.APPLE_APNS_KEY_ID && env.APPLE_AUTH_SECRET);

// Kept per Worker instance.
const apnsTokenCache = new Map();

export function AppleWalletProvider(config) {
  const fetchFn = config.fetchFn || fetch;
  const now = () => (config.nowMs ? config.nowMs() : Date.now());
  const store = config.store;
  let passKey, apnsKey, hmacKey;
  const certDer = () => pemToDer(config.passCertPem); // PEM, or the .cer file as plain base64
  const wwdrDer = pemToDer(WWDR_G4_BASE64);
  const getPassKey = () => (passKey ||= crypto.subtle.importKey('pkcs8', pemToDer(config.passKeyPem),
    { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['sign']));
  const getApnsKey = () => (apnsKey ||= crypto.subtle.importKey('pkcs8', pemToDer(config.apnsKeyPem),
    { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']));
  const getHmacKey = () => (hmacKey ||= crypto.subtle.importKey('raw', enc.encode(config.authSecret),
    { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']));

  /** The pass's secret for Apple's web service: derived from the pass ID, so nothing is stored. */
  async function authToken(passId) {
    return hex(await crypto.subtle.sign('HMAC', await getHmacKey(), enc.encode(`apple-pass:${passId}`))).slice(0, 40);
  }
  async function checkAuth(header, passId) {
    const got = String(header || '').replace(/^ApplePass /, '');
    const want = await authToken(passId);
    if (got.length !== want.length) return false;
    let diff = 0;
    for (let i = 0; i < want.length; i++) diff |= got.charCodeAt(i) ^ want.charCodeAt(i);
    return diff === 0;
  }

  // ---------- pass content (mirrors the Google pass) ----------
  const day = (ms) => new Date(ms).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });
  const dayMonth = (ms) => new Date(ms).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', timeZone: 'UTC' });
  const rgb = (h) => {
    const m = /^#?([0-9a-f]{6})$/i.exec(h || '') || [null, '5b3a29'];
    const n = parseInt(m[1], 16);
    return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
  };
  const css = ([r, g, b]) => `rgb(${r}, ${g}, ${b})`;
  const isLight = ([r, g, b]) => (0.299 * r + 0.587 * g + 0.114 * b) / 255 > 0.62;

  function passJson(card, cafe, saved, token) {
    const full = card.count >= cafe.target && !card.redeemed;
    const reward = cafe.reward || 'Reward';
    const bg = rgb(cafe.color);
    const fg = isLight(bg) ? [26, 26, 26] : [255, 255, 255];
    // Front text under the stamps: how far to go ("4 more stamps for / Free coffee"), then any saved reward.
    const left = cafe.target - Math.min(card.count, cafe.target);
    const front = [full
      ? { key: 'reward', label: 'Reward ready!', value: cafe.reward || 'Show at the counter' }
      : { key: 'reward', label: `${left} more stamp${left === 1 ? '' : 's'} for`, value: cafe.reward || 'your reward' }];
    if (saved.length) {
      front.push({ key: 'saved', label: saved.length === 1 ? 'Saved reward' : `Saved rewards: ${saved.length}`,
        value: `Use by ${dayMonth(saved[0].expiresAt)}` });
    }
    const rule = cafe.saveMax > 0
      ? ` You can save a reward for later: it lasts ${cafe.saveDays} days${cafe.saveMax > 1 ? `, and you can keep up to ${cafe.saveMax}` : ''}.`
      : '';
    const back = [];
    if (card.message) back.push({ key: 'offer', label: card.message.header, value: card.message.body, changeMessage: '%@' });
    if (full) back.push({ key: 'status', label: 'Card complete!', value: `Show this card at the counter to collect your reward: ${reward}.` });
    if (saved.length) {
      back.push({ key: 'saved', label: `Saved rewards: ${saved.length}`,
        value: `${reward}. Ask at the counter. Use by ${day(saved[0].expiresAt)}${saved.length > 1 ? ' (the first one)' : ''}.` });
    }
    back.push({ key: 'rule', label: 'Reward', value: `Collect ${cafe.target} stamps, get ${reward}.${rule}` });
    if (card.meUrl) back.push({ key: 'me', label: 'Your details and privacy', value: card.meUrl });
    if (card.tapUrl) back.push({ key: 'tap', label: 'Tap to stamp', value: `Use tap to stamp on this phone: ${card.tapUrl}` });
    back.push({ key: 'privacy', label: 'Privacy',
      value: card.shared
        ? `This stamp card keeps a random card number, your stamps and the details you chose to share (see Your details above). ${config.publicBase}/privacy.html`
        : `This stamp card keeps a random card number and your stamps, nothing that says who you are. ${config.publicBase}/privacy.html` });
    return {
      formatVersion: 1,
      passTypeIdentifier: config.passTypeId,
      teamIdentifier: config.teamId,
      serialNumber: card.passId,
      webServiceURL: `${config.publicBase}/apple`,
      authenticationToken: token,
      organizationName: cafe.name,
      description: `${cafe.name} stamp card`,
      logoText: cafe.name,
      backgroundColor: css(bg),
      foregroundColor: css(fg),
      labelColor: css(fg),
      sharingProhibited: true,
      barcodes: [{ format: 'PKBarcodeFormatQR', message: card.cardId, messageEncoding: 'iso-8859-1', altText: formatShortCode(card.cardId) }],
      storeCard: {
        headerFields: [{ key: 'stamps', label: 'Stamps', value: `${Math.min(card.count, cafe.target)} / ${cafe.target}` }],
        secondaryFields: front,
        backFields: back,
      },
    };
  }

  /** The signed .pkpass for a card. logoPng: the café's logo when it is a PNG (Apple takes PNG only). */
  async function passFile({ card, cafe, saved = [], logoPng = null }) {
    const count = Math.min(card.count, cafe.target);
    // Transparent strip (scripts/apple-grid.mjs): white circles on dark cafe colours, dark ones on light colours.
    const ink = isLight(rgb(cafe.color)) ? 'dark' : 'light';
    const [icon, strip] = await Promise.all([config.assets('/assets/default-logo.png'), config.assets(`/assets/apple-grid/${ink}/${cafe.target}-${count}.png`)]);
    const logo = logoPng || icon;
    const files = [
      { name: 'pass.json', data: enc.encode(JSON.stringify(passJson(card, cafe, saved, await authToken(card.passId)))) },
      { name: 'icon.png', data: icon }, { name: 'icon@2x.png', data: icon },
      { name: 'logo.png', data: logo }, { name: 'logo@2x.png', data: logo },
      { name: 'strip.png', data: strip }, { name: 'strip@2x.png', data: strip }, { name: 'strip@3x.png', data: strip },
    ];
    const manifest = {};
    for (const f of files) manifest[f.name] = hex(await crypto.subtle.digest('SHA-1', f.data));
    const manifestBytes = enc.encode(JSON.stringify(manifest));
    const signature = await signDetached(manifestBytes, { certDer: certDer(), chainDer: [wwdrDer], key: await getPassKey(), nowMs: now() });
    return zip([...files, { name: 'manifest.json', data: manifestBytes }, { name: 'signature', data: signature }]);
  }

  // ---------- silent pushes ----------
  async function apnsJwt() {
    const hit = apnsTokenCache.get(config.apnsKeyId);
    if (hit && hit.until > Date.now()) return hit.token; // Apple wants a new one every 20-60 minutes
    const head = b64url(enc.encode(JSON.stringify({ alg: 'ES256', kid: config.apnsKeyId })));
    const body = b64url(enc.encode(JSON.stringify({ iss: config.teamId, iat: Math.floor(Date.now() / 1000) })));
    const sig = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, await getApnsKey(), enc.encode(`${head}.${body}`));
    const token = `${head}.${body}.${b64url(sig)}`;
    apnsTokenCache.set(config.apnsKeyId, { token, until: Date.now() + 40 * 60 * 1000 });
    return token;
  }

  async function pushAll(tokens) {
    if (!tokens.length) return;
    const jwt = await apnsJwt();
    const failures = [];
    await Promise.all(tokens.map(async (t) => {
      const res = await fetchFn(APNS + t, {
        method: 'POST',
        headers: { authorization: `bearer ${jwt}`, 'apns-topic': config.passTypeId, ...PUSH_HEADERS },
        body: '{}',
      });
      if (res.ok) return;
      const reason = ((await res.json().catch(() => ({}))).reason) || '';
      // The device no longer has the pass, or the token is wrong: forget that registration.
      if (res.status === 410 || reason === 'BadDeviceToken' || reason === 'Unregistered') { await store.dropApplePushToken(t); return; }
      failures.push(`${res.status} ${reason}`);
    }));
    if (failures.length) throw new Error(`apns ${failures.join(', ')}`);
  }

  const changed = async (passId) => pushAll(await store.touchApplePass(passId, now()));

  return {
    authToken,
    checkAuth,
    passFile,
    async setupCafe(cafe) { await store.touchApplePassesOfCafe(cafe.id, now()); },
    async createSaveLink(card) {
      await store.addApplePass(card.passId, card.cafeId, now());
      return `${config.publicBase}/apple/pass/${card.passId}.pkpass?t=${await authToken(card.passId)}`;
    },
    async updateCount(card) { await changed(card.passId); },
    async markRedeemed(oldCard, newCard) { await changed(newCard.passId); },
    async addMessage(card, cafe, msg) { await pushAll(await store.setAppleMessage(card.passId, msg.messageId, now())); },
  };
}
