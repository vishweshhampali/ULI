/**
 * Exporter: runs as the service owner's Google account, every hour.
 *   - emails pending alerts from the Worker to the owner
 *   - creates a Google Sheet for each new café (owned by us, shared read-only with the café owner)
 *   - once a day refreshes every café's Sheet from the Worker's database
 * The live stamping traffic never touches Apps Script.
 *
 * Script Properties:
 *   WORKER_URL       e.g. https://stamp-card.<you>.workers.dev
 *   SERVICE_SECRET   same value as the Worker secret SERVICE_SECRET (never commit)
 *   EXPORT_HOUR_UTC  hour of the daily refresh, default 21 (02:30 in India)
 *   SHEET_TIMEZONE   time zone for dates in the Sheets, default Asia/Kolkata
 *   ALERT_EMAIL      optional; alerts go to the script owner if not set
 *   MIGRATE_OWNERS   optional, for migrateToWorker: JSON {"friend-cafe": "owner@gmail.com"}
 */

var EXPORT_DEFAULT_HOUR_UTC = 21;

function exProps_() { return PropertiesService.getScriptProperties(); }

function workerCall_(method, path, body) {
  var p = exProps_();
  var base = (p.getProperty('WORKER_URL') || '').replace(/\/$/, '');
  if (!base || !p.getProperty('SERVICE_SECRET')) throw new Error('Set the Script Properties WORKER_URL and SERVICE_SECRET first.');
  var opts = {
    method: method,
    headers: { Authorization: 'Bearer ' + p.getProperty('SERVICE_SECRET') },
    muteHttpExceptions: true
  };
  if (body) { opts.contentType = 'application/json'; opts.payload = JSON.stringify(body); }
  var res = UrlFetchApp.fetch(base + path, opts);
  if (res.getResponseCode() !== 200) throw new Error('Worker ' + path + ' ' + res.getResponseCode() + ' ' + res.getContentText().slice(0, 200));
  return JSON.parse(res.getContentText());
}

function alertAddress_() {
  return exProps_().getProperty('ALERT_EMAIL') || Session.getEffectiveUser().getEmail();
}

/** Runs every hour (see setupExporter). */
function hourly() {
  sendAlerts_();
  var cafes = workerCall_('get', '/internal/cafes').cafes;
  var refreshAll = new Date().getUTCHours() === Number(exProps_().getProperty('EXPORT_HOUR_UTC') || EXPORT_DEFAULT_HOUR_UTC);
  cafes.forEach(function (cafe) {
    try {
      if (!cafe.sheetId && cafe.ownerEmail) createCafeSheet_(cafe);
      else if (cafe.sheetId && refreshAll) refreshCafeSheet_(cafe);
    } catch (e) {
      console.error('sheet for ' + cafe.id + ': ' + e);
    }
  });
}

function sendAlerts_() {
  var alerts = workerCall_('get', '/internal/alerts').alerts;
  if (!alerts.length) return;
  var to = alertAddress_();
  alerts.forEach(function (a) {
    MailApp.sendEmail(to, '[Stamp card] ' + a.subject, a.body + '\n\nYou get at most one email like this every 6 hours.');
  });
  workerCall_('post', '/internal/alerts/ack', { ids: alerts.map(function (a) { return a.id; }) });
}

function createCafeSheet_(cafe) {
  var ss = SpreadsheetApp.create('Stamp cards – ' + cafe.name);
  ss.setSpreadsheetTimeZone(exProps_().getProperty('SHEET_TIMEZONE') || 'Asia/Kolkata');
  ss.getSheets()[0].setName('Summary');
  ss.insertSheet('Cards');
  writeCafeSheet_(ss, cafe);
  // Read-only for the café owner. Google emails them the link.
  DriveApp.getFileById(ss.getId()).addViewer(cafe.ownerEmail);
  workerCall_('post', '/internal/sheet', { cafe: cafe.id, sheetId: ss.getId() });
}

function refreshCafeSheet_(cafe) {
  writeCafeSheet_(SpreadsheetApp.openById(cafe.sheetId), cafe);
}

