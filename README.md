# Comeagain

An open-source, privacy-first digital stamp card for cafés. Customers add a card to Google Wallet
by scanning a QR code on the counter. Staff stamp it by scanning the card with the café's phone.

- **No customer app and no customer account.** The card lives in Apple Wallet (iPhone) or Google Wallet
  (Android); the join page picks the right one. Apple setup: `docs/apple-wallet-setup.md`.
- **Basic plan (£20 a month): no personal data about customers.** A card is a random ID, a count and a pass ID.
  There are no names, emails, phone numbers, IP addresses, device IDs, visit logs, push or marketing
  messages, analytics or tracking. The one exception is iPhone passes: Apple Wallet needs a device ID
  and a push token to update a pass, so those two are stored for iPhone cards only.
- **Premium plan (£30 a month): opt-in only.** Customers may choose to share their visits, first name,
  birthday, and (with offers) an email, and can see, change or delete them from a link on their card
  (`web/me.html`). The café gets insights, a customer list and messages to opted-in cards.
- **30-day free trial** on either plan. After it, the operator records payments by hand until card
  payments are added.
- **Tap to stamp (optional, per business):** a plain NFC sticker at the till puts a customer's card on the stamp
  page's waiting list, if they chose to remember the card on their phone (one cookie with the random pass number).
  Staff still confirm every stamp. The stamp page hears taps through a small Durable Object (`worker/src/bell.js`).
- **Café owners sign in with Google.** That one login runs the dashboard and the stamp page; there
  are no staff links.

## How it works

| Piece | Where |
|---|---|
| Web pages (landing, join, stamp, dashboard, counter poster, help, terms, privacy) | `web/`, served as static assets by the Worker |
| Backend API (`POST /api`), café logos (`/logo/<id>.png`), Apple Wallet web service (`/apple/*`) | Cloudflare Worker, `worker/src/` |
| Database | Cloudflare D1 (`comeagain-eu`, Western Europe), schema in `worker/migrations/` |
| Wallet passes | Google Wallet API through `GoogleWalletProvider`; Apple Wallet through `AppleWalletProvider`. All wallet calls go through these providers. |

Key files:

- `worker/src/core.js`: every rule (join, stamp, several stamps at once, rewards, saved rewards,
  sign-in, café settings). Has no Cloudflare or Google code, so it is easy to test.
- `worker/src/store.js`: all SQL.
- `worker/src/index.js`: HTTP routing, wiring, and the optional speed timings (`TIMING`).
- `worker/src/wallet.js`, `apple.js`, `apple-service.js`: the wallet providers.
- `docs/decisions.md`: why things are the way they are. Read this before changing behaviour.

## Develop and test

Node.js 22 or newer.

```sh
npm install
npm test            # unit and Worker tests (Vitest, real SQL on Node's built-in SQLite)
npm run test:e2e    # page tests (Playwright, API mocked)
```

Both suites must pass before a change is deployed.

## Deploy

See `docs/deploy-worker.md` for the full setup: Cloudflare account, database, secrets, and Google
sign-in. Day to day:

```sh
npm run worker:migrate   # only when worker/migrations/ has a new file
npm run worker:deploy
```

Secrets (Google Wallet service-account key, admin emails, Apple keys) are set with
`npx wrangler secret put` and are never committed.

## Docs

- `docs/deploy-worker.md`: setting up and deploying.
- `docs/apple-wallet-setup.md`: turning on iPhone passes.
- `docs/decisions.md`: design decisions and their reasons.
- `docs/spike-*.md`, `docs/deploy-v1-dev.md`, `spike/`: history from the first prototype.

## Licence

MIT. See `LICENSE`. The Comeagain name and any café's logo or branding are not covered by it.
