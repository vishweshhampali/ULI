import { test, expect } from '@playwright/test';
import { API_URL } from '../../web/config.js';

const isApi = (url) => url.href.startsWith(API_URL);

const CARD = '7K3QW9XBDFGHJKMNPQRSTVWXYZ';
const SHORT = '7K3Q-W9XB';

/** Mock the Apps Script API. `reply(body)` returns the JSON the server would send. */
async function mockApi(page, reply) {
  const requests = [];
  await page.route(isApi, async (route) => {
    const body = JSON.parse(route.request().postData() || '{}');
    requests.push(body);
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      headers: { 'Access-Control-Allow-Origin': '*' },
      body: JSON.stringify(reply(body)),
    });
  });
  return requests;
}

const card = (count, target = 9) => ({ shortCode: SHORT, count, target, full: count >= target });

test.describe('stamp page', () => {
  test('asks for set-up when the phone has no staff link', async ({ page }) => {
    await page.goto('/stamp.html');
    await expect(page.getByText("This phone isn't set up")).toBeVisible();
  });

  test('saves the staff secret from the fragment and removes it from the address bar', async ({ page }) => {
    await page.goto('/stamp.html#c=cafe-a&k=SECRET123');
    await expect(page).toHaveURL(/\/stamp\.html$/);
    const saved = await page.evaluate(() => JSON.parse(localStorage.getItem('staff')));
    expect(saved).toEqual({ cafe: 'cafe-a', token: 'SECRET123' });
  });

  test('typed code: confirm, stamp, next customer', async ({ page }) => {
    const requests = await mockApi(page, () => ({ ok: true, walletSynced: true, card: card(4) }));
    await page.goto('/stamp.html#c=cafe-a&k=SECRET123');
    // No camera in the test browser: the page must say so and still work.
    await expect(page.getByText('Camera unavailable')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Switch camera' })).toBeHidden();

    await page.getByPlaceholder('ABCD-EFGH').fill('7k3q-w9xb');
    await page.getByRole('button', { name: 'Use code' }).click();
    await expect(page.locator('#confirmCode')).toHaveText(SHORT);
    expect(requests).toHaveLength(0); // nothing sent before confirming

    await page.getByRole('button', { name: 'Confirm stamp' }).click();
    await expect(page.locator('#resultMsg')).toHaveText('Stamped.');
    await expect(page.locator('#resultCount')).toHaveText('4/9');
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({ action: 'stamp', cafe: 'cafe-a', token: 'SECRET123', card: '7k3q-w9xb' });
    expect(requests[0].req).toMatch(/^[0-9a-f]{32}$/);
    await expect(page.getByRole('button', { name: 'Give reward and reset card' })).toBeHidden();

    await page.getByRole('button', { name: 'Next customer' }).click();
    await expect(page.getByPlaceholder('ABCD-EFGH')).toHaveValue('');
  });

  test('one tap sends one stamp, even if tapped twice', async ({ page }) => {
    const requests = await mockApi(page, () => ({ ok: true, card: card(1) }));
    await page.goto('/stamp.html#c=cafe-a&k=S');
    await page.getByPlaceholder('ABCD-EFGH').fill(CARD);
    await page.getByRole('button', { name: 'Use code' }).click();
    const btn = page.getByRole('button', { name: 'Confirm stamp' });
    await btn.dblclick();
    await expect(page.locator('#resultCount')).toHaveText('1/9');
    expect(requests).toHaveLength(1);
  });

  test('full card: offers redeem, redeem resets to 0', async ({ page }) => {
    const requests = await mockApi(page, (b) => (b.action === 'stamp'
      ? { ok: true, card: card(9) }
      : { ok: true, card: { shortCode: 'ZZZZ-0000', count: 0, target: 9, full: false } }));
    await page.goto('/stamp.html#c=cafe-a&k=S');
    await page.getByPlaceholder('ABCD-EFGH').fill(CARD);
    await page.getByRole('button', { name: 'Use code' }).click();
    await page.getByRole('button', { name: 'Confirm stamp' }).click();
    await expect(page.locator('#resultMsg')).toHaveText('Stamped. Card is now full!');

    await page.getByRole('button', { name: 'Give reward and reset card' }).click();
    await expect(page.locator('#resultMsg')).toHaveText('Reward given. The card is reset to 0.');
    await expect(page.locator('#resultCount')).toHaveText('0/9');
    await expect(page.getByRole('button', { name: 'Give reward and reset card' })).toBeHidden();
    expect(requests.map((r) => r.action)).toEqual(['stamp', 'redeem']);
    expect(requests[1].card).toBe(CARD);
    expect(requests[1].req).not.toBe(requests[0].req);
  });

  for (const [error, text] of [
    ['wrong_cafe', 'This card belongs to a different café.'],
    ['redeemed', 'This card was already redeemed.'],
    ['too_soon', 'Already stamped in the last minute.'],
    ['unauthorised', 'This phone is not set up for this café.'],
  ]) {
    test(`shows a clear message for ${error}`, async ({ page }) => {
      await mockApi(page, () => ({ ok: false, error }));
      await page.goto('/stamp.html#c=cafe-a&k=S');
      await page.getByPlaceholder('ABCD-EFGH').fill(CARD);
      await page.getByRole('button', { name: 'Use code' }).click();
      await page.getByRole('button', { name: 'Confirm stamp' }).click();
      await expect(page.locator('#resultMsg')).toContainText(text);
      await expect(page.locator('#resultMsg')).toHaveClass(/bad/);
    });
  }

  test('lost connection: retries quietly, then "Try again" resends the same request', async ({ page }) => {
    const sent = [];
    let online = false;
    await page.route(isApi, async (route) => {
      sent.push(JSON.parse(route.request().postData()));
      if (!online) return route.abort();
      await route.fulfill({ status: 200, contentType: 'application/json', headers: { 'Access-Control-Allow-Origin': '*' },
        body: JSON.stringify({ ok: true, card: card(5) }) });
    });
    await page.goto('/stamp.html#c=cafe-a&k=S');
    await page.getByPlaceholder('ABCD-EFGH').fill(CARD);
    await page.getByRole('button', { name: 'Use code' }).click();
    await page.getByRole('button', { name: 'Confirm stamp' }).click();
    await expect(page.locator('#resultMsg')).toHaveText('Not confirmed: no answer from the server.', { timeout: 10_000 });
    await expect(page.getByText('never stamped twice')).toBeVisible();
    expect(sent).toHaveLength(3); // first try plus two quiet retries

    online = true;
    await page.getByRole('button', { name: 'Try again' }).click();
    await expect(page.locator('#resultMsg')).toHaveText('Stamped.');
    await expect(page.locator('#resultCount')).toHaveText('5/9');
    await expect(page.getByRole('button', { name: 'Try again' })).toBeHidden();
    expect(new Set(sent.map((b) => b.req)).size).toBe(1); // every attempt was the same request
  });

  test('a server error is retried with the same request too', async ({ page }) => {
    let n = 0;
    const requests = await mockApi(page, () => (++n === 1 ? { ok: false, error: 'server_error' } : { ok: true, card: card(2) }));
    await page.goto('/stamp.html#c=cafe-a&k=S');
    await page.getByPlaceholder('ABCD-EFGH').fill(CARD);
    await page.getByRole('button', { name: 'Use code' }).click();
    await page.getByRole('button', { name: 'Confirm stamp' }).click();
    await expect(page.locator('#resultMsg')).toHaveText('Stamped.');
    expect(requests).toHaveLength(2);
    expect(requests[1].req).toBe(requests[0].req);
  });
});

test.describe('join page', () => {
  test('one tap creates a card and opens the save link', async ({ page }) => {
    const requests = await mockApi(page, () => ({ ok: true, link: 'http://localhost:4173/style.css?saved' }));
    await page.goto('/join.html?c=cafe-a');
    expect(requests).toHaveLength(0); // no card is created just by opening the page
    await page.getByRole('button', { name: 'Add to Google Wallet' }).click();
    await expect(page).toHaveURL(/saved$/);
    expect(requests).toEqual([{ action: 'join', cafe: 'cafe-a' }]);
  });

  test('a second scan on the same phone points to the existing card instead of making another', async ({ page }) => {
    const requests = await mockApi(page, () => ({ ok: true, link: 'http://localhost:4173/style.css?saved' }));
    await page.goto('/join.html?c=cafe-a');
    await page.getByRole('button', { name: 'Add to Google Wallet' }).click();
    await expect(page).toHaveURL(/saved$/);

    await page.goto('/join.html?c=cafe-a');
    await expect(page.getByText('You already have a stamp card for this café')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Add to Google Wallet' })).toBeHidden();
    await page.goto('/join.html?c=cafe-b'); // another café is fine
    await expect(page.getByRole('button', { name: 'Add to Google Wallet' })).toBeVisible();

    await page.goto('/join.html?c=cafe-a');
    await page.getByRole('button', { name: 'I deleted or lost it' }).click();
    await page.getByRole('button', { name: 'Add to Google Wallet' }).click();
    await expect(page).toHaveURL(/saved$/);
    expect(requests).toHaveLength(2);
  });

  test('explains an unknown café', async ({ page }) => {
    await mockApi(page, () => ({ ok: false, error: 'unknown_cafe' }));
    await page.goto('/join.html?c=nope');
    await page.getByRole('button', { name: 'Add to Google Wallet' }).click();
    await expect(page.getByText('This QR code is not set up')).toBeVisible();
  });

  test('links to the privacy page, which promises no tracking', async ({ page }) => {
    await page.goto('/join.html?c=cafe-a');
    await page.getByRole('link', { name: 'Privacy' }).click();
    await expect(page).toHaveURL(/privacy\.html$/);
    await expect(page.getByText('No device ID, IP address or location.')).toBeVisible();
  });

  test('asks for nothing personal', async ({ page }) => {
    await page.goto('/join.html?c=cafe-a');
    await expect(page.locator('input, textarea, select')).toHaveCount(0);
  });
});

test('counter page renders a QR code for the join link', async ({ page }) => {
  await page.goto('/counter.html?c=cafe-a');
  await expect(page.locator('#qr svg')).toBeVisible();
  await expect(page.locator('#url')).toHaveText('http://localhost:4173/join.html?c=cafe-a');
});

test.describe('café owner page', () => {
  const signedIn = async (page) => {
    await page.addInitScript(() => {
      if (!sessionStorage.getItem('oauthState')) { sessionStorage.setItem('oauthState', 'st'); sessionStorage.setItem('oauthNonce', 'nn'); }
    });
  };

  test('offers Google sign-in asking for the email only', async ({ page }) => {
    await page.goto('/start.html');
    const href = await page.locator('#signinLink').getAttribute('href');
    const q = new URL(href).searchParams;
    expect(href).toMatch(/^https:\/\/accounts\.google\.com\/o\/oauth2\/v2\/auth\?/);
    expect(q.get('response_type')).toBe('id_token');
    expect(q.get('scope')).toBe('openid email');
    expect(q.get('redirect_uri')).toBe('http://localhost:4173/start.html');
    expect(q.get('nonce')).toMatch(/^[0-9a-f]{32}$/);
  });

  test('ignores a token that did not come from our own sign-in request', async ({ page }) => {
    const requests = await mockApi(page, () => ({ ok: true, email: 'x@y', cafes: [] }));
    await page.goto('/start.html#id_token=FORGED&state=guess');
    await expect(page.getByRole('button', { name: 'Sign in with Google' })).toBeVisible();
    expect(requests).toHaveLength(0);
  });

  test('sign up a café: shows the staff link once, as a QR code', async ({ page }) => {
    await signedIn(page);
    let cafes = [];
    const requests = await mockApi(page, (b) => {
      if (b.action === 'mycafes') return { ok: true, email: 'owner@example.com', cafes };
      if (b.action === 'signup') {
        cafes = [{ id: 'corner-cafe-ab12c', name: b.name, target: b.target }];
        return { ok: true, cafe: cafes[0], staffToken: 'TOKEN123' };
      }
      if (b.action === 'cafecards') return { ok: true, summary: { customers: 0, collecting: 0, stamps: 0, rewards: 0 }, cards: [] };
      return { ok: false, error: 'unknown_action' };
    });
    await page.goto('/start.html#id_token=IDTOKEN&state=st');
    await expect(page).toHaveURL(/\/start\.html$/);
    await expect(page.getByText('owner@example.com')).toBeVisible();
    expect(requests[0]).toEqual({ action: 'mycafes', idToken: 'IDTOKEN', nonce: 'nn' });

    await page.getByLabel('Café name').fill('Corner Café');
    await page.getByLabel('Stamps for a reward').fill('8');
    await page.getByRole('button', { name: 'Create stamp card' }).click();
    await expect(page.locator('#staffLink')).toHaveText('http://localhost:4173/stamp.html#c=corner-cafe-ab12c&k=TOKEN123');
    await expect(page.locator('#staffQr svg')).toBeVisible();
    expect(requests.find((r) => r.action === 'signup')).toMatchObject({ name: 'Corner Café', target: 8, idToken: 'IDTOKEN' });
    await expect(page.getByRole('link', { name: 'Counter QR poster' })).toHaveAttribute('href', 'http://localhost:4173/counter.html?c=corner-cafe-ab12c');
    await expect(page.getByRole('button', { name: 'Download cards (spreadsheet)' })).toBeEnabled();

    await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
    await page.getByRole('button', { name: 'Copy link' }).click();
    await expect(page.getByRole('button', { name: 'Copied ✓' })).toBeVisible();

    await page.getByRole('button', { name: "I've opened it on the shop phone" }).click();
    await expect(page.locator('#staffBox')).toBeHidden();
    await expect(page.locator('#msg')).toContainText('Staff phone set up');
    await expect(page.locator('#staffLink')).toHaveText('');
  });

  test('shows totals, downloads the cards as a spreadsheet file, removes a card', async ({ page }) => {
    await signedIn(page);
    const cards = [
      { code: 'ABCD-EFGH', customer: 'P1P1P1', count: 9, redeemed: true, lastStampAt: Date.parse('2026-11-30T10:05:00') },
      { code: 'JKMN-PQRS', customer: 'P1P1P1', count: 2, redeemed: false, lastStampAt: Date.parse('2026-12-01T08:00:00') },
    ];
    const requests = await mockApi(page, (b) => ({
      mycafes: { ok: true, email: 'owner@example.com', cafes: [{ id: 'corner-cafe-ab12c', name: 'Corner Café', target: 9 }] },
      cafecards: { ok: true, summary: { customers: 1, collecting: 1, stamps: 11, rewards: 1 }, cards },
      removecard: { ok: true, removed: 2 },
    })[b.action]);
    await page.goto('/start.html#id_token=IDTOKEN&state=st');
    await expect(page.locator('.tstamps')).toHaveText('11');
    await expect(page.locator('.trewards')).toHaveText('1');
    await expect(page.locator('#alerts')).toBeEmpty(); // not an admin

    const [download] = await Promise.all([
      page.waitForEvent('download'),
      page.getByRole('button', { name: 'Download cards (spreadsheet)' }).click(),
    ]);
    expect(download.suggestedFilename()).toMatch(/^corner-cafe-ab12c-cards-\d{4}-\d{2}-\d{2}\.csv$/);
    const text = (await (await import('node:fs/promises')).readFile(await download.path(), 'utf8'));
    expect(text.split('\r\n').slice(0, 3)).toEqual([
      '\ufeffCard code,Customer,Stamps,Reward given,Last stamp',
      'ABCD-EFGH,P1P1P1,9,Yes,2026-11-30 10:05',
      'JKMN-PQRS,P1P1P1,2,,2026-12-01 08:00',
    ]);

    page.once('dialog', (d) => d.accept());
    await page.getByText("Remove a customer's card").click();
    await page.getByPlaceholder('ABCD-EFGH').fill('jkmn-pqrs');
    await page.getByRole('button', { name: 'Remove card' }).click();
    await expect(page.locator('#msg')).toHaveText('Card removed.');
    expect(requests.find((r) => r.action === 'removecard')).toMatchObject({ cafe: 'corner-cafe-ab12c', code: 'jkmn-pqrs', idToken: 'IDTOKEN' });
  });

  test('admin accounts see service alerts', async ({ page }) => {
    await signedIn(page);
    await mockApi(page, () => ({ ok: true, email: 'admin@example.com', cafes: [],
      alerts: [{ kind: 'wallet', subject: 'Google Wallet calls are failing', body: 'updateCount 429', createdAt: Date.now() }] }));
    await page.goto('/start.html#id_token=IDTOKEN&state=st');
    await expect(page.getByText('Service alerts (last 7 days): 1')).toBeVisible();
    await expect(page.getByText('Google Wallet calls are failing')).toBeVisible();
  });

  test('an expired sign-in goes back to the sign-in button', async ({ page }) => {
    await signedIn(page);
    await mockApi(page, () => ({ ok: false, error: 'signin' }));
    await page.goto('/start.html#id_token=OLD&state=st');
    await expect(page.getByRole('button', { name: 'Sign in with Google' })).toBeVisible();
  });
});

test('the stamp page treats "in progress" as not confirmed and retries the same request', async ({ page }) => {
  let n = 0;
  const requests = await mockApi(page, () => (++n < 3 ? { ok: false, error: 'in_progress' } : { ok: true, card: card(3) }));
  await page.goto('/stamp.html#c=cafe-a&k=S');
  await page.getByPlaceholder('ABCD-EFGH').fill(CARD);
  await page.getByRole('button', { name: 'Use code' }).click();
  await page.getByRole('button', { name: 'Confirm stamp' }).click();
  await expect(page.locator('#resultMsg')).toHaveText('Stamped.', { timeout: 10_000 });
  expect(new Set(requests.map((r) => r.req)).size).toBe(1);
});
