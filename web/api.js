import { API_URL } from './config.js';

// text/plain keeps the request "simple", so the browser sends no CORS preflight
// (Apps Script could not answer one; the Worker can, but simple requests are faster).
export async function call(body, { timeoutMs = 15000 } = {}) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(API_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain;charset=utf-8' },
      body: JSON.stringify(body),
      signal: ctrl.signal,
    });
    return await res.json(); // error statuses still carry {ok:false, error}
  } catch {
    return { ok: false, error: 'network' };
  } finally {
    clearTimeout(timer);
  }
}
