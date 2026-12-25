# Setting up and deploying (developer notes)

Everything runs on one Cloudflare Worker: it serves the pages in `web/` and the API at `/api`, and
keeps its data in a D1 database. Run every command from the project folder. In the Claude Code
prompt, start each with `!` and `export PATH="/c/Program Files/nodejs:$PATH" &&`.

## 1. Cloudflare account and database
1. Make a free account at <https://dash.cloudflare.com/sign-up>.
2. Run `npx wrangler login`, which opens a browser.
3. Run `npx wrangler d1 create <name> --location weur`. Pick the location nearest your cafés
   (`weur` = Western Europe). Copy the `database_name` and `database_id` it prints into the
   `[[d1_databases]]` block of `worker/wrangler.toml`, and keep `binding = "DB"`.
4. Run `npm run worker:migrate` to create the tables. Run it again whenever `worker/migrations/`
   gets a new file.

## 2. Google Wallet
1. Use a Google Cloud project with the Google Wallet API turned on and a service account that has
   access to your Wallet issuer.
2. Put your issuer ID in `ISSUER_ID` in `worker/wrangler.toml`.
3. Store the service-account key as a secret (never commit it):
   `npx wrangler secret put SA_KEY_JSON --config worker/wrangler.toml < "C:/path/to/service-account.json"`

## 3. Google sign-in for café owners
In Google Cloud console, in the same project:
1. **APIs & Services → OAuth consent screen** (or **Google Auth Platform**): External, with your app
   name and support email. Use the scopes `openid` and `email` only. Then publish the app.
2. **Credentials → Create credentials → OAuth client ID → Web application**:
   - Authorised JavaScript origins: your site's address, e.g. `https://comeagain.<you>.workers.dev`
   - Authorised redirect URIs: the same address followed by `/start.html`
3. Put the client ID in `GOOGLE_CLIENT_ID` in both `web/config.js` and `worker/wrangler.toml`.
4. Set the Google accounts that see service alerts on `start.html`. This is a secret so that the
   addresses stay out of the public repo:
   `npx wrangler secret put ADMIN_EMAILS --config worker/wrangler.toml` (comma-separated).

## 4. Deploy
1. Set `PAGES_BASE` in `worker/wrangler.toml` to the site's address. Wallet passes load their
   pictures from it.
2. Run `npm run worker:deploy`.
3. Test it: open `/start.html`, sign in, add a test café, print or open its counter QR, join from
   an Android phone, and stamp the card from the stamp page.

## 5. Optional
- **iPhone passes:** follow `docs/apple-wallet-setup.md`.
- **Speed timings:** `TIMING = "1"` in `worker/wrangler.toml` writes per-step timings (step names
  and milliseconds only) to Workers Logs, and adds a `Server-Timing` header. Set it to `"0"` to turn
  them off. Cloudflare's own per-request log stays off (`invocation_logs = false`), because it would
  record visitors' IP addresses.
- **Admin:** `admin.html`. It isn't linked from any page (since 2026-12-25): open `/admin.html` directly and bookmark it. Sign in with an `ADMIN_EMAILS` account to see every café, plans and payments, and the last 7 days of alerts. The café dashboard (`start.html`) never shows these, even to an admin.

- **Tap to stamp:** set `TAP_COOKIE_SECRET` to a long random value (`npx wrangler secret put TAP_COOKIE_SECRET`, never shown or
  committed), run `npm run worker:migrate` for `0008_tap.sql`, then deploy. The first deploy creates the `TapBell` Durable Object
  (SQLite-backed, so it runs on the Workers Free plan). Without the secret, businesses can't turn tap to stamp on. Never change the
  secret afterwards: it would sign every customer's tap cookie out.

## Changing database location
This was done on 2026-12-12, from Singapore to Western Europe:
1. Create the new database with `--location`.
2. Run `wrangler d1 export <old> --remote --output dump.sql`.
3. Convert the export so that no statement is over D1's 100 KB limit. Write big logo values in
   40 KB pieces.
4. Run `wrangler d1 execute <new> --remote --file import.sql`.
5. Switch `wrangler.toml` to the new database and deploy.
6. Compare row counts and the logos between the two databases. Keep the old database until you are
   sure.
