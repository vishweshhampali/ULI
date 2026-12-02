# Moving to the Cloudflare Worker (developer notes)

The live backend moves from Apps Script to a Cloudflare Worker with a D1 database. Apps Script
stays as the **exporter** (alerts by email, café Sheets). Existing passes and staff links keep working.

Run every command from the project folder. In the Claude Code prompt, start each with `!` and
`export PATH="/c/Program Files/nodejs:$PATH" &&`.

## 1. Cloudflare account and database
1. Make a free account at <https://dash.cloudflare.com/sign-up>.
2. `npx wrangler login` (opens a browser).
3. `npx wrangler d1 create stamp-card`. Copy the `database_id` it prints into `worker/wrangler.toml`.
4. `npm run worker:migrate` creates the tables.

## 2. Worker secrets (never committed)
- Wallet key: `npx wrangler secret put SA_KEY_JSON --config worker/wrangler.toml < "C:/path/to/service-account.json"`
- Shared secret with Apps Script: make one with
  `node -e "console.log(require('crypto').randomBytes(24).toString('base64url'))"`, keep it for step 4, then
  `npx wrangler secret put SERVICE_SECRET --config worker/wrangler.toml` and paste it.

## 3. Deploy
`npm run worker:deploy`. It prints the Worker URL, e.g. `https://stamp-card.<you>.workers.dev`.
Opening that URL should show `{"ok":true}`.

## 4. Apps Script exporter and migration
1. `npm run push` (adds `exporter.js`).
2. Script Properties: `WORKER_URL` (step 3), `SERVICE_SECRET` (step 2), and
   `MIGRATE_OWNERS` = `{"friend-cafe":"<friend's Gmail>"}` so your friend can manage their café.
3. Run `migrateToWorker` and approve the new permissions (Drive, triggers). The log says what it copied.
4. Run `setupExporter`: makes the hourly job. Then run `refreshSheetsNow` to create the Sheets straight away.

## 5. Google sign-in for café owners
In Google Cloud console, same project as the Wallet service account:
1. **APIs & Services → OAuth consent screen**: External; app name "Stamp cards"; your support email;
   scopes `openid` and `email` only; then **Publish app**.
2. **Credentials → Create credentials → OAuth client ID → Web application**:
   - Authorized JavaScript origins: `https://vishweshhampali.github.io`
   - Authorized redirect URIs: `https://vishweshhampali.github.io/ULI/web/start.html`
3. Put the client ID in `web/config.js` (`GOOGLE_CLIENT_ID`) and in `worker/wrangler.toml`, then `npm run worker:deploy`.

## 6. Switch the pages over
Set `API_URL` in `web/config.js` to the Worker URL, commit and push. GitHub Pages updates in a minute.
Test: stamp an existing card (count continues), join a new card, open `start.html` and add a test café.

## 7. Afterwards
- After a week without problems, the old Apps Script live code (`core.js`, `store.js`, `wallet.js`,
  `doPost` in `Code.js`) is removed and the web app deployment can be archived.
- Remove a card on request: set `CAFE_ID` and `REMOVE_CARD_CODE`, run `removeCardNow`.
