/**
 * One-time move of cafés and cards from this Apps Script Sheet to the Cloudflare Worker.
 * After it has run and the pages point at the Worker, Apps Script is no longer used.
 *
 * Script Properties:
 *   WORKER_URL       e.g. https://stamp-card.<you>.workers.dev
 *   SERVICE_SECRET   same value as the Worker secret SERVICE_SECRET (never commit)
 *   MIGRATE_OWNERS   optional JSON {"friend-cafe": "owner@gmail.com"}: lets that Google account
 *                    manage the café on start.html
 */

function workerCall_(method, path, body) {
  var p = PropertiesService.getScriptProperties();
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

/**
 * One-time move from the Apps Script Sheet to the Worker. Copies cafés (with their staff
 * secret hashes, so staff phones keep working) and every card (so passes keep working).
 * Safe to run again: anything already copied is skipped.
 */
function migrateToWorker() {
  var p0 = PropertiesService.getScriptProperties();
  if (!p0.getProperty('WORKER_URL') || !p0.getProperty('SERVICE_SECRET')) throw new Error('Set the Script Properties WORKER_URL and SERVICE_SECRET first.');
  var owners = JSON.parse(PropertiesService.getScriptProperties().getProperty('MIGRATE_OWNERS') || '{}');
  var all = JSON.parse(PropertiesService.getScriptProperties().getProperty('CAFES') || '{}');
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
