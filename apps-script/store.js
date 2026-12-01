/**
 * Google Sheet card store. One row per card, these columns and nothing else:
 *   card_id | cafe_id | pass_id | count | redeemed | last_stamp_at
 * No names, emails, phone numbers, device IDs, IP addresses or visit history.
 * Rows are kept (no automatic deletion): a redeemed row keeps its count and last stamp
 * time, so the rows sharing a pass_id are that card's whole history.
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
    },
    /** Deletes every row of one wallet pass (its current card and finished ones). Returns how many. */
    removePass: function (passId) {
      var rows = sheet.getRange(2, 3, Math.max(sheet.getLastRow() - 1, 1), 1)
        .createTextFinder(passId).matchEntireCell(true).findAll()
        .map(function (r) { return r.getRow(); })
        .sort(function (a, b) { return b - a; }); // bottom up, so row numbers stay valid
      rows.forEach(function (r) { sheet.deleteRow(r); });
      return rows.length;
    }
  };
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
