import { test, expect } from '@playwright/test';

const CARD = '7K3QW9XBDFGHJKMNPQRSTVWXYZ';
const SHORT = '7K3Q-W9XB';

/** Mock the Apps Script API. `reply(body)` returns the JSON the server would send. */
async function mockApi(page, reply) {
  const requests = [];
  await page.route('https://script.google.com/**', async (route) => {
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
    await page.route('https://script.google.com/**', async (route) => {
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
