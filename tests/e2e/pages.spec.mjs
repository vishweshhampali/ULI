import { test, expect } from '@playwright/test';
// Pages call the API on their own address, at /api.
const isApi = (url) => url.pathname === '/api';

const CARD = '7K3QW9XBDFGHJKMNPQRSTVWXYZ';
const SHORT = '7K3Q-W9XB';

/** Mock the Apps Script API. `reply(body)` returns the JSON the server would send. */
// The stamp page looks a card up ('cardinfo') right after a scan. Those lookups are kept apart in
// requests.lookups, and answered by `info` (default: not available, so the page works without it).
// The stamp page also asks who tapped the till sticker ('taprequests'): kept apart in requests.taps,
// answered by `taps` (default: tap to stamp off).
async function mockApi(page, reply, info = () => ({ ok: false, error: 'unknown_action' }), taps = () => ({ ok: true, tap: false, waiting: [] })) {
  const requests = [];
  requests.lookups = [];
  requests.taps = [];
  await page.route(isApi, async (route) => {
    const body = JSON.parse(route.request().postData() || '{}');
    const lookup = body.action === 'cardinfo';
    const tapList = body.action === 'taprequests';
    (lookup ? requests.lookups : tapList ? requests.taps : requests).push(body);
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      headers: { 'Access-Control-Allow-Origin': '*' },
      body: JSON.stringify(lookup ? info(body) : tapList ? taps(body) : reply(body)),
    });
  });
  return requests;
}

const INFO = { ok: true, cafe: { id: 'cafe-a', name: 'Bean Bar', target: 8, reward: 'Free coffee', color: '#1e6b52', logoUrl: null } };
// The stamp page works with the business owner's sign-in (no staff links).
async function openStamp(page, session = 'S') {
  await page.addInitScript((s) => localStorage.setItem('comeagainSession', s), session);
  await page.goto('/stamp.html?cafe=cafe-a');
}
const card = (count, target = 9) => ({ shortCode: SHORT, count, target, full: count >= target });

