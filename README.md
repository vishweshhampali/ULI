# Wallet stamp card

A digital coffee-shop stamp card that lives in the phone's wallet. No app, no sign-up, no name or email.

- **Customers** scan a QR code at the counter and add a pass to **Google Wallet** (Android) or
  **Apple Wallet** (iPhone).
- **Staff** open a private link once on their phone, then scan the pass to stamp it. When the card
  is full they give the reward and the card starts again at 0.
- **Café owners** add a café and get the links from the Apps Script editor.

## How it works

```
 counter.html ──QR──▶ join.html ──join──▶ Apps Script web app ──▶ Google Sheet (cards)
                                             │        ▲
                    Android: Google Wallet ◀─┤        │ applePass / appleRegister /
                    REST API (save link,     │        │ appleUnregister / appleSerials
                    silent PATCH updates)    │        │ (shared SERVICE_SECRET)
                                             ▼        │
                    iPhone: Cloud Run service (apple/) ── signs .pkpass, Apple pass
                            web service, APNs push ──▶ Apple Wallet
 stamp.html (staff) ──stamp / redeem──▶ Apps Script web app
```

- **The Sheet is the only source of truth.** Every stamp and redeem is written there under a script
  lock. Wallet passes only display it; if a pass update fails, the stamp still counts and the staff
  screen says the pass will catch up.
- **Google Wallet:** the pass is created through the REST API at join, and updated with a silent PATCH.
  On reward, the same pass gets a new card ID and barcode, so an old screenshot is refused.
- **Apple Wallet:** Apps Script can't serve binary files, read request headers or send HTTP/2 pushes,
  so a small Node service on Cloud Run signs the `.pkpass` and speaks Apple's update protocol. It stores
  nothing; it asks Apps Script for everything. iPhone cards are marked by a `pass_id` that starts with
  `apple-`. On reward, an iPhone card resets to 0 on the same card ID.

## What is stored

| Where | What |
|-------|------|
| Sheet tab `cards` | `card_id, cafe_id, pass_id, count, redeemed, last_stamp_at`, nothing else |
| Sheet tab `apple_devices` | `device_id, push_token, pass_id` for each iPhone that added a pass; deleted when the pass is removed |
| Script Properties | café list with a SHA-256 hash of each staff secret, Wallet keys and settings |
| Staff phone | café ID and staff secret in `localStorage` (from the link's URL fragment, never sent in a URL) |

No names, emails, phone numbers or IP addresses. Cloud Run's request log is turned off for the Apple service.

## Repository layout

| Path | What it is |
|------|------------|
| `apps-script/core.js` | Card rules and request handlers (join, stamp, redeem, Apple service actions). No Google services, so it runs under Vitest. |
| `apps-script/store.js` | Google Sheet storage: `SheetStore` (cards) and `DeviceStore` (Apple registrations). |
| `apps-script/wallet.js` | `GoogleWalletProvider`: the only code that talks to Google Wallet. |
| `apps-script/apple.js` | `AppleWalletProvider`: same interface, hands iPhone cards to the Cloud Run service. |
| `apps-script/Code.js` | Web app entry (`doPost`), wiring, and admin functions `addCafe` and `newStaffLink`. |
| `apple/` | Cloud Run service: `server.mjs` (pass signing, Apple routes, APNs push), `index.mjs` (startup and settings). |
| `web/` | Static pages for GitHub Pages: `join.html` (customer), `stamp.html` (staff), `counter.html` (printable QR), `api.js`. |
| `web/vendor/` | Vendored `qr-scanner` and `qrcode-generator` (MIT), so no CDN is used at runtime. Refresh with `npm run vendor`. |
| `tests/` | Vitest unit tests (`core.test.js`), the Apps Script sandbox test (`gas.test.js`), Playwright page tests (`e2e/`). |
| `docs/` | `decisions.md` (why things are the way they are), `deploy-v1-dev.md` (deploy steps), audits, Phase 0 spike results. |
| `spike/` | Phase 0 throwaway experiment. Not used. |

## Running the tests

```sh
npm install
npm test                         # Vitest: core logic + Apps Script sandbox (Sheet, Wallet, admin flow)
npx playwright install chromium-headless-shell
npm run test:e2e                 # Playwright: join, stamp and counter pages with a mocked API
npm --prefix apple install
npm run test:apple               # Apple service: routes, status codes, signed pass (needs openssl)
```

## Deploying

Follow [`docs/deploy-v1-dev.md`](docs/deploy-v1-dev.md):

1. Push `apps-script/` with `npm run push` (clasp), or paste all five files by hand.
2. Set the Script Properties (`ISSUER_ID`, `SA_KEY_JSON`, `LOGO_URL`, `PAGES_BASE`, and for iPhone
   `APPLE_BASE`, `APPLE_SERVICE_SECRET`).
3. Add a café: set `CAFE_ID`, `CAFE_NAME`, optional `CAFE_TARGET`, run `addCafe`.
4. For iPhone: deploy `apple/` to Cloud Run with the Pass Type ID certificate in Secret Manager.
5. Point `API_URL` in `web/api.js` at the Apps Script `/exec` URL and publish `web/` on GitHub Pages.

Two rules to remember:

- Never change `SERVICE_SECRET` once iPhone passes exist: every issued pass carries a token derived from it.
- Run `newStaffLink` (not `addCafe`) to cancel a leaked staff link.

## Status

- Google Wallet flow: covered by unit and page tests. The Phase 0 phone measurements in
  [`docs/spike-results.md`](docs/spike-results.md) have not been filled in yet.
- Apple Wallet flow: covered by unit tests, including a signature check, but **not yet tried on a real iPhone**.
- Known open items are listed in the latest audit: [`docs/audit-2026-11-29.md`](docs/audit-2026-11-29.md).
