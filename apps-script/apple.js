/**
 * AppleWalletProvider: same interface as GoogleWalletProvider (wallet.js), for iPhone cards.
 * The pass itself is built, signed and served by the Cloud Run service in apple/, because
 * Apps Script cannot serve binary files or send Apple's HTTP/2 push messages.
 *
 * Config (Script Properties): APPLE_BASE (the Cloud Run URL), APPLE_SERVICE_SECRET.
 */
function AppleWalletProvider(config) {
  var base = (config.baseUrl || '').replace(/\/$/, '');

  // Ask the service to tell every phone holding this pass to fetch it again.
  function notify(card) {
    var tokens = config.devices.tokensFor(card.passId);
    if (!tokens.length) return; // not added to a phone yet
    var res = UrlFetchApp.fetch(base + '/internal/notify', {
      method: 'post',
      contentType: 'application/json',
      headers: { Authorization: 'Bearer ' + config.secret },
      payload: JSON.stringify({ pushTokens: tokens }),
      muteHttpExceptions: true
    });
    if (res.getResponseCode() !== 200) throw new Error('apple notify ' + res.getResponseCode());
  }

  return {
    createSaveLink: function (card) {
      if (!base) throw new Error('APPLE_BASE is not set');
      return base + '/v1/download/' + card.passId;
    },
    updateCount: notify,
    markRedeemed: function (oldCard, newCard) { notify(newCard); }
  };
}
