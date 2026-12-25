// Free plan use: counting Worker and tap doorbell requests, the admin view, and the 70% alert.
import { describe, it, expect, beforeEach } from 'vitest';
import worker, { makeDeps, resetUsageCounter } from '../../worker/src/index.js';
import { handleRequest, runCron, FREE_LIMITS, usageDay } from '../../worker/src/core.js';
import { fakeD1 } from './d1.js';

const ADMIN = 'admin@example.com';

function setup() {
  const env = { DB: fakeD1(), ADMIN_EMAILS: ADMIN };
  const clock = { t: Date.parse('2026-12-26T09:00:00Z') };
  const deps = makeDeps(env, {
    now: () => clock.t,
    wallet: { setupCafe: async () => {}, createSaveLink: async () => 'x', updateCount: async () => {}, markRedeemed: async () => {}, addMessage: async () => {} },
    verifyIdToken: async (token, nonce) => (token.startsWith('good:') && nonce === 'n' ? token.slice(5) : null),
  }, 'https://w.example');
  const call = (body) => handleRequest(body, deps);
  const rows = (sql) => env.DB.raw.prepare(sql).all();
  return { env, deps, clock, call, rows };
}

describe('Free plan use', () => {
  let s;
  beforeEach(() => { s = setup(); resetUsageCounter(); });

  it('the Worker counts its requests in batches of 20 (one write per batch), with the bell route as a doorbell request', async () => {
    const pending = [];
    const get = (path) => worker.fetch(new Request(`https://w.example${path}`), s.env, { waitUntil: (p) => pending.push(p) });
    for (let i = 0; i < 19; i++) await get('/api');
    await Promise.all(pending);
    expect(s.rows("SELECT * FROM counters WHERE key LIKE 'usage:%'")).toEqual([]); // not yet
    await get('/api/bell?t=nope'); // the 20th: refused, but it still ran the Worker and counts as a doorbell try
    await Promise.all(pending);
    const day = usageDay(Date.now());
    expect(await s.deps.store.usageOn(day)).toEqual({ worker: 20, bell: 1 });
    for (let i = 0; i < 20; i++) await get('/api');
    await Promise.all(pending);
    expect((await s.deps.store.usageOn(day)).worker).toBe(40);
  });

  it('the admin page gets today\'s counts and the limits; others get nothing', async () => {
    const day = usageDay(s.clock.t);
    await s.deps.store.addUsage(day, 1234, 56, s.clock.t + 86400000);
    const session = (await s.call({ action: 'login', idToken: `good:${ADMIN}`, nonce: 'n' })).session;
    const r = await s.call({ action: 'admincafes', session });
    expect(r.usage).toEqual({ day, worker: 1234, bell: 56, limits: FREE_LIMITS, warnAt: 0.7 });
    const other = (await s.call({ action: 'login', idToken: 'good:someone@example.com', nonce: 'n' })).session;
    expect((await s.call({ action: 'admincafes', session: other })).usage).toBeUndefined();
  });

  it('an alert goes out once a day when either count passes 70% of the limit', async () => {
    const day = usageDay(s.clock.t);
    await s.deps.store.addUsage(day, 69999, 0, s.clock.t + 86400000);
    await runCron(s.deps, s.clock.t, { housekeeping: false });
    expect(s.rows('SELECT * FROM alerts')).toEqual([]);
    await s.deps.store.addUsage(day, 1, 0, s.clock.t + 86400000);
    await runCron(s.deps, s.clock.t, { housekeeping: false });
    await runCron(s.deps, s.clock.t + 600000, { housekeeping: false }); // ten minutes later: no second alert
    const alerts = s.rows('SELECT kind, subject, body FROM alerts');
    expect(alerts).toHaveLength(1);
    expect(alerts[0].kind).toBe(`usage:worker:${day}`);
    expect(alerts[0].subject).toBe("Near the Free plan's daily limit: Worker requests");
    expect(alerts[0].body).toContain('70,000 Worker requests so far today (UTC), of 100,000');
  });
});
