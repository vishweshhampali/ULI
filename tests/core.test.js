// Pure helpers of the live server core (worker/src/core.js). The full request flow is in tests/worker/.
import { describe, it, expect } from 'vitest';
import { randomBytes } from 'node:crypto';
import { base32Encode, normalizeCode, parseCardInput, formatShortCode, decideStamp } from '../worker/src/core.js';

describe('ids and codes', () => {
  it('encodes 16 bytes to 26 Crockford base32 chars', () => {
    const id = base32Encode(new Array(16).fill(255));
    expect(id).toHaveLength(26);
    expect(id).toBe('ZZZZZZZZZZZZZZZZZZZZZZZZZW');
    expect(base32Encode([0, 0, 0, 0, 0])).toBe('00000000');
  });

  it('random ids are unique', () => {
    const ids = new Set(Array.from({ length: 2000 }, () => base32Encode([...randomBytes(16)])));
    expect(ids.size).toBe(2000);
  });

  it('normalises typed codes (case, dashes, look-alikes)', () => {
    expect(normalizeCode(' abcd-efgo ')).toBe('ABCDEFG0');
    expect(normalizeCode('il')).toBe('11');
  });

  it('parses a full card id or a short code, rejects anything else', () => {
    const id = base32Encode([...randomBytes(16)]);
    expect(parseCardInput(id)).toEqual({ cardId: id });
    expect(parseCardInput(formatShortCode(id))).toEqual({ short: id.slice(0, 8) });
    expect(parseCardInput('hello')).toBeNull();
    expect(parseCardInput('')).toBeNull();
    expect(parseCardInput('https://evil.example/x')).toBeNull();
    expect(parseCardInput('UUUUUUUU')).toBeNull(); // U is not Crockford
  });
});

describe('decideStamp', () => {
  const base = { cardId: 'X', cafeId: 'cafe-a', count: 2, redeemed: false, lastStampAt: 0 };
  it('applies the double-stamp interval only once the card has stamps', () => {
    expect(decideStamp({ ...base, lastStampAt: 1000 }, 'cafe-a', 9, 30_000, 60_000)).toEqual({ ok: false, error: 'too_soon' });
    expect(decideStamp({ ...base, count: 0, lastStampAt: 1000 }, 'cafe-a', 9, 30_000, 60_000)).toMatchObject({ ok: true, count: 1 });
    expect(decideStamp({ ...base, lastStampAt: 1000 }, 'cafe-a', 9, 61_000, 60_000)).toMatchObject({ ok: true, count: 3 });
  });

  it('rejects other cafés and redeemed cards', () => {
    expect(decideStamp(null, 'cafe-a', 9, 0, 60_000)).toEqual({ ok: false, error: 'not_found' });
    expect(decideStamp(base, 'cafe-b', 9, 0, 60_000)).toEqual({ ok: false, error: 'wrong_cafe' });
    expect(decideStamp({ ...base, redeemed: true }, 'cafe-a', 9, 0, 60_000)).toEqual({ ok: false, error: 'redeemed' });
  });

  it('several stamps fill the card and carry the rest over', () => {
    expect(decideStamp(base, 'cafe-a', 9, 0, 60_000, 3)).toEqual({ ok: true, count: 5, reward: false, carry: 0 });
    // 2 + 8 on a 9-card: 7 fill it, the reward takes one item, 0 carried; saving the reward carries 1.
    expect(decideStamp(base, 'cafe-a', 9, 0, 60_000, 8)).toEqual({ ok: true, count: 9, reward: true, carry: 0 });
    expect(decideStamp(base, 'cafe-a', 9, 0, 60_000, 8, true)).toEqual({ ok: true, count: 9, reward: true, carry: 1 });
  });
});
