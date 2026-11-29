/**
 * Google Sheet card store. One row per card, these columns and nothing else:
 *   card_id | cafe_id | pass_id | count | redeemed | last_stamp_at
 * No names, emails, phone numbers, IP addresses or visit history.
 * The only device data is in the apple_devices tab (see DeviceStore), for iPhone pass updates.
 */

var STORE_COLS = ['card_id', 'cafe_id', 'pass_id', 'count', 'redeemed', 'last_stamp_at'];

function SheetStore(sheet) {
  function toCard(values, row) {
    return {
      cardId: String(values[0]),
      cafeId: String(values[1]),
      passId: String(values[2]),
      count: Number(values[3]) || 0,
      redeemed: values[4] === true || values[4] === 'TRUE',
      lastStampAt: values[5] ? Date.parse(values[5]) : null,
      _row: row
    };
  }
  function toValues(card) {
    return [card.cardId, card.cafeId, card.passId, card.count, card.redeemed,
      card.lastStampAt ? new Date(card.lastStampAt).toISOString() : ''];
  }
  function readRow(row) {
    return toCard(sheet.getRange(row, 1, 1, STORE_COLS.length).getValues()[0], row);
  }
  function idColumn() {
    return sheet.getRange(2, 1, Math.max(sheet.getLastRow() - 1, 1), 1);
  }
  function rowOf(cardId) {
    var hit = idColumn().createTextFinder(cardId).matchEntireCell(true).findNext();
    return hit ? hit.getRow() : null;
  }

  return {
    get: function (cardId) {
      var row = rowOf(cardId);
      return row ? readRow(row) : null;
    },
    getByPass: function (passId) {
      var hit = sheet.getRange(2, 3, Math.max(sheet.getLastRow() - 1, 1), 1)
        .createTextFinder(passId).matchEntireCell(true).findNext();
      return hit ? readRow(hit.getRow()) : null;
    },
    findByShort: function (cafeId, short) {
      return idColumn().createTextFinder('^' + short).useRegularExpression(true).findAll()
        .map(function (r) { return readRow(r.getRow()); })
        .filter(function (c) { return c.cafeId === cafeId; });
    },
    insert: function (card) {
      sheet.appendRow(toValues(card));
    },
    save: function (card) {
      var row = card._row || rowOf(card.cardId);
      sheet.getRange(row, 1, 1, STORE_COLS.length).setValues([toValues(card)]);
    },
    remove: function (card) {
      var row = rowOf(card.cardId);
      if (row) sheet.deleteRow(row);
    }
  };
}

/**
 * Apple Wallet registrations: device_id | push_token | pass_id. Apple needs them to tell an
 * iPhone that its pass changed. A row is deleted when the customer removes the pass.
 * shortcut: reads the whole tab per call; fine for a few thousand iPhone passes, use TextFinder past that.
 */
var DEVICE_COLS = ['device_id', 'push_token', 'pass_id'];

function DeviceStore(sheet) {
  function all() {
    var n = sheet.getLastRow() - 1;
    return n > 0 ? sheet.getRange(2, 1, n, DEVICE_COLS.length).getValues() : [];
  }
  return {
    /** Returns true if this phone was not registered for this pass yet. */
    add: function (device, token, passId) {
      var rows = all();
      for (var i = 0; i < rows.length; i++) {
        if (rows[i][0] === device && rows[i][2] === passId) {
          if (rows[i][1] !== token) sheet.getRange(i + 2, 2).setValues([[token]]);
          return false;
        }
      }
      sheet.appendRow([device, token, passId]);
      return true;
    },
    remove: function (device, passId) {
      var rows = all();
      for (var i = rows.length - 1; i >= 0; i--) {
        if (rows[i][0] === device && rows[i][2] === passId) sheet.deleteRow(i + 2);
      }
    },
    passIdsFor: function (device) {
      return all().filter(function (r) { return r[0] === device; }).map(function (r) { return r[2]; });
    },
    tokensFor: function (passId) {
      return all().filter(function (r) { return r[2] === passId; }).map(function (r) { return r[1]; });
    }
  };
}

function openDevicesSheet_(ss) {
  var sheet = ss.getSheetByName('apple_devices');
  if (!sheet) {
    sheet = ss.insertSheet('apple_devices');
    sheet.getRange(1, 1, 1, DEVICE_COLS.length).setValues([DEVICE_COLS]);
    sheet.setFrozenRows(1);
    sheet.getRange('A:C').setNumberFormat('@');
  }
  return sheet;
}

/** Create the spreadsheet on first run and remember its ID. */
function openCardsSheet_() {
  var props = PropertiesService.getScriptProperties();
  var id = props.getProperty('SHEET_ID');
  var ss;
  if (id) {
    ss = SpreadsheetApp.openById(id);
  } else {
    ss = SpreadsheetApp.create('Stamp cards (do not edit by hand)');
    props.setProperty('SHEET_ID', ss.getId());
  }
  var sheet = ss.getSheetByName('cards');
  if (!sheet) {
    sheet = ss.getSheets()[0];
    sheet.setName('cards');
    sheet.getRange(1, 1, 1, STORE_COLS.length).setValues([STORE_COLS]);
    sheet.setFrozenRows(1);
    // Plain text, so Sheets never turns IDs or timestamps into numbers or dates.
    sheet.getRange('A:C').setNumberFormat('@');
    sheet.getRange('F:F').setNumberFormat('@');
  }
  return sheet;
}
