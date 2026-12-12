# Switching on Apple Wallet (iPhone passes)

The code is live but switched off. iPhone passes turn on by themselves once all seven Apple settings below are set.
Until then, iPhones see "Apple Wallet cards are coming soon" on the join page.

Keep every downloaded or generated Apple file **outside this repository**, e.g. in `%USERPROFILE%\comeagain-apple\`.
Never commit them.

## 1. Join the Apple Developer Program (US$99 a year)
https://developer.apple.com/programs/enroll/ (an individual account is quickest).
When it's active, note your **Team ID**: developer.apple.com → Account → Membership details (10 characters).

## 2. Pass Type ID
Certificates, Identifiers & Profiles → Identifiers → **+** → **Pass Type IDs** →
description "Comeagain stamp card", identifier e.g. `pass.app.comeagain.stamp` (any reverse-domain name you like; it can't be changed later).

## 3. Pass signing certificate
In Git Bash, in your Apple folder:

```sh
openssl genpkey -algorithm RSA -pkeyopt rsa_keygen_bits:2048 -out pass.key
openssl req -new -key pass.key -out pass.csr -subj "/CN=Comeagain pass/emailAddress=you@example.com"
```

Identifiers → your Pass Type ID → **Create Certificate** → upload `pass.csr` → download `pass.cer`. Then:

```sh
openssl x509 -inform DER -in pass.cer -out pass.pem
```

`pass.key` must start with `-----BEGIN PRIVATE KEY-----`. If it says `BEGIN RSA PRIVATE KEY`, convert it:
`openssl pkcs8 -topk8 -nocrypt -in pass.key -out pass.key.p8 && mv pass.key.p8 pass.key`.

The certificate lasts about a year. Apple emails before it runs out: make a new one the same way and replace `APPLE_PASS_CERT`.
The key can stay the same.

## 4. Push key (for silent updates)
Certificates, Identifiers & Profiles → **Keys** → **+** → name "Comeagain push", tick **Apple Push Notifications service (APNs)**
(environment: Production, or Sandbox & Production) → download the `AuthKey_XXXXXXXXXX.p8` (only once!) and note its **Key ID**.

## 5. Put the settings into Cloudflare
Public IDs go in `worker/wrangler.toml` under `[vars]` (they appear in every pass anyway):

```toml
APPLE_PASS_TYPE_ID = "pass.app.comeagain.stamp"
APPLE_TEAM_ID = "ABCDE12345"
APPLE_APNS_KEY_ID = "XXXXXXXXXX"
```

Secrets, from the Apple folder (`npx wrangler` from `D:\ULI\worker`; nothing is written to the repo):

```sh
npx wrangler secret put APPLE_PASS_CERT < pass.pem
npx wrangler secret put APPLE_PASS_KEY < pass.key
npx wrangler secret put APPLE_APNS_KEY < AuthKey_XXXXXXXXXX.p8
node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))" | npx wrangler secret put APPLE_AUTH_SECRET
```

`APPLE_AUTH_SECRET` makes each pass's secret for Apple's web service. Don't change it later: passes already on iPhones would stop updating.

Then deploy: `cd worker && CI=1 npx wrangler deploy`. `cafeinfo` now answers `"apple": true`.

## 6. Test on an iPhone
1. Open a café's join page in Safari → **Add to Apple Wallet** → Add.
2. Stamp it from the stamp page. The pass should change within a few seconds, with no notification.
3. Fill the card: give the reward, and another time save it. Check the new QR code and the "Saved reward" line.
4. Change the café's colour in the dashboard, then stamp: the pass takes the new colour.
5. Remove the pass from Wallet: its registration is deleted (Workers Logs show `apple.unregister`).

If stamps don't reach the pass: Workers Logs → look for `google.POST.apns` steps and `wallet` alerts on the dashboard.
`403 InvalidProviderToken` = wrong Team ID / Key ID / key; `400 DeviceTokenNotForTopic` or `TopicDisallowed` = the Pass Type ID
doesn't match the certificate.

## 7. When it works: tell customers
Update the wording that still says "Google Wallet only": `web/index.html` (title, lead, FAQ "What about iPhones?"),
`web/help.html` ("What about iPhones?"), `web/terms.html` (supported phones), `web/counter.html` (poster: "Add to Google Wallet").
