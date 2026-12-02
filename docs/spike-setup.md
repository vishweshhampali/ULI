# Phase 0 spike: setup steps for the human

These steps need your Google account, so Claude Code cannot do them for you.
Allow about 30 to 60 minutes. Keep everything in **test (demo) mode**.

## 1. Google Cloud project and service account
1. Go to <https://console.cloud.google.com/>, create a project (for example `stamp-card-spike`).
2. **APIs & Services > Library**: enable **Google Wallet API**.
3. **IAM & Admin > Service Accounts > Create**: name it `wallet-issuer`. No roles needed.
4. Open it, **Keys > Add key > JSON**. A file downloads.
   **Do not put this file in the project folder or in git.** Keep it in a safe place and delete it after step 4.

## 2. Wallet issuer account
1. Go to <https://pay.google.com/business/console>. There is no "Create issuer account" button:
   the issuer account is created when you start your first pass.
   - If asked, fill in the business profile (name and country are enough for testing).
   - Find the **Google Wallet API** card (or **Google Wallet API** in the left menu) and click
     **Create a pass**, then **Build your first pass**, and accept the Google Wallet API Terms of Service.
   - You land on the Google Wallet API dashboard. The account is in demo mode; that is what we want.
   - You don't need to finish designing a pass in the console. Our script creates its own.
2. Copy the **Issuer ID** (a long number shown on the Google Wallet API dashboard).
3. **Users**: invite the service account's email (`wallet-issuer@…iam.gserviceaccount.com`) as **Developer**.
4. In demo mode only test users can save passes: add the Google account on your test phone under test users if the console asks for it.

## 3. Apps Script
1. Go to <https://script.google.com/>, **New project**, name it `stamp-card-spike`.
2. Replace `Code.gs` with `spike/apps-script/Code.gs`.
3. **Project Settings**: tick "Show appsscript.json", then replace it with `spike/apps-script/appsscript.json`.
4. **Project Settings > Script Properties**, add:
   - `ISSUER_ID`: the number from step 2
   - `SA_KEY_JSON`: open the key file in a text editor, copy **all** of it, paste as the value
   - `SPIKE_SECRET`: a long random string (for example from a password manager)
5. In the editor choose `setupSpike` and press **Run**. Approve the permission prompt.
   The log prints `class: 200` and `object: 200`, then a save link.
6. **Deploy > New deployment > Web app**, execute as **Me**, access **Anyone**. Copy the `/exec` URL.

## 4. Spike page on GitHub Pages
1. Create a GitHub repo, copy `spike/index.html` into it, enable **Settings > Pages** for the main branch.
2. On the test phone open `https://<you>.github.io/<repo>/index.html#s=<SPIKE_SECRET>`.
3. Paste the `/exec` URL into the field.

## 5. Measure (write results into `docs/spike-results.md`)
1. **Add the pass**: tap *Get save link*, add to Google Wallet. Leave Wallet open on the pass.
2. **Update latency**: use a second device (laptop) running the spike page, or the editor's
   `timeBumpsFromEditor`. Tap *Stamp now*, start a stopwatch, stop it when the phone shows the new count.
   Repeat 5 times with the Wallet app **open**, and 5 times with the phone **locked**, then check the pass.
3. **Silent?** With the phone locked, note whether any notification appears after a stamp.
4. **Round trip**: leave the script idle for 15+ minutes, then tap *Ping ×5*. Ping #1 is cold, the rest warm.
   Do *Stamp now* a few times and record the `stamp` total and the server's `patchMs`.
5. **Camera**: tap *Start scanner* on an Android phone and, if you have one, an iPhone in Safari.
   Scan the pass barcode on another phone. Note whether it scans and how long it takes.
