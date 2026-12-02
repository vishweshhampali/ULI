/** Crypto helpers on WebCrypto (Workers and Node both have it). No dependencies. */

const enc = new TextEncoder();

export function b64url(bytes) {
  let s = '';
  for (const b of new Uint8Array(bytes)) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function b64urlDecode(s) {
  const bin = atob(s.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((s.length + 3) % 4));
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}

export async function sha256Hex(s) {
  const d = await crypto.subtle.digest('SHA-256', enc.encode(s));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

export const randomBytes = (n) => crypto.getRandomValues(new Uint8Array(n));

const RS256 = { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' };

/** Imports a PEM private key (as in a Google service-account JSON) for RS256 signing. */
export async function importPrivateKey(pem) {
  const der = b64urlDecode(pem.replace(/-----[^-]+-----/g, '').replace(/\s+/g, '').replace(/\+/g, '-').replace(/\//g, '_'));
  return crypto.subtle.importKey('pkcs8', der, RS256, false, ['sign']);
}

export async function signJwt(claims, key) {
  const head = b64url(enc.encode(JSON.stringify({ alg: 'RS256', typ: 'JWT' })));
  const body = b64url(enc.encode(JSON.stringify(claims)));
  const sig = await crypto.subtle.sign(RS256, key, enc.encode(`${head}.${body}`));
  return `${head}.${body}.${b64url(sig)}`;
}

// ---------- Google sign-in (ID tokens) ----------

const GOOGLE_CERTS = 'https://www.googleapis.com/oauth2/v3/certs';
let certCache = { keys: null, until: 0 };

/**
 * Checks a Google ID token: signature (Google's published keys), issuer, audience
 * (our OAuth client ID), expiry, nonce and a verified email. Returns the email or null.
 */
export async function verifyGoogleIdToken(token, nonce, { clientId, fetchFn = fetch, nowMs = Date.now() }) {
  try {
    const [h, p, s] = token.split('.');
    if (!h || !p || !s || !clientId) return null;
    const header = JSON.parse(new TextDecoder().decode(b64urlDecode(h)));
    const claims = JSON.parse(new TextDecoder().decode(b64urlDecode(p)));
    if (header.alg !== 'RS256') return null;

    if (!certCache.keys || nowMs > certCache.until) {
      const res = await fetchFn(GOOGLE_CERTS);
      if (!res.ok) return null;
      certCache = { keys: (await res.json()).keys, until: nowMs + 3600 * 1000 };
    }
    const jwk = certCache.keys.find((k) => k.kid === header.kid);
    if (!jwk) return null;
    const key = await crypto.subtle.importKey('jwk', jwk, RS256, false, ['verify']);
    const valid = await crypto.subtle.verify(RS256, key, b64urlDecode(s), enc.encode(`${h}.${p}`));
    if (!valid) return null;

    if (!['accounts.google.com', 'https://accounts.google.com'].includes(claims.iss)) return null;
    if (claims.aud !== clientId) return null;
    if (!(claims.exp * 1000 > nowMs)) return null;
    if (!nonce || claims.nonce !== nonce) return null;
    if (claims.email_verified !== true || typeof claims.email !== 'string') return null;
    return claims.email.toLowerCase();
  } catch {
    return null;
  }
}

/** For tests: forget cached Google keys. */
export function resetCertCache() { certCache = { keys: null, until: 0 }; }