/** Summary tab with totals, and a Cards tab with one row per card (short codes only). */
function writeCafeSheet_(ss, cafe) {
  var cards = workerCall_('get', '/internal/cards?cafe=' + encodeURIComponent(cafe.id)).cards;
  var passes = {};
  var stamps = 0, rewards = 0, inUse = 0;
  cards.forEach(function (c) {
    passes[c.pass] = true;
    stamps += c.count;
    if (c.redeemed) rewards++; else inUse++;
  });

  var summary = ss.getSheetByName('Summary');
  summary.clearContents();
  summary.getRange(1, 1, 8, 2).setValues([
    ['Café', cafe.name],
    ['Stamps for a reward', cafe.target],
    ['Customers (cards in Wallet)', Object.keys(passes).length],
    ['Cards collecting now', inUse],
    ['Stamps given (all time)', stamps],
    ['Rewards given (all time)', rewards],
    ['Updated', new Date()],
    ['', 'Updated once a day. Read only: your live cards are not changed by this Sheet.']
  ]);

  var sheet = ss.getSheetByName('Cards');
  sheet.clearContents();
  var rows = [['Card code', 'Customer', 'Stamps', 'Reward given', 'Last stamp']].concat(cards.map(function (c) {
    return [c.code, c.pass, c.count, c.redeemed ? 'Yes' : '', c.lastStampAt ? new Date(c.lastStampAt) : ''];
  }));
  sheet.getRange(1, 1, rows.length, 5).setValues(rows);
  sheet.setFrozenRows(1);
}

// ---------- run from the editor ----------

/** Creates the hourly trigger (run once). Safe to run again. */
function setupExporter() {
  ScriptApp.getProjectTriggers().forEach(function (t) {
    if (t.getHandlerFunction() === 'hourly') ScriptApp.deleteTrigger(t);
  });
  ScriptApp.newTrigger('hourly').timeBased().everyHours(1).create();
  workerCall_('get', '/internal/cafes'); // checks WORKER_URL and SERVICE_SECRET now
  Logger.log('Exporter set up: runs every hour. Alerts go to ' + alertAddress_() + '.');
}

/** Refreshes every café's Sheet now instead of waiting for the daily run. */
function refreshSheetsNow() {
  workerCall_('get', '/internal/cafes').cafes.forEach(function (cafe) {
    if (!cafe.sheetId && cafe.ownerEmail) createCafeSheet_(cafe);
    else if (cafe.sheetId) refreshCafeSheet_(cafe);
  });
  Logger.log('Sheets refreshed.');
}

/**
 * Removes a customer's card when they ask (see privacy.html). Set CAFE_ID and
 * REMOVE_CARD_CODE (the code under their QR, e.g. ABCD-EFGH), then run this.
 */
function removeCardNow() {
  var p = exProps_();
  var res = workerCall_('post', '/internal/remove', { cafe: (p.getProperty('CAFE_ID') || '').trim(), code: p.getProperty('REMOVE_CARD_CODE') });
  Logger.log('Removed ' + res.removed + ' row(s) for that card.');
}

/**
 * One-time move from the Apps Script Sheet to the Worker. Copies cafés (with their staff
 * secret hashes, so staff phones keep working) and every card (so passes keep working).
 * Safe to run again: anything already copied is skipped.
 */
function migrateToWorker() {
  var owners = JSON.parse(exProps_().getProperty('MIGRATE_OWNERS') || '{}');
  var all = JSON.parse(exProps_().getProperty('CAFES') || '{}');
  var cafes = Object.keys(all).map(function (id) {
    var c = all[id];
    return { id: c.id, name: c.name, target: c.target, secretHash: c.secretHash, ownerEmail: owners[id] ? String(owners[id]).toLowerCase() : null, createdAt: Date.now() };
  });
  var sheet = openCardsSheet_();
  var values = sheet.getLastRow() > 1 ? sheet.getRange(2, 1, sheet.getLastRow() - 1, 6).getValues() : [];
  var cards = values.filter(function (v) { return v[0]; }).map(function (v) {
    return {
      cardId: String(v[0]), cafeId: String(v[1]), passId: String(v[2]), count: Number(v[3]) || 0,
      redeemed: v[4] === true || v[4] === 'TRUE', lastStampAt: v[5] ? Date.parse(v[5]) : null
    };
  });
  var res = workerCall_('post', '/internal/import', { cafes: cafes, cards: cards });
  Logger.log('Copied ' + cafes.length + ' café(s) and ' + cards.length + ' card(s); ' + res.added + ' were new.');
  return res;
}
