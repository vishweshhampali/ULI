/**
 * Just enough ASN.1 DER to sign an Apple Wallet pass: a detached PKCS#7 / CMS SignedData
 * over manifest.json, made with Web Crypto (no libraries, fast on Workers).
 */

// ---------- writing ----------

const concat = (parts) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let i = 0;
  for (const p of parts) { out.set(p, i); i += p.length; }
  return out;
};

function len(n) {
  if (n < 0x80) return Uint8Array.of(n);
  const bytes = [];
  for (let v = n; v > 0; v = Math.floor(v / 256)) bytes.unshift(v & 0xff);
  return Uint8Array.of(0x80 | bytes.length, ...bytes);
}

export const tlv = (tag, ...content) => {
  const body = concat(content);
  return concat([Uint8Array.of(tag), len(body.length), body]);
};
export const seq = (...c) => tlv(0x30, ...c);
export const set = (...c) => tlv(0x31, ...c);
export const int = (n) => tlv(0x02, Uint8Array.of(n));
export const nul = () => Uint8Array.of(0x05, 0x00);
export const octets = (b) => tlv(0x04, b);
export const ctx = (n, ...c) => tlv(0xa0 + n, ...c); // [n] constructed

export function oid(dotted) {
  const [a, b, ...rest] = dotted.split('.').map(Number);
  const out = [40 * a + b];
  for (const v of rest) {
    const chunk = [v & 0x7f];
    for (let x = Math.floor(v / 128); x > 0; x = Math.floor(x / 128)) chunk.unshift(0x80 | (x & 0x7f));
    out.push(...chunk);
  }
  return tlv(0x06, Uint8Array.from(out));
}

/** UTCTime, e.g. 261212093000Z (valid for 1950-2049). */
export function utcTime(ms) {
  const d = new Date(ms);
  const p = (n) => String(n).padStart(2, '0');
  const s = `${p(d.getUTCFullYear() % 100)}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}Z`;
  return tlv(0x17, new TextEncoder().encode(s));
}

// ---------- reading ----------

/** One element at `at`: its tag, where its content starts and ends, and where the whole element ends. */
export function read(der, at = 0) {
  const tag = der[at];
  let n = der[at + 1];
  let start = at + 2;
  if (n & 0x80) {
    const k = n & 0x7f;
    n = 0;
    for (let i = 0; i < k; i++) n = n * 256 + der[start + i];
    start += k;
  }
  return { tag, start, end: start + n, next: start + n, raw: der.subarray(at, start + n) };
}

/** The children of a constructed element. */
export function children(der, el) {
  const out = [];
  for (let at = el.start; at < el.end;) { const c = read(der, at); out.push(c); at = c.next; }
  return out;
}

/** From an X.509 certificate: the raw issuer Name and serial INTEGER (to name the signer). */
export function issuerAndSerial(certDer) {
  const tbs = children(certDer, read(certDer))[0];
  const f = children(certDer, tbs);
  const i = f[0].tag === 0xa0 ? 1 : 0; // skip the optional [0] version
  return { serial: f[i].raw, issuer: f[i + 2].raw };
}

export function pemToDer(pem) {
  const b64 = pem.replace(/-----[^-]+-----/g, '').replace(/\s+/g, '');
  return Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
}

// ---------- CMS SignedData ----------

const OID = {
  data: '1.2.840.113549.1.7.1',
  signedData: '1.2.840.113549.1.7.2',
  contentType: '1.2.840.113549.1.9.3',
  messageDigest: '1.2.840.113549.1.9.4',
  signingTime: '1.2.840.113549.1.9.5',
  sha256: '2.16.840.1.101.3.4.2.1',
  rsaEncryption: '1.2.840.113549.1.1.1',
};

/**
 * Detached signature of `content` (manifest.json bytes), as Apple Wallet wants it:
 * signed by the Pass Type ID certificate, with Apple's WWDR intermediate included.
 * key: a Web Crypto RSASSA-PKCS1-v1_5 / SHA-256 private key.
 */
export async function signDetached(content, { certDer, chainDer = [], key, nowMs = Date.now() }) {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', content));
  const sha256 = seq(oid(OID.sha256), nul());
  const attrs = [
    seq(oid(OID.contentType), set(oid(OID.data))),
    seq(oid(OID.signingTime), set(utcTime(nowMs))),
    seq(oid(OID.messageDigest), set(octets(digest))),
  ];
  // The signature covers the attributes encoded as a SET; in the SignerInfo they appear as [0].
  const signed = set(...attrs);
  const signature = new Uint8Array(await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, signed));
  const { issuer, serial } = issuerAndSerial(certDer);
  const signerInfo = seq(
    int(1),
    seq(issuer, serial),
    sha256,
    tlv(0xa0, ...attrs),
    seq(oid(OID.rsaEncryption), nul()),
    octets(signature),
  );
  const signedData = seq(
    int(1),
    set(sha256),
    seq(oid(OID.data)), // detached: no content
    tlv(0xa0, certDer, ...chainDer),
    set(signerInfo),
  );
  return seq(oid(OID.signedData), ctx(0, signedData));
}