test.describe('stamp page', () => {
  test('not signed in on this phone: asks to sign in', async ({ page }) => {
    await page.goto('/stamp.html?cafe=cafe-a');
    await expect(page.getByText("sign in with the business's Google account first")).toBeVisible();
    await expect(page.locator('#signinGo')).toHaveAttribute('href', 'start.html');
  });

  test('an old staff link is wiped and explained', async ({ page }) => {
    await page.addInitScript(() => { if (!sessionStorage.getItem('x')) { sessionStorage.setItem('x', '1'); localStorage.setItem('staff', '{"cafe":"cafe-a","token":"T"}'); } });
    await page.goto('/stamp.html#c=cafe-a&k=SECRET123');
    await expect(page).toHaveURL(/\/stamp\.html$/);
    await expect(page.getByText('Staff links are no longer used')).toBeVisible();
    expect(await page.evaluate(() => localStorage.getItem('staff'))).toBeNull();
  });

  test('signed in with several businesses and no business chosen: pick one', async ({ page }) => {
    await mockApi(page, () => ({ ok: true, email: 'o@x', cafes: [{ id: 'cafe-a', name: 'Bean Bar' }, { id: 'cafe-b', name: 'Leaf' }] }));
    await page.addInitScript(() => localStorage.setItem('comeagainSession', 'S'));
    await page.goto('/stamp.html');
    await expect(page.getByText('Which business are you stamping for?')).toBeVisible();
    await page.getByRole('button', { name: 'Leaf' }).click();
    await expect(page).toHaveURL(/stamp\.html\?cafe=cafe-b$/);
    await expect(page.getByPlaceholder('ABCD-EFGH')).toBeVisible();
  });

  test('typed code: confirm, stamp, next customer', async ({ page }) => {
    const requests = await mockApi(page, () => ({ ok: true, walletSynced: true, card: card(4) }));
    await openStamp(page);
    // No camera in the test browser: the page must say so and still work.
    await expect(page.getByText('Scan with your QR scanner, or type the code')).toBeVisible();
    await expect(page.locator('#video')).toBeHidden();
    await expect(page.getByRole('button', { name: 'Switch camera' })).toBeHidden();

    await page.getByPlaceholder('ABCD-EFGH').fill('7k3q-w9xb');
    await page.getByRole('button', { name: 'Use code' }).click();
    await expect(page.locator('#confirmCode')).toHaveText(SHORT);
    expect(requests).toHaveLength(0); // nothing sent before confirming

    await page.getByRole('button', { name: 'Confirm stamp' }).click();
    await expect(page.locator('#resultMsg')).toHaveText('Stamped.');
    await expect(page.locator('#resultCount')).toHaveText('4/9');
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({ action: 'stamp', cafe: 'cafe-a', session: 'S', card: '7k3q-w9xb' });
    expect(requests[0].req).toMatch(/^[0-9a-f]{32}$/);
    await expect(page.getByRole('button', { name: 'Give reward and reset card' })).toBeHidden();

    await page.getByRole('button', { name: 'Next customer' }).click();
    await expect(page.getByPlaceholder('ABCD-EFGH')).toHaveValue('');
  });

  test('no camera: a USB scanner types into the focused box; a full ID goes through without Enter, and its Enter never confirms', async ({ page }) => {
    const requests = await mockApi(page, () => ({ ok: true, walletSynced: true, card: card(4) }));
    await openStamp(page);
    await expect(page.locator('#code')).toBeFocused();
    await page.keyboard.type(CARD.toLowerCase(), { delay: 5 }); // no Enter
    await expect(page.locator('#confirmCode')).toHaveText(SHORT);
    await page.keyboard.press('Enter'); // the scanner's late Enter
    await page.waitForTimeout(300);
    expect(requests).toHaveLength(0); // staff always confirm
    await expect(page.getByRole('button', { name: 'Confirm stamp' })).toBeVisible();

    await page.getByRole('button', { name: 'Confirm stamp' }).click();
    expect(requests[0]).toMatchObject({ action: 'stamp', card: CARD.toLowerCase() });
    await page.getByRole('button', { name: 'Next customer' }).click();
    await expect(page.locator('#code')).toBeFocused(); // ready for the next scan
    await expect(page.locator('#code')).toHaveValue('');
    await page.keyboard.type(CARD + '\n', { delay: 5 }); // a scanner that sends Enter
    await expect(page.locator('#confirmCode')).toHaveText(SHORT);
    await page.waitForTimeout(300);
    expect(requests).toHaveLength(1);
  });

  test('with a camera: a USB scanner works without tapping the box, and never confirms', async ({ page }) => {
    await page.addInitScript(() => {
      // A phone with a camera that this test can't open.
      navigator.mediaDevices.enumerateDevices = async () => [{ kind: 'videoinput', deviceId: 'cam1', label: 'Back camera', groupId: 'g' }];
      navigator.mediaDevices.getUserMedia = async () => { throw new DOMException('denied', 'NotAllowedError'); };
    });
    const requests = await mockApi(page, () => ({ ok: true, walletSynced: true, card: card(4) }));
    await openStamp(page);
    await expect(page.getByText('Camera unavailable')).toBeVisible();
    await expect(page.locator('#video')).toBeVisible();
    await expect(page.locator('#code')).not.toBeFocused(); // no on-screen keyboard
    await page.keyboard.type(CARD + '\n', { delay: 5 });
    await expect(page.locator('#confirmCode')).toHaveText(SHORT);
    await page.keyboard.press('Enter');
    await page.waitForTimeout(300);
    expect(requests).toHaveLength(0);

    await page.getByRole('button', { name: 'Confirm stamp' }).click();
    await expect(page.locator('#resultMsg')).toHaveText('Stamped.');
    expect(requests[0]).toMatchObject({ action: 'stamp', card: CARD });
    await page.getByRole('button', { name: 'Next customer' }).click();
    await expect(page.locator('#code')).not.toBeFocused();
    await page.keyboard.type(CARD, { delay: 5 }); // this scanner sends no Enter
    await expect(page.locator('#confirmCode')).toHaveText(SHORT);
    expect(requests).toHaveLength(1);
  });

  test('a mistaken stamp can be undone: Undo takes back the same number', async ({ page }) => {
    const requests = await mockApi(page, (b) => (b.action === 'unstamp'
      ? { ok: true, removed: b.stamps, card: card(2) } : { ok: true, added: b.stamps || 1, card: card(5) }));
    await openStamp(page);
    await page.getByPlaceholder('ABCD-EFGH').fill(CARD);
    await page.getByRole('button', { name: 'Use code' }).click();
    for (let i = 0; i < 2; i++) await page.getByRole('button', { name: 'One stamp more' }).click();
    await page.getByRole('button', { name: 'Confirm 3 stamps' }).click();
    await page.getByRole('button', { name: 'Undo: take these 3 stamps back' }).click();
    await expect(page.locator('#resultMsg')).toHaveText('3 stamps taken back. Stamp again with the right number.');
    await expect(page.locator('#resultCount')).toHaveText('2/9');
    await expect(page.locator('#undo')).toBeHidden(); // nothing more to undo
    expect(requests.at(-1)).toMatchObject({ action: 'unstamp', card: CARD, stamps: 3 });
  });

  test('several items: + picks the number of stamps, sent in one request', async ({ page }) => {
    const requests = await mockApi(page, (b) => ({ ok: true, added: b.stamps, card: card(2 + b.stamps) }));
    await openStamp(page);
    await page.getByPlaceholder('ABCD-EFGH').fill(CARD);
    await page.getByRole('button', { name: 'Use code' }).click();
    await expect(page.getByRole('button', { name: 'One stamp less' })).toBeDisabled();
    await page.getByRole('button', { name: 'One stamp more' }).click();
    await expect(page.locator('#howMany')).toHaveText('2');
    await page.getByRole('button', { name: 'Confirm 2 stamps' }).click();
    await expect(page.locator('#resultMsg')).toHaveText('2 stamps added.');
    await expect(page.locator('#resultCount')).toHaveText('4/9');
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({ action: 'stamp', stamps: 2 });

    // The next customer starts at one stamp again.
    await page.getByRole('button', { name: 'Next customer' }).click();
    await page.getByPlaceholder('ABCD-EFGH').fill(CARD);
    await page.getByRole('button', { name: 'Use code' }).click();
    await expect(page.getByRole('button', { name: 'Confirm stamp' })).toBeVisible();
  });

  test('the signed-in owner stamps from the dashboard link, using their sign-in instead of a staff link', async ({ page }) => {
    await page.addInitScript(() => localStorage.setItem('comeagainSession', 'SESSION'));
    const requests = await mockApi(page, () => ({ ok: true, card: card(1) }));
    await page.goto('/stamp.html?cafe=cafe-a');
    await expect(page.getByRole('link', { name: 'Dashboard' })).toHaveAttribute('href', 'start.html');
    await page.getByPlaceholder('ABCD-EFGH').fill(CARD);
    await page.getByRole('button', { name: 'Use code' }).click();
    await page.getByRole('button', { name: 'Confirm stamp' }).click();
    await expect(page.locator('#resultCount')).toHaveText('1/9');
    expect(requests[0]).toMatchObject({ action: 'stamp', cafe: 'cafe-a', session: 'SESSION', card: CARD });
    expect(requests[0]).not.toHaveProperty('token');
  });

  test('one tap sends one stamp, even if tapped twice', async ({ page }) => {
    const requests = await mockApi(page, () => ({ ok: true, card: card(1) }));
    await openStamp(page);
    await page.getByPlaceholder('ABCD-EFGH').fill(CARD);
    await page.getByRole('button', { name: 'Use code' }).click();
    const btn = page.getByRole('button', { name: 'Confirm stamp' });
    await btn.dblclick();
    await expect(page.locator('#resultCount')).toHaveText('1/9');
    expect(requests).toHaveLength(1);
  });

  test('card complete: pop-up offers the reward now; giving it starts a new card', async ({ page }) => {
    const requests = await mockApi(page, (b) => (b.action === 'stamp'
      ? { ok: true, added: 1, reward: 'Free coffee', card: card(9) }
      : { ok: true, card: { shortCode: 'ZZZZ-0000', count: 0, target: 9, full: false } }));
    await openStamp(page);
    await page.getByPlaceholder('ABCD-EFGH').fill(CARD);
    await page.getByRole('button', { name: 'Use code' }).click();
    await page.getByRole('button', { name: 'Confirm stamp' }).click();
    await expect(page.locator('#resultMsg')).toHaveText('Stamped.');
    await expect(page.locator('#rewardPop')).toContainText('Card complete!');
    await expect(page.locator('#rewardPop')).toContainText('Give the reward now (Free coffee), or keep it for their next visit');

    await page.getByRole('button', { name: 'Give reward now' }).click();
    await expect(page.locator('#resultMsg')).toHaveText('Reward given. A new card has started.');
    await expect(page.locator('#resultCount')).toHaveText('0/9');
    await expect(page.locator('#rewardPop')).toBeHidden();
    await expect(page.getByRole('button', { name: 'Give reward now' })).toBeHidden();
    expect(requests.map((r) => r.action)).toEqual(['stamp', 'redeem']);
    expect(requests[1].card).toBe(CARD);
    expect(requests[1].req).not.toBe(requests[0].req);
  });

  test('more items than space: the pop-up says one item is free and how many stamps moved to the new card', async ({ page }) => {
    await mockApi(page, () => ({ ok: true, added: 1, rewardGiven: true, reward: 'Free coffee', carried: 2,
      card: { shortCode: 'NEWC-0001', count: 2, target: 9, full: false } }));
    await openStamp(page);
    await page.getByPlaceholder('ABCD-EFGH').fill(CARD);
    await page.getByRole('button', { name: 'Use code' }).click();
    for (let i = 0; i < 3; i++) await page.getByRole('button', { name: 'One stamp more' }).click();
    await page.getByRole('button', { name: 'Confirm 4 stamps' }).click();
    await expect(page.locator('#resultMsg')).toHaveText('1 stamp added. Card complete.');
    await expect(page.locator('#rewardPop .pop-title')).toHaveText('Give the reward now (Free coffee)');
    await expect(page.locator('#rewardPop .pop-body')).toHaveText('One item in this order is free. 2 stamps moved to the new card.');
    await expect(page.locator('#resultCount')).toHaveText('2/9');
    await expect(page.locator('#countNote')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Give reward now' })).toBeHidden(); // already given
  });

  const scan = async (page) => {
    await page.getByPlaceholder('ABCD-EFGH').fill(CARD);
    await page.getByRole('button', { name: 'Use code' }).click();
  };
  const info = (count, saved = [], canSave = true) => () => ({ ok: true, card: card(count), reward: 'Free coffee', saved, canSave, saveDays: 30 });

  test('after a scan: shows the count and a saved reward, which staff can give', async ({ page }) => {
    const expires = Date.UTC(2027, 0, 10, 12);
    const requests = await mockApi(page, () => ({ ok: true, rewardUsed: true, reward: 'Free coffee', saved: [], canSave: true, card: card(4) }),
      info(4, [expires]));
    await openStamp(page);
    await scan(page);
    await expect(page.locator('#cardState')).toHaveText('Now 4/9');
    await expect(page.locator('#savedBox')).toContainText('1 saved reward (Free coffee). Runs out');
    await page.getByRole('button', { name: 'Use a saved reward' }).click();
    await expect(page.locator('#rewardPop .pop-title')).toHaveText('Give the saved reward now (Free coffee)');
    await expect(page.locator('#rewardPop .pop-body')).toHaveText('No saved rewards left.');
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({ action: 'usereward', card: CARD, session: 'S' });
    expect(requests.lookups[0]).toMatchObject({ action: 'cardinfo', card: CARD });
  });

  test('order bigger than the space left: staff choose free item now or save the reward', async ({ page }) => {
    const requests = await mockApi(page, (b) => ({ ok: true, added: 1, carried: 3, rewardSaved: true, savedUntil: Date.UTC(2027, 0, 10),
      reward: 'Free coffee', saved: [Date.UTC(2027, 0, 10)], canSave: true, card: card(3) }), info(8));
    await openStamp(page);
    await scan(page);
    await expect(page.locator('#cardState')).toHaveText('Now 8/9');
    for (let i = 0; i < 3; i++) await page.getByRole('button', { name: 'One stamp more' }).click();
    await page.getByRole('button', { name: 'Confirm 4 stamps' }).click();
    await expect(page.locator('#choice')).toContainText('1 stamp completes the card.');
    await expect(page.getByRole('button', { name: 'Free item now (2 stamps on the new card)' })).toBeVisible();
    expect(requests).toHaveLength(0); // nothing sent until staff choose
    await page.getByRole('button', { name: 'Save it for 30 days (3 stamps on the new card)' }).click();
    await expect(page.locator('#rewardPop .pop-title')).toHaveText('Reward saved');
    await expect(page.locator('#rewardPop .pop-body')).toContainText('3 stamps moved to the new card.');
    expect(requests[0]).toMatchObject({ action: 'stamp', stamps: 4, reward: 'save' });
  });

  test('saving not allowed (off or full): no choice, the order just includes the free item', async ({ page }) => {
    const requests = await mockApi(page, () => ({ ok: true, added: 1, carried: 0, rewardGiven: true, reward: 'Free coffee', saved: [], canSave: false, card: card(0) }),
      info(8, [], false));
    await openStamp(page);
    await scan(page);
    await expect(page.locator('#cardState')).toHaveText('Now 8/9');
    await page.getByRole('button', { name: 'One stamp more' }).click();
    await page.getByRole('button', { name: 'Confirm 2 stamps' }).click();
    await expect(page.locator('#rewardPop .pop-title')).toHaveText('Give the reward now (Free coffee)');
    expect(requests[0]).not.toHaveProperty('reward');
  });

  test('card filled exactly: Save for later keeps the reward and starts a new card', async ({ page }) => {
    const requests = await mockApi(page, (b) => (b.action === 'stamp'
      ? { ok: true, added: 1, reward: 'Free coffee', saved: [], canSave: true, saveDays: 30, card: card(9) }
      : { ok: true, rewardSaved: true, savedUntil: Date.UTC(2027, 0, 10), reward: 'Free coffee', saved: [1], canSave: true, card: card(0) }));
    await openStamp(page);
    await scan(page);
    await page.getByRole('button', { name: 'Confirm stamp' }).click();
    await expect(page.locator('#rewardPop')).toContainText('or save it for later (valid 30 days)');
    await page.getByRole('button', { name: 'Save for later' }).click();
    await expect(page.locator('#resultMsg')).toHaveText('Reward saved. A new card has started.');
    expect(requests.map((x) => x.action)).toEqual(['stamp', 'savereward']);
  });

  for (const [error, text] of [
    ['wrong_cafe', 'This card belongs to a different business.'],
    ['redeemed', 'This card was already redeemed.'],
    ['too_soon', 'stamped less than a minute ago, so no stamp was added'],
    ['unauthorised', 'Your sign-in has ended'],
  ]) {
    test(`shows a clear message for ${error}`, async ({ page }) => {
      await mockApi(page, () => ({ ok: false, error }));
      await openStamp(page);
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
      const body = JSON.parse(route.request().postData());
      if (body.action === 'cardinfo' || body.action === 'taprequests') return route.abort(); // optional lookups
      sent.push(body);
      if (!online) return route.abort();
      await route.fulfill({ status: 200, contentType: 'application/json', headers: { 'Access-Control-Allow-Origin': '*' },
        body: JSON.stringify({ ok: true, card: card(5) }) });
    });
    await openStamp(page);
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
    await openStamp(page);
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
    const requests = await mockApi(page, (b) => (b.action === 'cafeinfo' ? INFO : { ok: true, link: 'http://localhost:4173/style.css?saved' }));
    await page.goto('/join.html?c=cafe-a');
    await expect(page.getByRole('heading', { name: 'Bean Bar stamp card' })).toBeVisible();
    expect(requests.filter((r) => r.action === 'join')).toHaveLength(0); // no card is created just by opening the page
    await page.getByRole('button', { name: 'Add to Google Wallet' }).click();
    await expect(page).toHaveURL(/saved$/);
    expect(requests.filter((r) => r.action === 'join')).toEqual([{ action: 'join', cafe: 'cafe-a' }]);
  });

  test("shows the business's name, reward and colour", async ({ page }) => {
    await mockApi(page, () => INFO);
    await page.goto('/join.html?c=cafe-a');
    await expect(page.locator('#offer')).toHaveText('Collect 8 stamps, get Free coffee.');
    await expect(page.getByRole('button', { name: 'Add to Google Wallet' })).toHaveCSS('background-color', 'rgb(30, 107, 82)');
  });

  test('a Premium business: a second scan explains how to share details without a second card', async ({ page }) => {
    await page.addInitScript(() => localStorage.setItem('card:cafe-a', '1'));
    await mockApi(page, () => ({ ...INFO, cafe: { ...INFO.cafe, premium: true } }));
    await page.goto('/join.html?c=cafe-a');
    await expect(page.getByText("Don't get a second card")).toBeVisible();
    await expect(page.locator('#share')).toBeHidden();
  });

  test('a second scan on the same phone points to the existing card instead of making another', async ({ page }) => {
    const all = await mockApi(page, (b) => (b.action === 'cafeinfo' ? INFO : { ok: true, link: 'http://localhost:4173/style.css?saved' }));
    const requests = { get length() { return all.filter((r) => r.action === 'join').length; } };
    await page.goto('/join.html?c=cafe-a');
    await page.getByRole('button', { name: 'Add to Google Wallet' }).click();
    await expect(page).toHaveURL(/saved$/);

    await page.goto('/join.html?c=cafe-a');
    await expect(page.getByText('You already have a stamp card for this business')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Add to Google Wallet' })).toBeHidden();
    await page.goto('/join.html?c=cafe-b'); // another business is fine
    await expect(page.getByRole('button', { name: 'Add to Google Wallet' })).toBeVisible();

    await page.goto('/join.html?c=cafe-a');
    await page.getByRole('button', { name: 'I deleted or lost it' }).click();
    await page.getByRole('button', { name: 'Add to Google Wallet' }).click();
    await expect(page).toHaveURL(/saved$/);
    expect(requests.length).toBe(2);
  });

  test('explains an unknown business', async ({ page }) => {
    await mockApi(page, () => ({ ok: false, error: 'unknown_cafe' }));
    await page.goto('/join.html?c=nope');
    // Said straight away, before anyone taps.
    await expect(page.getByText('This QR code is not set up')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Add to Google Wallet' })).toBeDisabled();
  });

  test('links to the privacy page, which promises no tracking', async ({ page }) => {
    await page.goto('/join.html?c=cafe-a');
    await page.getByRole('link', { name: 'Privacy' }).click();
    await expect(page).toHaveURL(/privacy\.html$/);
    await expect(page.getByText('No device ID, IP address or location (except the Apple Wallet values above, for iPhone cards).')).toBeVisible();
  });

  const IPHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1';

  test('iPhone: Add to Apple Wallet when the service has it, and the join asks for an Apple pass', async ({ browser }) => {
    const page = await (await browser.newContext({ userAgent: IPHONE })).newPage();
    const requests = await mockApi(page, (b) => (b.action === 'cafeinfo' ? { ...INFO, apple: true } : { ok: true, link: 'http://localhost:4173/style.css?pkpass' }));
    await page.goto('/join.html?c=cafe-a');
    await page.getByRole('button', { name: 'Add to Apple Wallet' }).click();
    await expect(page).toHaveURL(/pkpass$/);
    expect(requests.filter((r) => r.action === 'join')).toEqual([{ action: 'join', cafe: 'cafe-a', wallet: 'apple' }]);
  });

  test('iPhone without Apple Wallet switched on: says it is coming, Android unchanged', async ({ browser, page }) => {
    const iphone = await (await browser.newContext({ userAgent: IPHONE })).newPage();
    await mockApi(iphone, () => ({ ...INFO, apple: false }));
    await iphone.goto('/join.html?c=cafe-a');
    await expect(iphone.getByText('Apple Wallet cards are coming soon')).toBeVisible();
    await mockApi(page, () => ({ ...INFO, apple: true }));
    await page.goto('/join.html?c=cafe-a');
    await expect(page.getByRole('button', { name: 'Add to Google Wallet' })).toBeVisible();
    await expect(page.getByText('Apple Wallet cards are coming soon')).toBeHidden();
  });

  test('asks for nothing personal at a Basic business', async ({ page }) => {
    await mockApi(page, () => INFO);
    await page.goto('/join.html?c=cafe-a');
    await expect(page.locator('#offer')).toHaveText('Collect 8 stamps, get Free coffee.');
    await expect(page.locator('input:visible, textarea:visible, select:visible')).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Just the card, no details' })).toBeHidden();
    await expect(page.locator('.powered')).toHaveText('Powered by Comeagain');
  });

  test('a business whose trial has ended takes no new cards', async ({ page }) => {
    await mockApi(page, () => ({ ...INFO, cafe: { ...INFO.cafe, open: false } }));
    await page.goto('/join.html?c=cafe-a');
    await expect(page.locator('#msg')).toHaveText("This business isn't taking new cards right now. Please ask staff.");
    await expect(page.getByRole('button', { name: 'Add to Google Wallet' })).toBeDisabled();
  });

  test('Premium business: sharing is optional; "Just the card" sends nothing, filled-in details are sent', async ({ page }) => {
    const PREMIUM = { ...INFO, cafe: { ...INFO.cafe, premium: true, open: true } };
    const requests = await mockApi(page, (b) => (b.action === 'cafeinfo' ? PREMIUM : { ok: true, link: 'http://localhost:4173/style.css?saved' }));
    await page.goto('/join.html?c=cafe-a');
    await expect(page.getByRole('heading', { name: 'Help Bean Bar get to know you (optional)' })).toBeVisible();
    await expect(page.getByLabel('Email', { exact: true })).toBeHidden(); // only after ticking offers
    await expect(page.getByText('Bean Bar and Comeagain (who run this card) will see what you share')).toBeVisible();
    await page.getByRole('button', { name: 'Just the card, no details' }).click();
    await expect(page).toHaveURL(/saved$/);
    expect(requests.filter((r) => r.action === 'join')).toEqual([{ action: 'join', cafe: 'cafe-a' }]);

    await page.goto('/join.html?c=cafe-a');
    await page.getByRole('button', { name: 'I deleted or lost it: get a new card' }).click();
    await page.getByLabel('Let Bean Bar see when I visit').check();
    await page.getByLabel('First name').fill('Sam');
    await page.getByLabel('Day').selectOption('7');
    await page.getByLabel('Month').selectOption('Mar');
    await page.getByLabel('Send me offers on my card and by email').check();
    await page.getByLabel('Email', { exact: true }).fill('sam@example.com');
    await page.getByRole('button', { name: 'Add to Google Wallet' }).click();
    await expect(page).toHaveURL(/saved$/);
    expect(requests.filter((r) => r.action === 'join').at(-1)).toEqual({ action: 'join', cafe: 'cafe-a',
      consent: { visits: true, marketing: true, name: 'Sam', email: 'sam@example.com', birthday: '03-07' } });
  });
});

test('counter poster: QR code for the join link, with the business branding', async ({ page }) => {
  await mockApi(page, () => INFO);
  await page.goto('/counter.html?c=cafe-a');
  await expect(page.locator('.poster .name')).toHaveText('Bean Bar');
  await expect(page.locator('.poster .offer')).toHaveText('Collect 8 stamps, get Free coffee.');
  await expect(page.locator('.poster .qr svg')).toBeVisible();
  await expect(page.locator('.poster')).toHaveCount(1);
  await expect(page.locator('#url')).toHaveText('http://localhost:4173/join.html?c=cafe-a');
});

for (const [layout, file] of [['', 'cafe-a-poster.pdf'], ['&layout=cards', 'cafe-a-table-cards.pdf']]) {
  test(`poster: Download PDF gives a valid A4 PDF (${file})`, async ({ page }) => {
    await mockApi(page, () => INFO);
    await page.goto(`/counter.html?c=cafe-a${layout}`);
    await expect(page.locator('.poster .name').first()).toHaveText('Bean Bar');
    const [download] = await Promise.all([page.waitForEvent('download'), page.getByRole('button', { name: 'Download PDF' }).click()]);
    expect(download.suggestedFilename()).toBe(file);
    const pdf = await (await import('node:fs/promises')).readFile(await download.path());
    const text = pdf.toString('latin1');
    expect(text.startsWith('%PDF-1.4')).toBe(true);
    expect(text.trimEnd().endsWith('%%EOF')).toBe(true);
    expect(text).toContain('/MediaBox [0 0 595.28 841.89]');
    expect(text).toContain('/Subtype /Image /Width 1654 /Height 2339');
    expect(text).toContain('(Bean Bar ');
    // The cross-reference table points at the right bytes.
    const xref = Number(text.match(/startxref\n(\d+)/)[1]);
    expect(text.slice(xref, xref + 4)).toBe('xref');
    const first = Number(text.slice(xref).split('\n')[3].slice(0, 10));
    expect(text.slice(first, first + 7)).toBe('1 0 obj');
    await expect(page.getByRole('button', { name: 'Downloaded ✓' })).toBeVisible();
  });
}

test.describe('business owner page', () => {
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

  test('sign-in page shows the three set-up steps and a sample card', async ({ page }) => {
    await page.goto('/start.html');
    await expect(page.locator('.howto li')).toHaveCount(3);
    await expect(page.locator('#sampleCard .ipass')).toContainText('Rise Bakery');
    await expect(page.locator('#sampleCard .ipass')).toContainText('3 more stamps for');
  });

  test('ignores a token that did not come from our own sign-in request', async ({ page }) => {
    const requests = await mockApi(page, () => ({ ok: true, email: 'x@y', cafes: [] }));
    await page.goto('/start.html#id_token=FORGED&state=guess');
    await expect(page.getByRole('button', { name: 'Sign in with Google' })).toBeVisible();
    expect(requests).toHaveLength(0);
  });

  test('set-up wizard: business, card design with preview, try it, poster, then the dashboard', async ({ page }) => {
    await signedIn(page);
    let cafes = [];
    const requests = await mockApi(page, (b) => {
      if (b.action === 'login') return { ok: true, session: 'SESSION', email: 'owner@example.com' };
      if (b.action === 'mycafes') return { ok: true, email: 'owner@example.com', cafes };
      if (b.action === 'signup') {
        cafes = [{ id: 'corner-cafe-ab12c', name: b.name, target: b.target, reward: b.reward, color: b.color, logoUrl: null }];
        return { ok: true, cafe: cafes[0], staffToken: 'TOKEN123' };
      }
      if (b.action === 'cafecards') return { ok: true, summary: { customers: 0, collecting: 0, stamps: 0, rewards: 0 }, cards: [] };
      return { ok: false, error: 'unknown_action' };
    });
    await page.goto('/start.html#id_token=IDTOKEN&state=st');
    await expect(page).toHaveURL(/\/start\.html$/);
    await expect(page.getByText('owner@example.com')).toBeVisible();
    expect(requests[0]).toEqual({ action: 'login', idToken: 'IDTOKEN', nonce: 'nn' });
    expect(requests[1]).toEqual({ action: 'mycafes', session: 'SESSION' });

    // Step 1: no business yet, so the wizard opens. Missing reward is caught before sending anything.
    await expect(page.getByText('Step 1 of 4')).toBeVisible();
    await page.getByRole('textbox', { name: /^Business name/ }).fill('Corner Café');
    await page.getByRole('button', { name: 'Next: your card' }).click();
    await expect(page.locator('#msg')).toContainText('describe the reward');
    await page.getByLabel('The reward').fill('Free coffee');
    await page.getByRole('button', { name: '8', exact: true }).click();
    // The iPhone card preview beside the form follows the typing.
    const ipass = page.locator('#setupPreview .ipass');
    await expect(ipass).toContainText('Corner Café');
    await expect(ipass).toContainText('5 more stamps for');
    await expect(ipass).toContainText('Free coffee');
    await page.getByRole('button', { name: 'Next: your card' }).click();

    // Step 2: colour changes the live preview, on iPhone and on Android.
    await expect(page.getByText('Step 2 of 4')).toBeVisible();
    await page.getByRole('button', { name: 'Colour #1d4e89' }).click();
    await expect(ipass).toHaveCSS('background-color', 'rgb(29, 78, 137)');
    await page.locator('#setupPreview').getByRole('button', { name: 'Android' }).click();
    const preview = page.locator('#setupPreview .pass');
    await expect(preview).toHaveCSS('background-color', 'rgb(29, 78, 137)');
    await expect(preview.locator('.pass-title')).toHaveText('Corner Café stamp card');
    await expect(preview).toContainText('Free coffee');
    await expect(preview).toContainText('3 / 8');
    await page.getByRole('button', { name: 'Create my stamp card' }).click();
    expect(requests.find((r) => r.action === 'signup')).toMatchObject({ name: 'Corner Café', reward: 'Free coffee', target: 8, color: '#1d4e89', session: 'SESSION' });

    // Step 3: the owner tries their own card, and can stamp it from here.
    await expect(page.getByText('Step 3 of 4')).toBeVisible();
    await expect(page.locator('#setupPreview')).toBeHidden();
    await expect(page.locator('#tryStamp')).toHaveAttribute('href', 'http://localhost:4173/stamp.html?cafe=corner-cafe-ab12c');
    await expect(page.locator('#tryQr svg')).toBeVisible();
    await expect(page.locator('#tryLink')).toHaveAttribute('href', 'http://localhost:4173/join.html?c=corner-cafe-ab12c');
    await page.getByText('Only one phone?').click();
    await expect(page.locator('.onephone')).toContainText('Or type the code under the QR');
    await expect(page.locator('.onephone ol')).toBeVisible();
    await page.getByRole('button', { name: 'Next: counter poster' }).click();

    // Step 5: poster or table cards, then the dashboard.
    await expect(page.getByText('Step 4 of 4')).toBeVisible();
    await expect(page.locator('#posterLink')).toHaveAttribute('href', 'http://localhost:4173/counter.html?c=corner-cafe-ab12c');
    await expect(page.locator('#cardsLink')).toHaveAttribute('href', 'http://localhost:4173/counter.html?c=corner-cafe-ab12c&layout=cards');
    await page.getByRole('button', { name: 'Go to my dashboard' }).click();
    await expect(page.locator('#dashName')).toHaveText('Corner Café');
    await expect(page.getByRole('tab', { name: 'Overview' })).toHaveAttribute('aria-selected', 'true');

    // Getting started: card done, the rest still to do.
    const list = page.locator('#checklist');
    await expect(list).toBeVisible();
    await expect(list.locator('li.done')).toHaveText(['Card created']);
    await expect(list).toContainText('First stamp given');
    await list.getByRole('button', { name: 'Print' }).click();
    await expect(page.getByRole('tab', { name: 'Poster' })).toHaveAttribute('aria-selected', 'true');
    const [poster] = await Promise.all([page.waitForEvent('popup'), page.locator('#dashPoster').click()]);
    await poster.close();
    await page.getByRole('tab', { name: 'Overview' }).click();
    await expect(list.locator('li.done')).toHaveText(['Card created', 'Poster printed']);
  });

  test('dashboard: totals, card design save, download, remove a card', async ({ page }) => {
    await signedIn(page);
    const cafe = { id: 'corner-cafe-ab12c', name: 'Corner Café', target: 9, reward: 'Free coffee', color: '#5b3a29', logoUrl: null, saveMax: 3, saveDays: 30 };
    const cards = [
      { code: 'ABCD-EFGH', customer: 'P1P1P1', count: 9, redeemed: true, lastStampAt: Date.parse('2026-11-30T10:05:00') },
      { code: 'JKMN-PQRS', customer: 'P1P1P1', count: 2, redeemed: false, lastStampAt: Date.parse('2026-12-01T08:00:00') },
    ];
    const requests = await mockApi(page, (b) => ({
      login: { ok: true, session: 'SESSION', email: 'owner@example.com' },
      mycafes: { ok: true, email: 'owner@example.com', cafes: [cafe] },
      cafecards: { ok: true, summary: { customers: 1, collecting: 1, stamps: 11, rewards: 1 }, cards },
      removecard: { ok: true, removed: 2 },
      updatecafe: { ok: true, walletSynced: true, cafe: { ...cafe, name: b.name, reward: b.reward, target: b.target, color: b.color } },
    })[b.action]);
    await page.goto('/start.html#id_token=IDTOKEN&state=st');
    await expect(page.locator('#tStamps')).toHaveText('11');
    await expect(page.locator('#tRewards')).toHaveText('1');
    await expect(page.locator('#checklist')).toBeHidden(); // customers and stamps: nothing left to set up
    await expect(page.locator('.dashPreview .ipass')).toContainText('Corner Café');
    await page.locator('.dashPreview').getByRole('button', { name: 'Android' }).click();
    await expect(page.locator('.dashPreview .pass')).toContainText('Free coffee');
    await page.locator('.dashPreview').getByRole('button', { name: 'iPhone' }).click();

    await expect(page.locator('#stampLink')).toHaveAttribute('href', 'http://localhost:4173/stamp.html?cafe=corner-cafe-ab12c');
    await page.getByRole('tab', { name: 'Design' }).click();
    await page.getByLabel('The reward').fill('Free cake');
    await expect(page.locator('[data-panel=design] .ipass')).toContainText('Free cake');
    await page.getByRole('button', { name: 'Save changes' }).click();
    await expect(page.locator('#msg')).toContainText('Saved');
    expect(requests.find((r) => r.action === 'updatecafe')).toMatchObject({ cafe: 'corner-cafe-ab12c', reward: 'Free cake', target: 9 });
    // Saved rewards: Off hides the days; 2 for 60 days is sent.
    await page.getByRole('button', { name: 'Off', exact: true }).click();
    await expect(page.getByText('Each saved reward lasts')).toBeHidden();
    await page.getByRole('button', { name: '2', exact: true }).last().click();
    await page.getByRole('button', { name: '60 days' }).click();
    await page.getByRole('button', { name: 'Save changes' }).click();
    expect(requests.filter((r) => r.action === 'updatecafe').at(-1)).toMatchObject({ saveMax: 2, saveDays: 60 });
    expect(requests.find((r) => r.action === 'updatecafe')).not.toHaveProperty('logo'); // logo only sent when changed

    await page.getByRole('tab', { name: 'Customers' }).click();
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
    await page.getByPlaceholder('ABCD-EFGH').fill('jkmn-pqrs');
    await page.getByRole('button', { name: 'Remove card' }).click();
    await expect(page.locator('#msg')).toHaveText('Card removed.');
    expect(requests.find((r) => r.action === 'removecard')).toMatchObject({ cafe: 'corner-cafe-ab12c', code: 'jkmn-pqrs', session: 'SESSION' });

    await expect(page.getByRole('tab', { name: 'Staff' })).toHaveCount(0); // no staff links any more
    await expect(page.locator('#stampLink')).toHaveAttribute('href', /stamp\.html\?cafe=corner-cafe-ab12c$/);

    await page.getByRole('tab', { name: 'Poster' }).click();
    await expect(page.locator('#dashCards')).toHaveAttribute('href', /counter\.html\?c=corner-cafe-ab12c&layout=cards$/);
  });

  test('close business: needs the exact name, then deletes and returns to set-up', async ({ page }) => {
    await signedIn(page);
    let cafes = [{ id: 'corner-cafe-ab12c', name: 'Corner Café', target: 9, reward: 'Free coffee', color: '#5b3a29', logoUrl: null }];
    const requests = await mockApi(page, (b) => {
      if (b.action === 'login') return { ok: true, session: 'SESSION', email: 'owner@example.com' };
      if (b.action === 'mycafes') return { ok: true, email: 'owner@example.com', cafes };
      if (b.action === 'cafecards') return { ok: true, summary: { customers: 0, collecting: 0, stamps: 0, rewards: 0 }, cards: [] };
      if (b.action === 'closecafe') { cafes = []; return { ok: true, removed: 0 }; }
      return { ok: false, error: 'unknown_action' };
    });
    await page.goto('/start.html#id_token=IDTOKEN&state=st');
    await page.getByRole('tab', { name: 'Design' }).click();
    await page.getByLabel('Type the business name to confirm').fill('Corner');
    await page.getByRole('button', { name: 'Close business and delete its data' }).click();
    await expect(page.locator('#msg')).toContainText('Type the business name exactly');
    expect(requests.filter((r) => r.action === 'closecafe')).toHaveLength(0);

    page.once('dialog', (d) => d.accept());
    await page.getByLabel('Type the business name to confirm').fill('corner café');
    await page.getByRole('button', { name: 'Close business and delete its data' }).click();
    await expect(page.locator('#msg')).toContainText('closed');
    await expect(page.getByText('Step 1 of 4')).toBeVisible();
    expect(requests.find((r) => r.action === 'closecafe')).toMatchObject({ cafe: 'corner-cafe-ab12c', confirmName: 'corner café', session: 'SESSION' });
  });

  test('the business dashboard never shows admin things, even for an admin account', async ({ page }) => {
    await signedIn(page);
    const requests = await mockApi(page, () => ({ ok: true, session: 'SESSION', email: 'admin@example.com', cafes: [] }));
    await page.goto('/start.html#id_token=IDTOKEN&state=st');
    await expect(page.getByText('Step 1 of 4')).toBeVisible();
    await expect(page.getByText(/Service alerts|All businesses/)).toHaveCount(0);
    expect(requests.map((r) => r.action)).not.toContain('admincafes');
  });

  test('admin sign-in goes through start.html and lands on admin.html with its own session', async ({ page }) => {
    await page.addInitScript(() => {
      if (!sessionStorage.getItem('oauthState')) {
        sessionStorage.setItem('oauthState', 'st'); sessionStorage.setItem('oauthNonce', 'nn'); sessionStorage.setItem('oauthFor', 'admin');
      }
    });
    const requests = await mockApi(page, (b) => ({
      login: { ok: true, session: 'ADMINSESSION', email: 'admin@example.com' },
      admincafes: { ok: true, email: 'admin@example.com', premium: { optedIn: 0, offers: 0, visits30: 0, messagesSent30: 0 }, cafes: [],
        alerts: [{ kind: 'wallet', subject: 'Google Wallet calls are failing', body: 'updateCount 429', createdAt: Date.now() }] },
    })[b.action]);
    await page.goto('/start.html#id_token=IDTOKEN&state=st');
    await expect(page).toHaveURL(/\/admin\.html$/);
    await expect(page.getByText('Service alerts (last 7 days): 1')).toBeVisible();
    expect(await page.evaluate(() => [localStorage.getItem('comeagainAdminSession'), localStorage.getItem('comeagainSession')])).toEqual(['ADMINSESSION', null]);
    expect(requests.map((r) => r.action)).toEqual(['login', 'admincafes']);
  });

  test('admin page: sign-in returns to start.html; a non-admin account is signed out there', async ({ page }) => {
    await page.goto('/admin.html');
    const href = await page.locator('#signinLink').getAttribute('href');
    expect(new URL(href).searchParams.get('redirect_uri')).toBe('http://localhost:4173/start.html');
    expect(await page.evaluate(() => sessionStorage.getItem('oauthFor'))).toBe('admin');
    await expect(page.getByRole('link', { name: "Sign in to your business's dashboard" })).toBeVisible();

    await page.evaluate(() => localStorage.setItem('comeagainAdminSession', 'S'));
    const requests = await mockApi(page, (b) => ({
      admincafes: { ok: false, error: 'not_admin' },
      mycafes: { ok: true, email: 'owner@example.com', cafes: [] },
      logout: { ok: true },
    })[b.action]);
    await page.reload();
    await expect(page.getByText('owner@example.com can\'t open the admin page')).toBeVisible();
    expect(requests.map((r) => r.action)).toEqual(['admincafes', 'mycafes', 'logout']);
    expect(await page.evaluate(() => localStorage.getItem('comeagainAdminSession'))).toBeNull();
  });

  test('stays signed in after closing the page; Sign out ends it', async ({ page }) => {
    await signedIn(page);
    const requests = await mockApi(page, (b) => ({
      login: { ok: true, session: 'SESSION', email: 'owner@example.com' },
      mycafes: { ok: true, email: 'owner@example.com', cafes: [] },
      logout: { ok: true },
    })[b.action]);
    await page.goto('/start.html#id_token=IDTOKEN&state=st');
    await expect(page.getByText('owner@example.com')).toBeVisible();
    expect(await page.evaluate(() => localStorage.getItem('comeagainSession'))).toBe('SESSION');
    expect(await page.evaluate(() => JSON.stringify({ ...sessionStorage }))).not.toContain('IDTOKEN'); // Google token not kept

    await page.goto('/start.html'); // a later visit: no Google round trip
    await expect(page.getByText('owner@example.com')).toBeVisible();
    expect(requests.filter((r) => r.action === 'login')).toHaveLength(1);

    await page.getByRole('link', { name: 'Sign out' }).click();
    await expect(page.getByRole('button', { name: 'Sign in with Google' })).toBeVisible();
    expect(requests.at(-1)).toEqual({ action: 'logout', session: 'SESSION' });
    expect(await page.evaluate(() => localStorage.getItem('comeagainSession'))).toBeNull();
  });

  test('Sign out everywhere: asks first, then ends every session and shows sign-in', async ({ page }) => {
    await signedIn(page);
    const cafe = { id: 'c1', name: 'Corner Café', target: 9, reward: 'Free coffee', color: '#5b3a29', logoUrl: null, saveMax: 3, saveDays: 30 };
    const requests = await mockApi(page, (b) => ({
      login: { ok: true, session: 'SESSION', email: 'owner@example.com' },
      mycafes: { ok: true, email: 'owner@example.com', cafes: [cafe] },
      cafecards: { ok: true, summary: { customers: 0, collecting: 0, stamps: 0, rewards: 0, saved: 0 }, cards: [] },
      logoutall: { ok: true, ended: 3 },
    })[b.action]);
    await page.goto('/start.html#id_token=IDTOKEN&state=st');
    page.once('dialog', (d) => d.accept());
    await page.getByRole('button', { name: 'Sign out everywhere' }).click();
    await expect(page.getByRole('button', { name: 'Sign in with Google' })).toBeVisible();
    await expect(page.locator('#msg')).toContainText('Signed out everywhere');
    expect(requests.find((r) => r.action === 'logoutall')).toMatchObject({ session: 'SESSION' });
    expect(await page.evaluate(() => localStorage.getItem('comeagainSession'))).toBeNull();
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
  await openStamp(page);
  await page.getByPlaceholder('ABCD-EFGH').fill(CARD);
  await page.getByRole('button', { name: 'Use code' }).click();
  await page.getByRole('button', { name: 'Confirm stamp' }).click();
  await expect(page.locator('#resultMsg')).toHaveText('Stamped.', { timeout: 10_000 });
  expect(new Set(requests.map((r) => r.req)).size).toBe(1);
});

test('landing page: pitch, demo card and the free month', async ({ page }) => {
  await page.goto('/index.html');
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Turn first visits into regulars.');
  await expect(page.locator('.wordmark img')).toHaveAttribute('src', 'assets/mark.svg');
  const demo = page.locator('#demo .ipass'); // iPhone-style card, laid out like the real Apple pass
  await expect(demo).toContainText('Corner Café');
  await expect(demo).toContainText('3 more stamps for');
  await expect(demo.locator('.ipass-strip')).toHaveAttribute('src', 'assets/apple-grid/light/9-6.png');
  await expect(page.locator('.chips')).toContainText('Works with any till');
  await expect(page.locator('.hero')).toContainText('30 days free, then from £20 a month');
  await page.getByRole('button', { name: 'Start your free month' }).first().click();
  await expect(page).toHaveURL(/start\.html$/);
});

test('landing page: pricing section, and terms linked from the footer', async ({ page }) => {
  await page.goto('/index.html');
  const pricing = page.locator('#pricing');
  await expect(pricing.locator('.price').nth(0)).toContainText(/Basic\s*£20\s*\/ month/);
  await expect(pricing.locator('.price').nth(1)).toContainText(/Premium\s*£30\s*\/ month/);
  await expect(pricing).toContainText('30 days free');
  await expect(pricing).toContainText('No contract');
  await expect(pricing).toContainText('Leave any time');
  await expect(pricing.getByRole('button', { name: 'Start your free month' })).toHaveCount(2);
  for (const path of ['/index.html', '/terms.html', '/help.html', '/privacy.html']) {
    await page.goto(path);
    await expect(page.locator('body')).not.toContainText('pilot');
  }
  await page.goto('/index.html');
  await page.locator('footer').getByRole('link', { name: 'Terms' }).click();
  await expect(page).toHaveURL(/terms\.html$/);
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Terms for businesses');
  await expect(page.getByRole('link', { name: 'privacy page' }).first()).toHaveAttribute('href', 'privacy.html');
  await expect(page.locator('body')).toContainText('joint controllers');
});

test('sign-in screen links to the terms', async ({ page }) => {
  await page.goto('/start.html');
  await expect(page.getByRole('link', { name: 'terms for businesses' })).toHaveAttribute('href', 'terms.html');
});

test('table cards: four copies on one page, each with the QR code and branding', async ({ page }) => {
  await mockApi(page, () => INFO);
  await page.goto('/counter.html?c=cafe-a&layout=cards');
  await expect(page.locator('.poster')).toHaveCount(4);
  await expect(page.locator('.poster .qr svg')).toHaveCount(4);
  await expect(page.locator('.poster .name').first()).toHaveText('Bean Bar');
  await expect(page.locator('.poster .offer').last()).toHaveText('Collect 8 stamps, get Free coffee.');
});

test('help page answers the common questions', async ({ page }) => {
  await page.goto('/help.html');
  await page.getByText('A phone was lost, or someone left').click();
  await expect(page.getByText('Every phone and computer is signed out straight away')).toBeVisible();
  await expect(page.getByRole('link', { name: 'Business sign in' })).toHaveAttribute('href', 'start.html');
});

test('logos are always saved as PNG (Apple Wallet takes PNG only), even from a large noisy photo', async ({ page }) => {
  await page.goto('/privacy.html');
  const out = await page.evaluate(async () => {
    const { logoFromFile } = await import('./brand.js');
    // A photo-like JPEG: random noise does not compress, so PNG at 660 px would be far over the limit.
    const c = document.createElement('canvas');
    c.width = 1200; c.height = 900;
    const ctx = c.getContext('2d');
    const img = ctx.createImageData(1200, 900);
    for (let i = 0; i < img.data.length; i++) img.data[i] = (i % 4 === 3) ? 255 : Math.random() * 255;
    ctx.putImageData(img, 0, 0);
    const blob = await new Promise((r) => c.toBlob(r, 'image/jpeg', 0.95));
    const { base64, dataUrl } = await logoFromFile(new File([blob], 'photo.jpg', { type: 'image/jpeg' }));
    const im = new Image();
    await new Promise((r) => { im.onload = r; im.src = dataUrl; });
    return { head: base64.slice(0, 11), bytes: base64.length * 0.75, w: im.naturalWidth, h: im.naturalHeight };
  });
  expect(out.head).toBe('iVBORw0KGgo'); // PNG signature
  expect(out.bytes).toBeLessThan(190 * 1024);
  expect(out.w).toBe(out.h);
  expect(out.w).toBeGreaterThanOrEqual(200);
});

// ---------- plans and Premium ----------
test.describe('plans and Premium (dashboard)', () => {
  const DAY = 24 * 3600 * 1000;
  const base = { id: 'corner-cafe-ab12c', name: 'Corner Café', target: 9, reward: 'Free coffee', color: '#5b3a29', logoUrl: null, saveMax: 3, saveDays: 30 };
  const signedIn = (page) => page.addInitScript(() => localStorage.setItem('comeagainSession', 'SESSION'));
  const summary = { ok: true, summary: { customers: 1, collecting: 1, stamps: 3, rewards: 0 }, cards: [] };

  test('trial: shows days left, switches to Premium, which adds the Insights tab', async ({ page }) => {
    const cafe = { ...base, plan: 'basic', premium: false, open: true, access: 'trial', trialEndsAt: Date.now() + 12 * DAY + 60000, paidUntil: null };
    await signedIn(page);
    const requests = await mockApi(page, (b) => ({
      mycafes: { ok: true, email: 'owner@example.com', cafes: [cafe] },
      cafecards: summary,
      setplan: { ok: true, cafe: { ...cafe, plan: 'premium', premium: true } },
    })[b.action]);
    await page.goto('/start.html');
    await expect(page.getByRole('tab', { name: 'Insights' })).toBeHidden();
    await page.getByRole('tab', { name: 'Plan' }).click();
    await expect(page.locator('#planStatus')).toContainText('Basic (£20 a month), free trial: 13 days left');
    await page.getByRole('button', { name: 'Choose Premium' }).click();
    await expect(page.locator('#msg')).toContainText('Premium is on');
    expect(requests.find((r) => r.action === 'setplan')).toEqual({ action: 'setplan', cafe: cafe.id, plan: 'premium', session: 'SESSION' });
    await expect(page.locator('#planStatus')).toContainText('Premium (£30 a month)');
    await expect(page.getByRole('tab', { name: 'Insights' })).toBeVisible();
  });

  test('Poster tab: copy the join link; no Write to sticker without Web NFC', async ({ page }) => {
    const cafe = { ...base, plan: 'basic', premium: false, open: true, access: 'trial', trialEndsAt: Date.now() + 20 * DAY, paidUntil: null };
    await page.addInitScript(() => {
      window.copied = [];
      Object.defineProperty(navigator, 'clipboard', { value: { writeText: async (t) => { window.copied.push(t); } } });
    });
    await signedIn(page);
    await mockApi(page, (b) => ({ mycafes: { ok: true, email: 'owner@example.com', cafes: [cafe] }, cafecards: summary })[b.action]);
    await page.goto('/start.html');
    await page.getByRole('tab', { name: 'Poster' }).click();
    const link = new URL(`/join.html?c=${cafe.id}`, page.url()).href; // this site's own address
    await expect(page.locator('#joinLink')).toHaveText(link);
    await page.getByRole('button', { name: 'Copy link' }).click();
    await expect(page.locator('#copyMsg')).toHaveText('Copied.');
    expect(await page.evaluate(() => window.copied)).toEqual([link]);
    await expect(page.locator('#nfcBox')).toContainText("Don't lock the sticker.");
    await expect(page.getByRole('button', { name: 'Write to sticker' })).toBeHidden();
  });

  test('Poster tab with Web NFC: writes the join link unlocked, and explains a refusal', async ({ page }) => {
    const cafe = { ...base, plan: 'basic', premium: false, open: true, access: 'trial', trialEndsAt: Date.now() + 20 * DAY, paidUntil: null };
    await page.addInitScript(() => {
      window.nfc = { writes: [], locked: false, fail: null };
      window.NDEFReader = class {
        async write(msg, opts) {
          if (window.nfc.fail) throw new DOMException('no', window.nfc.fail);
          window.nfc.writes.push({ msg, overwrite: opts?.overwrite });
        }
        async makeReadOnly() { window.nfc.locked = true; }
      };
    });
    await signedIn(page);
    await mockApi(page, (b) => ({ mycafes: { ok: true, email: 'owner@example.com', cafes: [cafe] }, cafecards: summary })[b.action]);
    await page.goto('/start.html');
    await page.getByRole('tab', { name: 'Poster' }).click();
    const link = new URL(`/join.html?c=${cafe.id}`, page.url()).href;
    await page.getByRole('button', { name: 'Write to sticker' }).click();
    await expect(page.locator('#nfcMsg')).toContainText('Done.');
    const nfc = await page.evaluate(() => window.nfc);
    expect(nfc.writes).toEqual([{ msg: { records: [{ recordType: 'url', data: link }] }, overwrite: true }]);
    expect(nfc.locked).toBe(false);

    await page.evaluate(() => { window.nfc.fail = 'NotAllowedError'; });
    await page.getByRole('button', { name: 'Write to sticker' }).click();
    await expect(page.locator('#nfcMsg')).toContainText('NFC was refused.');
    await expect(page.getByRole('button', { name: 'Write to sticker' })).toBeEnabled();
  });

  test('Poster tab: tap to stamp on, the till sticker link, and a new link', async ({ page }) => {
    const cafe = { ...base, plan: 'basic', premium: false, open: true, access: 'trial', trialEndsAt: Date.now() + 20 * DAY, paidUntil: null, tap: false, tapVersion: 1 };
    await signedIn(page);
    const requests = await mockApi(page, (b) => ({
      mycafes: { ok: true, email: 'owner@example.com', cafes: [cafe] }, cafecards: summary,
      tapsettings: { ok: true, cafe: { ...cafe, tap: b.enabled ?? true, tapVersion: b.newLink ? 2 : 1 } },
    })[b.action]);
    await page.goto('/start.html');
    await page.getByRole('tab', { name: 'Poster' }).click();
    await expect(page.locator('#tapState')).toHaveText('Tap to stamp is off.');
    await expect(page.locator('#tapOnBox')).toBeHidden();
    await page.getByRole('button', { name: 'Turn on tap to stamp' }).click();
    await expect(page.locator('#tapState')).toHaveText('Tap to stamp is on.');
    const link = new URL(`/tap.html?c=${cafe.id}&v=1`, page.url()).href;
    await expect(page.locator('#tapLink')).toHaveText(link);
    expect(requests.find((r) => r.action === 'tapsettings')).toMatchObject({ cafe: cafe.id, enabled: true, session: 'SESSION' });
    page.once('dialog', (d) => d.accept());
    await page.getByRole('button', { name: 'New sticker link' }).click();
    await expect(page.locator('#tapLink')).toHaveText(link.replace('v=1', 'v=2'));
    expect(requests.filter((r) => r.action === 'tapsettings').at(-1)).toMatchObject({ newLink: true });
  });

  test('after the trial: a banner, and the plan says stamps are paused', async ({ page }) => {
    const cafe = { ...base, plan: 'basic', premium: false, open: false, access: 'expired', trialEndsAt: Date.now() - DAY, paidUntil: null };
    await signedIn(page);
    await mockApi(page, (b) => ({ mycafes: { ok: true, email: 'owner@example.com', cafes: [cafe] }, cafecards: summary })[b.action]);
    await page.goto('/start.html');
    await expect(page.locator('#expired')).toContainText('Your free trial has ended');
    await page.getByRole('link', { name: 'See your plan' }).click();
    await expect(page.locator('#planStatus')).toContainText('new cards and stamps are paused until you pay');
    await expect(page.getByRole('button', { name: 'Choose Premium' })).toBeHidden();
  });

  test('Premium insights: numbers, charts, birthdays, sending a message and the customer list', async ({ page }) => {
    const cafe = { ...base, plan: 'premium', premium: true, open: true, access: 'trial', trialEndsAt: Date.now() + 20 * DAY, paidUntil: null };
    await signedIn(page);
    const days = Array.from({ length: 30 }, (_, i) => ({ date: `2026-12-${String(i + 1).padStart(2, '0')}`, visitors: i % 3 }));
    const requests = await mockApi(page, (b) => ({
      mycafes: { ok: true, email: 'owner@example.com', cafes: [cafe] },
      cafecards: summary,
      insights: { ok: true, optedIn: 5, sharingVisits: 4, offers: 3, emails: 2, days, hours: new Array(24).fill(1), stamps: 9, visits: 12,
        regulars: 2, lapsed: 1, newPerWeek: [0, 0, 0, 0, 1, 1, 2, 1], birthdays: [{ name: 'Sam', birthday: '12-15', inDays: 0 }],
        messages: [{ id: 1, header: 'Friday', body: 'x', createdAt: Date.parse('2026-12-10T09:00:00'), total: 3, sent: 3 }], recipients: 3 },
      sendmessage: { ok: true, total: 3 },
      customerlist: { ok: true, customers: [{ customer: 'P1P1P1', name: 'Sam, "Jr"', email: 'sam@example.com', birthday: '12-15', offers: true, visitsShared: true, visits: 4, lastVisit: Date.parse('2026-12-12T08:00:00'), joined: Date.parse('2026-12-01T08:00:00') },
        { customer: 'P2P2P2', name: '=HYPERLINK("http://x")', email: '', birthday: '', offers: false, visitsShared: false, visits: 0, lastVisit: null, joined: Date.parse('2026-12-02T08:00:00') }] },
    })[b.action]);
    await page.goto('/start.html');
    await page.getByRole('tab', { name: 'Insights' }).click();
    await expect(page.locator('#iOpted')).toHaveText('5');
    await expect(page.locator('#iRegulars')).toHaveText('2');
    await expect(page.locator('#chartDays rect')).toHaveCount(30);
    await expect(page.locator('#birthdays')).toHaveText('Sam: 15 Dec (today)');
    await expect(page.locator('#recipients')).toHaveText("Right now that's 3 customers.");
    await expect(page.locator('#sentList')).toContainText('Friday: sent to 3 of 3');
    await page.getByLabel('Title').fill('Double stamps');
    await page.getByLabel('Message').fill('Two stamps per coffee on Friday.');
    page.once('dialog', (d) => d.accept());
    await page.getByRole('button', { name: "Send to customers' cards" }).click();
    await expect(page.locator('#msg')).toContainText('Sending to 3 customers');
    expect(requests.find((r) => r.action === 'sendmessage')).toMatchObject({ header: 'Double stamps', body: 'Two stamps per coffee on Friday.' });
    const download = page.waitForEvent('download');
    await page.getByRole('button', { name: 'Download customer list (spreadsheet)' }).click();
    const text = await (await import('node:fs/promises')).readFile(await (await download).path(), 'utf8');
    expect(text).toContain('Customer,Name,Email (offers),Birthday,Wants offers');
    expect(text).toContain('P1P1P1,"Sam, ""Jr""",sam@example.com,15 Dec,Yes,Yes,4,');
    expect(text).toContain('P2P2P2,"\'=HYPERLINK(""http://x"")"'); // never a formula in Excel
  });

  test('admin page: Free plan use today, with a warning past 70%', async ({ page }) => {
    await page.addInitScript(() => localStorage.setItem('comeagainAdminSession', 'SESSION'));
    await mockApi(page, () => ({ ok: true, email: 'admin@example.com', alerts: [], premium: { optedIn: 0, offers: 0, visits30: 0, messagesSent30: 0 }, cafes: [],
      usage: { day: '2026-12-26', worker: 72500, bell: 1200, limits: { worker: 100000, bell: 100000 }, warnAt: 0.7 } }));
    await page.goto('/admin.html');
    await expect(page.locator('#usageWorker')).toHaveText('Worker requests: 72,500 of 100,000 (73%)');
    await expect(page.locator('#usageWorker')).toHaveClass(/warn/);
    await expect(page.locator('#usageBell')).toHaveText('Tap doorbell (Durable Object) requests: 1,200 of 100,000 (1%)');
    await expect(page.locator('#usageBell')).not.toHaveClass(/warn/);
    await expect(page.locator('#usage')).toHaveClass(/alert/);
  });

  test('the operator sees every business and records a payment (admin.html)', async ({ page }) => {
    await page.addInitScript(() => localStorage.setItem('comeagainAdminSession', 'SESSION'));
    const requests = await mockApi(page, (b) => ({
      admincafes: { ok: true, email: 'admin@example.com', alerts: [], premium: { optedIn: 7, offers: 3, visits30: 40, messagesSent30: 2 },
        cafes: [{ id: 'other-1', name: 'Other Business', ownerEmail: 'o@example.com', plan: 'premium', access: 'expired', trialEndsAt: 1, paidUntil: null, createdAt: 1 }] },
      adminsetplan: { ok: true, cafe: { id: 'other-1', name: 'Other Business', plan: 'premium', access: 'paid', trialEndsAt: 1, paidUntil: Date.now() + 30 * DAY } },
    })[b.action]);
    await page.goto('/admin.html');
    await expect(page.locator('#adminTotals')).toContainText('7 customers sharing');
    await expect(page.locator('#adminList')).toContainText('o@example.com · premium · expired');
    await expect(page.getByText('Service alerts: none in the last 7 days')).toBeVisible();
    page.once('dialog', (d) => d.accept());
    await page.getByRole('button', { name: '+1 month' }).click();
    await expect(page.locator('#msg')).toContainText('Other Business: premium, paid.');
    expect(requests.find((r) => r.action === 'adminsetplan')).toEqual({ action: 'adminsetplan', cafe: 'other-1', extend: 'month', session: 'SESSION' });
  });

  test('grace days: the dashboard and the till say when stamping stops', async ({ page }) => {
    const until = Date.parse('2027-01-19T10:00:00Z');
    const cafe = { ...base, plan: 'basic', premium: false, open: false, access: 'grace', trialEndsAt: until - 7 * DAY, paidUntil: null, graceUntil: until };
    await signedIn(page);
    await mockApi(page, (b) => ({ mycafes: { ok: true, email: 'owner@example.com', cafes: [cafe] }, cafecards: summary })[b.action]);
    await page.goto('/start.html');
    await expect(page.locator('#expired')).toContainText("customers' cards can still be stamped until 19 January 2027");
    await page.getByRole('link', { name: 'See your plan' }).click();
    await expect(page.locator('#planStatus')).toContainText('stamping existing cards stops on 19 January 2027');
  });

  test('grace days: the stamp page warns but still stamps', async ({ page }) => {
    await mockApi(page, () => ({ ok: true, added: 1, card: card(3) }),
      () => ({ ok: true, card: card(2), reward: 'Free coffee', saved: [], canSave: true, saveDays: 30, graceUntil: Date.parse('2027-01-19T10:00:00Z') }));
    await openStamp(page);
    await page.getByPlaceholder('ABCD-EFGH').fill(CARD);
    await page.getByRole('button', { name: 'Use code' }).click();
    await expect(page.locator('#graceNote')).toContainText('Stamping keeps working until');
    await page.getByRole('button', { name: 'Confirm stamp' }).click();
    await expect(page.locator('#resultMsg')).toHaveText('Stamped.');
  });

  test('the stamp page says when the trial has ended', async ({ page }) => {
    await mockApi(page, () => ({ ok: false, error: 'subscription_needed' }), () => ({ ok: false, error: 'subscription_needed' }));
    await openStamp(page);
    await page.getByPlaceholder('ABCD-EFGH').fill(CARD);
    await page.getByRole('button', { name: 'Use code' }).click();
    await expect(page.locator('#cardState')).toHaveText('Your Comeagain free trial has ended, so stamps are paused. Open the dashboard to see your plan.');
  });
});

test.describe('customer page (me.html)', () => {
  const ME = { ok: true, cafe: { id: 'cafe-a', name: 'Bean Bar', color: '#1e6b52', logoUrl: null, premium: true, open: true },
    card: { count: 3, target: 8 },
    customer: { visits: true, marketing: true, name: 'Sam', email: 'sam@example.com', birthday: '03-07', since: 1 },
    visits: [Date.parse('2026-12-12T08:30:00')] };

  test('shows what was shared and the visits; saving and deleting send the link token', async ({ page }) => {
    const requests = await mockApi(page, (b) => ({
      mydata: ME,
      updatemydata: { ok: true, customer: { ...b.consent, since: 2 } },
      deletemydata: { ok: true },
    })[b.action]);
    await page.goto('/me.html#p=PASS&t=TOKEN');
    await expect(page.locator('#cardLine')).toHaveText('Your card: 3 of 8 stamps.');
    await expect(page.getByLabel('First name')).toHaveValue('Sam');
    await expect(page.getByLabel('Email', { exact: true })).toHaveValue('sam@example.com');
    await expect(page.getByLabel('Month')).toHaveValue('03');
    await expect(page.locator('#visits li')).toHaveCount(1);
    expect(requests[0]).toEqual({ action: 'mydata', pass: 'PASS', t: 'TOKEN' });

    await page.getByLabel('Let Bean Bar see when I visit').uncheck();
    await page.getByRole('button', { name: 'Save' }).click();
    await expect(page.locator('#msg')).toHaveText('Saved.');
    expect(requests.at(-1)).toEqual({ action: 'updatemydata', pass: 'PASS', t: 'TOKEN',
      consent: { visits: false, marketing: true, name: 'Sam', email: 'sam@example.com', birthday: '03-07' } });
    await expect(page.locator('#visits li')).toHaveCount(0);

    page.once('dialog', (d) => d.accept());
    await page.getByRole('button', { name: 'Delete my details and visits' }).click();
    await expect(page.locator('#msg')).toHaveText('Deleted. Nothing about you is kept now.');
    await expect(page.getByLabel('First name')).toHaveValue('');
    expect(requests.at(-1)).toEqual({ action: 'deletemydata', pass: 'PASS', t: 'TOKEN' });
  });

  test('a broken link explains itself', async ({ page }) => {
    await mockApi(page, () => ({ ok: false, error: 'bad_link' }));
    await page.goto('/me.html#p=PASS&t=WRONG');
    await expect(page.locator('#msg')).toContainText('This link does not work');
    await expect(page.locator('#main')).toBeHidden();
  });
});

test.describe('public pages: honest wording', () => {
  const pages = ['/index.html', '/start.html', '/help.html', '/terms.html', '/privacy.html', '/join.html'];

  test('no page promises what the service does not do', async ({ page }) => {
    for (const p of pages) {
      await page.goto(p);
      const text = (await page.content()).toLowerCase();
      expect(text, p).not.toContain('never gets lost');
      expect(text, p).not.toContain('no customer data at all');
      expect(text, p).not.toContain('being set up');
    }
  });

  test('home page: the wallet line, payment line and no Admin link', async ({ page }) => {
    await page.goto('/index.html');
    await expect(page.getByText("No app and no phone number. They scan your poster, tap Add, and the card stays in their phone's wallet.")).toBeVisible();
    await expect(page.locator('#pricing')).toContainText("Card payments aren't live yet: before your free month ends, we'll email you how to pay.");
    await expect(page.locator('#pricing')).toContainText('no personal details about your customers');
    await expect(page.locator('footer a[href="admin.html"]')).toHaveCount(0);
  });

  test('help and terms say the same about paying as the home page', async ({ page }) => {
    for (const p of ['/help.html', '/terms.html']) {
      await page.goto(p);
      expect(await page.content(), p).toContain("Card payments aren't live yet: before your free month ends, we'll email you how to pay.");
    }
  });
});

test.describe('tap to stamp', () => {
  const TAPINFO = { ok: true, cafe: { ...INFO.cafe, tap: true } };

  test('join page: "remember this card" is offered only when the business uses tap, unticked, and sent only if ticked', async ({ page }) => {
    const requests = await mockApi(page, (b) => (b.action === 'cafeinfo' ? TAPINFO : { ok: true, link: 'http://localhost:4173/style.css?saved' }));
    await page.goto('/join.html?c=cafe-a');
    await expect(page.locator('#tapRow')).toBeVisible();
    await expect(page.locator('#tapRemember')).not.toBeChecked();
    await page.locator('#tapRemember').check();
    await page.getByRole('button', { name: 'Add to Google Wallet' }).click();
    await expect(page).toHaveURL(/saved$/);
    expect(requests.filter((r) => r.action === 'join')).toEqual([{ action: 'join', cafe: 'cafe-a', tap: true }]);
  });

  test('join page: no tap checkbox for businesses without it', async ({ page }) => {
    const requests = await mockApi(page, (b) => (b.action === 'cafeinfo' ? INFO : { ok: true, link: 'http://localhost:4173/style.css?saved' }));
    await page.goto('/join.html?c=cafe-a');
    await expect(page.getByRole('heading', { name: 'Bean Bar stamp card' })).toBeVisible();
    await expect(page.locator('#tapRow')).toBeHidden();
    await page.getByRole('button', { name: 'Add to Google Wallet' }).click();
    await expect(page).toHaveURL(/saved$/);
    expect(requests.filter((r) => r.action === 'join')).toEqual([{ action: 'join', cafe: 'cafe-a' }]);
  });

  test('tap page: shows the short code to show staff', async ({ page }) => {
    const requests = await mockApi(page, () => ({ ok: true, shortCode: SHORT, cafeName: 'Bean Bar' }));
    await page.goto('/tap.html?c=cafe-a&v=3');
    await expect(page.locator('#code')).toHaveText(SHORT);
    await expect(page.getByRole('heading', { name: 'Bean Bar' })).toBeVisible();
    await expect(page.getByText('Nothing is added until they confirm.')).toBeVisible();
    expect([...requests]).toEqual([{ action: 'tap', cafe: 'cafe-a', v: '3' }]);
  });

  test('tap page: no remembered card falls back to the QR code, and explains how to turn tap on', async ({ page }) => {
    await mockApi(page, () => ({ ok: false, error: 'no_card' }));
    await page.goto('/tap.html?c=cafe-a&v=1');
    await expect(page.getByText("Show your card's QR code to staff")).toBeVisible();
    await expect(page.locator('#why')).toHaveText("This phone doesn't remember a card for this business yet.");
    await expect(page.locator('#linkHint')).toBeVisible();
    await expect(page.locator('#code')).toBeHidden();
  });

  test('tap page: an old sticker says so', async ({ page }) => {
    await mockApi(page, () => ({ ok: false, error: 'old_sticker' }));
    await page.goto('/tap.html?c=cafe-a&v=1');
    await expect(page.locator('#why')).toHaveText('This sticker is out of date. Please let staff know.');
    await expect(page.locator('#linkHint')).toBeHidden();
  });

  test('card link: takes the token out of the address bar and remembers the card', async ({ page }) => {
    const requests = await mockApi(page, () => ({ ok: true, cafeName: 'Bean Bar', shortCode: SHORT }));
    await page.goto('/tap-link.html#p=PASS&t=TOKEN');
    await expect(page.locator('#msg')).toHaveText(`Done. This phone now remembers your card at Bean Bar (${SHORT}).`);
    expect(new URL(page.url()).hash).toBe('');
    expect([...requests]).toEqual([{ action: 'taplink', pass: 'PASS', t: 'TOKEN' }]);
  });

  test('stamp page: a tapped card waits; staff pick it, confirm, and the stamp says it came from the list', async ({ page }) => {
    await page.addInitScript(() => {
      // A stand-in for the bell's WebSocket, so the test can ring it.
      window.bells = [];
      window.WebSocket = class { constructor(url) { this.url = url; this.readyState = 1; window.bells.push(this); } send() {} close() {} };
    });
    let waiting = [{ card: CARD, shortCode: SHORT, ageSec: 12 }];
    const requests = await mockApi(page, (b) => (b.action === 'dismisstap' ? { ok: true } : { ok: true, walletSynced: true, card: card(4), added: 1 }),
      undefined, () => ({ ok: true, tap: true, waiting, bell: 'cafe-a.9999999999999.' + 'a'.repeat(40) }));
    await openStamp(page);
    await expect(page.getByText('Waiting at the till')).toBeVisible();
    await expect(page.locator('#tapList .pick')).toHaveText(`${SHORT}12 s ago`);
    expect(await page.evaluate(() => window.bells.map((b) => new URL(b.url).pathname))).toEqual(['/api/bell']);

    await page.locator('#tapList .pick').click();
    await expect(page.locator('#confirmCode')).toHaveText(SHORT);
    expect(requests.filter((r) => r.action === 'stamp')).toHaveLength(0); // picking never stamps
    waiting = [];
    await page.getByRole('button', { name: 'Confirm stamp' }).click();
    await expect(page.locator('#resultMsg')).toHaveText('Stamped.');
    expect(requests.find((r) => r.action === 'stamp')).toMatchObject({ card: CARD, tap: true });

    // A new tap rings the bell: the list is fetched again.
    await page.getByRole('button', { name: 'Next customer' }).click();
    waiting = [{ card: CARD, shortCode: SHORT, ageSec: 0 }];
    const before = requests.taps.length;
    await page.evaluate(() => window.bells[0].onmessage({ data: 'ring' }));
    await expect(page.locator('#tapList .pick')).toHaveText(`${SHORT}just now`);
    expect(requests.taps.length).toBe(before + 1);

    // Not here: staff remove it without stamping.
    waiting = [];
    await page.getByRole('button', { name: `Not here: remove ${SHORT}` }).click();
    await expect(page.locator('#tapBox')).toBeHidden();
    expect(requests.find((r) => r.action === 'dismisstap')).toMatchObject({ card: CARD, cafe: 'cafe-a' });
  });

  test('a scanned QR is a plain stamp, even when tap is on', async ({ page }) => {
    const requests = await mockApi(page, () => ({ ok: true, walletSynced: true, card: card(4) }), undefined,
      () => ({ ok: true, tap: true, waiting: [], bell: null }));
    await openStamp(page);
    await page.getByPlaceholder('ABCD-EFGH').fill(CARD);
    await page.getByRole('button', { name: 'Use code' }).click();
    await page.getByRole('button', { name: 'Confirm stamp' }).click();
    await expect(page.locator('#resultMsg')).toHaveText('Stamped.');
    expect(requests.find((r) => r.action === 'stamp').tap).toBeUndefined();
  });
});

test.describe('contact and who runs Comeagain', () => {
  const EMAIL = 'vishweshhampali@gmail.com';

  test('home page: a short "Who runs Comeagain" section and a Contact link, with nothing invented', async ({ page }) => {
    await page.goto('/index.html');
    const who = page.locator('#who');
    await expect(who).toContainText('Made and run by Vishwesh Hampali.');
    await expect(who.locator(`a[href="mailto:${EMAIL}"]`)).toBeVisible();
    await expect(page.locator(`footer a[href="mailto:${EMAIL}"]`)).toHaveText('Contact');
  });

  test('privacy page: who runs it, why data is kept, device storage, rights and how to make a request', async ({ page }) => {
    await page.goto('/privacy.html');
    await expect(page.locator('#who + p')).toContainText('Vishwesh Hampali');
    for (const id of ['#why', '#device', '#rights', '#tap', '#premium']) await expect(page.locator(id)).toBeVisible();
    await expect(page.locator(`a[href="mailto:${EMAIL}"]`).first()).toBeVisible();
    await expect(page.getByText("We'll reply within one month.")).toBeVisible();
    await expect(page.getByText('Last updated 26 December 2026', { exact: false })).toBeVisible();
  });

  test('terms and help: email instead of GitHub issues', async ({ page }) => {
    await page.goto('/terms.html');
    expect(await page.content()).not.toContain('/issues');
    await expect(page.getByText('Comeagain is run by Vishwesh Hampali', { exact: false })).toBeVisible();
    await expect(page.getByText('law of England and Wales', { exact: false })).toBeVisible();
    await page.goto('/help.html');
    await expect(page.locator(`#contact a[href="mailto:${EMAIL}"]`)).toBeVisible();
  });
});

test.describe('info pages look like the home page', () => {
  for (const p of ['/help.html', '/privacy.html', '/terms.html']) {
    test(`${p}: home header and footer, and an "On this page" list on laptops`, async ({ page }) => {
      await page.setViewportSize({ width: 1280, height: 900 });
      await page.goto(p);
      await expect(page.locator('.site-top .signin')).toHaveAttribute('href', 'start.html');
      await expect(page.locator('.site-foot a[href="privacy.html"]')).toBeVisible();
      await expect(page.locator('.site-foot a[href^="mailto:"]')).toHaveText('Contact');
      const toc = page.locator('.doc-toc a');
      expect(await toc.count()).toBeGreaterThan(4);
      // Every entry points at a heading or section on the page.
      for (const href of await toc.evaluateAll((as) => as.map((a) => a.getAttribute('href')))) {
        await expect(page.locator(href)).toHaveCount(1);
      }
    });
  }

  test('on phones the list is hidden and the help chips stay', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 800 });
    await page.goto('/help.html');
    await expect(page.locator('.doc-toc')).toBeHidden();
    await expect(page.locator('nav.toc a[href="#till"]')).toBeVisible();
  });

  test('customer pages sit on a white sheet on wide screens', async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 900 });
    await mockApi(page, () => ({ ok: true, shortCode: SHORT, cafeName: 'Bean Bar' }));
    await page.goto('/tap.html?c=cafe-a&v=1');
    await expect(page.locator('main.sheet #code')).toHaveText(SHORT);
    expect(await page.evaluate(() => getComputedStyle(document.body).backgroundColor)).toBe('rgb(247, 245, 242)');
  });
});
