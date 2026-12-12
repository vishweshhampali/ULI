# Deploying the Phase 1 and 2 build (developer notes)

> **Historical.** The Apps Script version was retired; its code (`apps-script/`) was removed on 2026-12-12. The live backend is the Cloudflare Worker (`docs/deploy-worker.md`).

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
5. `npm run push`. This replaces the spike's `Code.gs` with `core`, `store`, `wallet` and `Code`.

**Option B: by hand.** In the editor, delete `Code.gs`. Create the script files `core`, `store`, `wallet` and
`Code`, and paste in the matching `apps-script/*.js` file. Replace `appsscript.json`.

## 2. Script Properties
Keep `ISSUER_ID` and `SA_KEY_JSON`. Delete `SPIKE_SECRET` and `SPIKE_COUNT`. Add:
- `LOGO_URL` = `https://vishweshhampali.github.io/ULI/web/assets/logo.png`
- `PAGES_BASE` = `https://vishweshhampali.github.io/ULI/web` (also used for the stamp-grid pictures)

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

## 6. Remove a card (when a customer asks)
Set the Script Properties `CAFE_ID` and `REMOVE_CARD_CODE` (the code under their QR, e.g. `ABCD-EFGH`),
then run `removeCard` in the editor. Its rows are deleted and the pass stops working.

## 7. Alerts
Alerts go to the script owner's Gmail. To send them elsewhere, set `ALERT_EMAIL`. To change when the
"unusual number of new cards" alert fires, set `ALERT_JOINS_PER_HOUR` (default 100).
After pushing, run `testAlert` once in the editor: it asks for the email permission and sends a test.
