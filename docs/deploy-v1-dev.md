# Deploying the Phase 1 and 2 build (developer notes)

This reuses the Apps Script project from the spike. Its `ISSUER_ID` and `SA_KEY_JSON`
properties carry over, and the `/exec` URL stays the same if you update the existing deployment.
The full guide for non-developers comes in Phase 4.

## 1. Push the code

**Option A: clasp (recommended)**
1. Turn on the Apps Script API once: <https://script.google.com/home/usersettings>.
2. In this folder run `! npx clasp login` (opens a browser).
3. In the Apps Script editor, go to **Project Settings** and copy the **Script ID**.
4. Create `.clasp.json` (git ignores it):
   ```json
   { "scriptId": "<SCRIPT ID>", "rootDir": "apps-script" }
   ```
5. `npm run push`. This replaces the spike's `Code.gs` with `core`, `store`, `wallet`, `apple` and `Code`.

**Option B: by hand.** In the editor, delete `Code.gs`. Create the script files `core`, `store`, `wallet`, `apple` and
`Code`, and paste in the matching `apps-script/*.js` file. Replace `appsscript.json`.

## 2. Script Properties
Keep `ISSUER_ID` and `SA_KEY_JSON`. Delete `SPIKE_SECRET` and `SPIKE_COUNT`. Add:
- `LOGO_URL` = `https://vishweshhampali.github.io/ULI/web/assets/logo.png`
- `PAGES_BASE` = `https://vishweshhampali.github.io/ULI/web`

## 3. Add a café
1. Add the Script Properties `CAFE_ID` (for example `test-cafe`), `CAFE_NAME`, and optionally `CAFE_TARGET`. They are kept, and running `addCafe` again is safe.
2. In the editor, select `addCafe` and run it. Approve the new Sheets permission.
   On the first run it creates the spreadsheet "Stamp cards (do not edit by hand)".
3. The log prints the counter QR page link and the **staff link**. The staff link contains the
   café secret: open it once on each staff phone, then don't share it anywhere else.

## 4. Deploy a new version
**Deploy → Manage deployments**, then click the pencil on the existing web app, set **Version: New version**, and click **Deploy**.
The `/exec` URL stays the same, and it's already in `web/api.js`.

## 5. Try it
1. Open the counter page link on a laptop and scan the QR code with your phone.
2. Tap **Add to Google Wallet** and save the pass.
3. On a staff phone, open the staff link, scan the pass and confirm. Time it.
4. Stamp up to the target, redeem, and check the pass shows a new code and 0/target.
5. Try to stamp a screenshot of the old pass. It should say "already redeemed".

## 6. Apple Wallet (iPhone) service on Cloud Run
iPhone passes are signed and kept up to date by the small Node service in `apple/`. Apps Script
stays the only place cards are stored.

1. **Certificates** (from the Pass Type ID certificate you exported as `pass.p12`, and Apple's
   WWDR G4 certificate `AppleWWDRCAG4.cer` from <https://www.apple.com/certificateauthority/>):
   ```sh
   openssl pkcs12 -legacy -in pass.p12 -clcerts -nokeys -out signerCert.pem
   openssl pkcs12 -legacy -in pass.p12 -nocerts -noenc -out signerKey.pem   # Secret Manager protects it
   openssl x509 -inform der -in AppleWWDRCAG4.cer -out wwdr.pem
   ```
2. **Secrets** (pick one long random `SERVICE_SECRET`, e.g. `openssl rand -hex 32`):
   ```sh
   gcloud secrets create signer-cert --data-file=signerCert.pem
   gcloud secrets create signer-key --data-file=signerKey.pem
   gcloud secrets create wwdr-cert --data-file=wwdr.pem
   printf %s '<SERVICE_SECRET>' | gcloud secrets create apple-service-secret --data-file=-
   ```
   Never change `SERVICE_SECRET` once passes are out: each pass carries a token derived from it,
   and with a new secret every iPhone pass stops updating for good.
   Give the Cloud Run service account the **Secret Manager Secret Accessor** role. Delete the local
   `.pem` and `.p12` files afterwards; never commit them.
3. **Deploy** (from the repo root). The first deploy prints the service URL; deploy again with
   `PUBLIC_URL` set to it:
   ```sh
   gcloud run deploy stamp-apple --source apple --region europe-west1 --allow-unauthenticated \
     --set-env-vars PASS_TYPE_ID=pass.<your id>,TEAM_ID=<team id>,PUBLIC_URL=https://<service>.run.app,APPS_SCRIPT_URL=<the /exec URL from web/api.js>,LOGO_URL=https://vishweshhampali.github.io/ULI/web/assets/logo.png \
     --set-secrets SIGNER_CERT=signer-cert:latest,SIGNER_KEY=signer-key:latest,WWDR_CERT=wwdr-cert:latest,SERVICE_SECRET=apple-service-secret:latest
   ```
4. **Turn off the request log** for this service. Cloud Run logs each request's IP address and path,
   and the paths contain Apple device IDs, which we promise not to keep:
   ```sh
   gcloud logging sinks update _Default --add-exclusion=name=stamp-apple-requests,filter='resource.type="cloud_run_revision" AND resource.labels.service_name="stamp-apple" AND log_id("run.googleapis.com/requests")'
   ```
5. **Script Properties:** `APPLE_BASE` = the service URL, `APPLE_SERVICE_SECRET` = the same
   `SERVICE_SECRET`. Then deploy a new Apps Script version (step 4).
6. **Try it on an iPhone:** open the counter link, tap **Add to Apple Wallet**, add the pass, stamp it,
   and check the count changes on the pass within a minute.

Tests: `npm run test:apple` (needs `openssl` on the PATH to check the signature).
