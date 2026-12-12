import { API_URL } from './config.js';

// text/plain keeps the request "simple", so the browser sends no CORS preflight
// (Apps Script could not answer one; the Worker can, but simple requests are faster).
// Speed check: while the server sends Server-Timing (its TIMING switch), remember how long the
// last call of each action took: the whole wait on this phone, and the part spent on the server.
export const timings = {};

export async function call(body, { timeoutMs = 15000 } = {}) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const t0 = performance.now();
    const res = await fetch(API_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain;charset=utf-8' },
      body: JSON.stringify(body),
      signal: ctrl.signal,
    });
    const data = await res.json(); // error statuses still carry {ok:false, error}
    const st = res.headers.get('Server-Timing');
    const server = st && /total;dur=(\d+)/.exec(st);
    if (server) timings[body.action] = { waitMs: Math.round(performance.now() - t0), serverMs: Number(server[1]) };
    return data;
  } catch {
    return { ok: false, error: 'network' };
  } finally {
    clearTimeout(timer);
  }
}
