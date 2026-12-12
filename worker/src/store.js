/**
 * D1 store. All SQL lives here. Every write that must not race is a single guarded
 * statement (or one batch, which D1 runs as a transaction), so no locks are needed.
 */

const toCard = (r) => r && ({
  cardId: r.card_id,
  cafeId: r.cafe_id,
  passId: r.pass_id,
  count: r.count,
  redeemed: !!r.redeemed,
  lastStampAt: r.last_stamp_at,
  wallet: r.wallet || 'google',
});

const toCafe = (r) => r && ({
  id: r.id,
  name: r.name,
  target: r.target,
  secretHash: r.secret_hash,
  ownerEmail: r.owner_email,
  reward: r.reward,
  color: r.color,
  logoVersion: r.logo_version || 0,
  saveMax: r.save_max ?? 3,
  saveDays: r.save_days ?? 30,
  createdAt: r.created_at,
});

// Every column except the logo bytes, which are only read by getLogo.
const CAFE_COLS = 'id, name, target, secret_hash, owner_email, reward, color, logo_version, save_max, save_days, created_at';

const SAVED_SQL = 'SELECT id, expires_at FROM saved_rewards WHERE pass_id = ? AND used_at IS NULL AND expires_at > ? ORDER BY expires_at, id';
const toSaved = (rows) => rows.map((r) => ({ id: r.id, expiresAt: r.expires_at }));

export function D1Store(db) {
  const one = (sql, ...args) => db.prepare(sql).bind(...args).first();
  const all = async (sql, ...args) => (await db.prepare(sql).bind(...args).all()).results;
  const run = (sql, ...args) => db.prepare(sql).bind(...args).run();

  return {
    // ---------- cafés ----------
    getCafe: async (id) => toCafe(await one(`SELECT ${CAFE_COLS} FROM cafes WHERE id = ?`, id)),
    /**
     * The café, if this session is live and belongs to its owner: one trip instead of two.
     * Pushes the session's expiry out to renewTo (at most once a day), like sessionEmail.
     */
    cafeOfSession: async (hash, cafeId, now, renewTo) => {
      const cols = CAFE_COLS.split(', ').map((c) => `c.${c}`).join(', ');
      const row = await one(`SELECT ${cols}, s.expires_at AS session_expires FROM sessions s JOIN cafes c ON c.owner_email = s.email
                             WHERE s.token_hash = ? AND s.expires_at > ? AND c.id = ?`, hash, now, cafeId);
      if (!row) return null;
      if (renewTo && renewTo - row.session_expires > 24 * 3600 * 1000) {
        await run('UPDATE sessions SET expires_at = ? WHERE token_hash = ?', renewTo, hash);
      }
      return toCafe(row);
    },
    allCafes: async () => (await all(`SELECT ${CAFE_COLS} FROM cafes ORDER BY created_at`)).map(toCafe),
    cafesByOwner: async (email) => (await all(`SELECT ${CAFE_COLS} FROM cafes WHERE owner_email = ? ORDER BY created_at`, email)).map(toCafe),
    insertCafe: (c) => run(
      'INSERT INTO cafes (id, name, target, secret_hash, owner_email, reward, color, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      c.id, c.name, c.target, c.secretHash, c.ownerEmail ?? null, c.reward ?? null, c.color ?? null, c.createdAt),
    deleteCafe: (id) => run('DELETE FROM cafes WHERE id = ?', id),
    /** Closes a café for good: its cards, then the café (with its logo). Returns how many cards went. */
    closeCafe: async (id) => {
      const [cards] = await db.batch([
        db.prepare('DELETE FROM cards WHERE cafe_id = ?').bind(id),
        db.prepare('DELETE FROM saved_rewards WHERE cafe_id = ?').bind(id),
        db.prepare('DELETE FROM apple_devices WHERE pass_id IN (SELECT pass_id FROM apple_passes WHERE cafe_id = ?)').bind(id),
        db.prepare('DELETE FROM apple_passes WHERE cafe_id = ?').bind(id),
        db.prepare('DELETE FROM cafes WHERE id = ?').bind(id),
      ]);
      return cards.meta.changes;
    },
    updateCafe: (id, f) => run(
      `UPDATE cafes SET name = COALESCE(?, name), target = COALESCE(?, target), secret_hash = COALESCE(?, secret_hash),
       reward = COALESCE(?, reward), color = COALESCE(?, color),
       save_max = COALESCE(?, save_max), save_days = COALESCE(?, save_days) WHERE id = ?`,
      f.name ?? null, f.target ?? null, f.secretHash ?? null, f.reward ?? null, f.color ?? null,
      f.saveMax ?? null, f.saveDays ?? null, id),
    /** Stores a new logo and returns its new version number. */
    setLogo: async (id, bytes) => (await one(
      'UPDATE cafes SET logo = ?, logo_version = logo_version + 1 WHERE id = ? RETURNING logo_version', bytes, id))?.logo_version,
    getLogo: async (id) => {
      const r = await one('SELECT logo FROM cafes WHERE id = ?', id);
      return r && r.logo ? new Uint8Array(r.logo) : null;
    },

    // ---------- cards ----------
    getCard: async (cardId) => toCard(await one('SELECT * FROM cards WHERE card_id = ?', cardId)),
    findByShort: async (cafeId, short) => (await all(
      'SELECT * FROM cards WHERE cafe_id = ? AND substr(card_id, 1, 8) = ? AND redeemed = 0', cafeId, short)).map(toCard),
    /**
     * A card (by full ID, or by short code within a café) and its pass's saved rewards, in one trip.
     * Returns { cards, saved }; more than one card means the short code is ambiguous.
     */
    cardWithSaved: async ({ cardId, short }, cafeId, now) => {
      const where = cardId ? 'card_id = ?' : 'cafe_id = ? AND substr(card_id, 1, 8) = ? AND redeemed = 0';
      const args = cardId ? [cardId] : [cafeId, short];
      const [cards, saved] = await db.batch([
        db.prepare(`SELECT * FROM cards WHERE ${where}`).bind(...args),
        db.prepare(`SELECT id, expires_at FROM saved_rewards WHERE pass_id IN (SELECT pass_id FROM cards WHERE ${where})
                    AND used_at IS NULL AND expires_at > ? ORDER BY expires_at, id`).bind(...args, now),
      ]);
      return { cards: cards.results.map(toCard), saved: toSaved(saved.results) };
    },
    cardsOfCafe: async (cafeId) => (await all('SELECT * FROM cards WHERE cafe_id = ? ORDER BY last_stamp_at DESC', cafeId)).map(toCard),
    insertCard: (c) => run(
      'INSERT INTO cards (card_id, cafe_id, pass_id, count, redeemed, last_stamp_at, wallet) VALUES (?, ?, ?, ?, ?, ?, ?)',
      c.cardId, c.cafeId, c.passId, c.count, c.redeemed ? 1 : 0, c.lastStampAt, c.wallet || 'google'),
    deleteCard: (cardId) => run('DELETE FROM cards WHERE card_id = ?', cardId),
    removePass: async (passId) => {
      const [cards] = await db.batch([
        db.prepare('DELETE FROM cards WHERE pass_id = ?').bind(passId),
        db.prepare('DELETE FROM saved_rewards WHERE pass_id = ?').bind(passId),
        db.prepare('DELETE FROM apple_devices WHERE pass_id = ?').bind(passId),
        db.prepare('DELETE FROM apple_passes WHERE pass_id = ?').bind(passId),
      ]);
      return cards.meta.changes;
    },

    // ---------- saved rewards ----------
    /** A pass's rewards that are saved, unused and not expired, soonest to expire first. */
    savedOfPass: async (passId, now) => toSaved(await all(SAVED_SQL, passId, now)),
    savedOfCafe: async (cafeId) => (await all(
      'SELECT card_id, saved_at, expires_at, used_at FROM saved_rewards WHERE cafe_id = ?', cafeId))
      .map((r) => ({ cardId: r.card_id, savedAt: r.saved_at, expiresAt: r.expires_at, usedAt: r.used_at })),
    /** Gives the saved reward that expires first. Returns the pass's rewards still saved, or null if none was used. */
    useSaved: async (passId, now) => {
      const [upd, saved] = await db.batch([
        db.prepare(`UPDATE saved_rewards SET used_at = ? WHERE used_at IS NULL AND id = (
           SELECT id FROM saved_rewards WHERE pass_id = ? AND used_at IS NULL AND expires_at > ? ORDER BY expires_at, id LIMIT 1)`)
          .bind(now, passId, now),
        db.prepare(SAVED_SQL).bind(passId, now),
      ]);
      return upd.meta.changes === 1 ? toSaved(saved.results) : null;
    },

    /** Adds a stamp only if nobody changed the card since it was read. Returns true if it did. */
    stampIf: async (card, newCount, now) => (await run(
      'UPDATE cards SET count = ?, last_stamp_at = ? WHERE card_id = ? AND count = ? AND redeemed = 0',
      newCount, now, card.cardId, card.count)).meta.changes === 1,

    /**
     * Fills the card (from its current count), marks it redeemed and adds the next card with the
     * carried stamps, all or nothing. Returns the pass's saved rewards afterwards if it did, or null
     * if it was refused because the card changed meanwhile.
     */
    completeAndCarry: async (old, fresh, target, now, save = null) => {
      const steps = [
        db.prepare('UPDATE cards SET count = ?, last_stamp_at = ?, redeemed = 1 WHERE card_id = ? AND count = ? AND redeemed = 0')
          .bind(target, now, old.cardId, old.count),
        // Only if the update above just happened: the old card is redeemed at `now` and its pass has no active card.
        db.prepare(`INSERT INTO cards (card_id, cafe_id, pass_id, count, redeemed, last_stamp_at, wallet)
                    SELECT ?, cafe_id, pass_id, ?, 0, ?, wallet FROM cards c WHERE card_id = ? AND redeemed = 1 AND last_stamp_at = ?
                      AND NOT EXISTS (SELECT 1 FROM cards a WHERE a.pass_id = c.pass_id AND a.redeemed = 0)`)
          .bind(fresh.cardId, fresh.count, fresh.lastStampAt, old.cardId, now),
      ];
      // Saved for later: the reward is kept, valid until save.expiresAt (only if the next card was just added).
      if (save) {
        steps.push(db.prepare(`INSERT INTO saved_rewards (cafe_id, pass_id, card_id, saved_at, expires_at)
                               SELECT cafe_id, pass_id, card_id, ?, ? FROM cards WHERE card_id = ?
                                 AND EXISTS (SELECT 1 FROM cards WHERE card_id = ?)`)
          .bind(now, save.expiresAt, old.cardId, fresh.cardId));
      }
      steps.push(db.prepare(SAVED_SQL).bind(old.passId, now));
      const res = await db.batch(steps);
      return res[1].meta.changes === 1 ? toSaved(res[res.length - 1].results) : null;
    },

    /** Marks a full card redeemed and adds the fresh card, all or nothing. Returns the pass's saved rewards if it did, else null. */
    redeemSwap: async (old, fresh, target, now) => {
      const [ins, , saved] = await db.batch([
        db.prepare(`INSERT INTO cards (card_id, cafe_id, pass_id, count, redeemed, last_stamp_at, wallet)
                    SELECT ?, cafe_id, pass_id, 0, 0, ?, wallet FROM cards WHERE card_id = ? AND redeemed = 0 AND count >= ?`)
          .bind(fresh.cardId, fresh.lastStampAt, old.cardId, target),
        db.prepare('UPDATE cards SET redeemed = 1 WHERE card_id = ? AND redeemed = 0 AND EXISTS (SELECT 1 FROM cards WHERE card_id = ?)')
          .bind(old.cardId, fresh.cardId),
        db.prepare(SAVED_SQL).bind(old.passId, now),
      ]);
      return ins.meta.changes === 1 ? toSaved(saved.results) : null;
    },

    // ---------- safe retries ----------
    /** Claims a request ID. Returns {state:'new'} | {state:'running'} | {state:'done', answer}. */
    claimRequest: async (key, now) => {
      const res = await run('INSERT INTO requests (key, answer, created_at) VALUES (?, NULL, ?) ON CONFLICT(key) DO NOTHING', key, now);
      if (res.meta.changes === 1) return { state: 'new' };
      const row = await one('SELECT answer FROM requests WHERE key = ?', key);
      return row && row.answer ? { state: 'done', answer: JSON.parse(row.answer) } : { state: 'running' };
    },
    finishRequest: (key, answer) => run('UPDATE requests SET answer = ? WHERE key = ?', JSON.stringify(answer), key),
    dropRequest: (key) => run('DELETE FROM requests WHERE key = ? AND answer IS NULL', key),

    // ---------- owner sessions ----------
    createSession: (hash, email, now, expiresAt) => run(
      'INSERT INTO sessions (token_hash, email, created_at, expires_at) VALUES (?, ?, ?, ?)', hash, email, now, expiresAt),
    /** The session's email, or null if unknown or expired. Pushes the expiry out to renewTo (at most once a day). */
    sessionEmail: async (hash, now, renewTo) => {
      const row = await one('SELECT email, expires_at FROM sessions WHERE token_hash = ? AND expires_at > ?', hash, now);
      if (!row) return null;
      if (renewTo && renewTo - row.expires_at > 24 * 3600 * 1000) {
        await run('UPDATE sessions SET expires_at = ? WHERE token_hash = ?', renewTo, hash);
      }
      return row.email;
    },
    deleteSession: (hash) => run('DELETE FROM sessions WHERE token_hash = ?', hash),
    deleteSessionsOf: async (email) => (await run('DELETE FROM sessions WHERE email = ?', email)).meta.changes,

    // ---------- counters and alerts ----------
    bump: async (key, expiresAt) => (await one(
      `INSERT INTO counters (key, n, expires_at) VALUES (?, 1, ?)
       ON CONFLICT(key) DO UPDATE SET n = n + 1 RETURNING n`, key, expiresAt)).n,
    /** Queues an alert unless one of the same kind was queued within `quietMs`. */
    addAlert: async (kind, subject, body, now, quietMs) => {
      const recent = await one('SELECT 1 AS x FROM alerts WHERE kind = ? AND created_at > ?', kind, now - quietMs);
      if (recent) return false;
      await run('INSERT INTO alerts (kind, subject, body, created_at) VALUES (?, ?, ?, ?)', kind, subject, body, now);
      return true;
    },
    recentAlerts: (since) => all('SELECT kind, subject, body, created_at AS createdAt FROM alerts WHERE created_at > ? ORDER BY id DESC LIMIT 50', since),

    // ---------- Apple Wallet (iPhone passes) ----------
    addApplePass: (passId, cafeId, now) => run(
      'INSERT INTO apple_passes (pass_id, cafe_id, updated_at) VALUES (?, ?, ?) ON CONFLICT(pass_id) DO NOTHING', passId, cafeId, now),
    deleteApplePass: (passId) => run('DELETE FROM apple_passes WHERE pass_id = ?', passId),
    /** Marks the pass changed and returns the push tokens of the devices that hold it (one round trip). */
    touchApplePass: async (passId, now) => {
      const [, rows] = await db.batch([
        db.prepare('UPDATE apple_passes SET updated_at = MAX(updated_at + 1, ?) WHERE pass_id = ?').bind(now, passId),
        db.prepare('SELECT push_token FROM apple_devices WHERE pass_id = ?').bind(passId),
      ]);
      return (rows.results || []).map((r) => r.push_token);
    },
    /** A café's design changed: all its iPhone passes count as changed. */
    touchApplePassesOfCafe: (cafeId, now) => run('UPDATE apple_passes SET updated_at = MAX(updated_at + 1, ?) WHERE cafe_id = ?', now, cafeId),
    /** What an iPhone pass shows right now: its active card and when the pass last changed. */
    applePass: async (passId) => {
      const r = await one(`SELECT a.updated_at AS pass_updated_at, c.* FROM apple_passes a
                           JOIN cards c ON c.pass_id = a.pass_id AND c.redeemed = 0 WHERE a.pass_id = ?`, passId);
      return r && { card: toCard(r), updatedAt: r.pass_updated_at };
    },
    /** Returns 'new' or 'existing'; null if there is no such pass. */
    registerAppleDevice: async (deviceId, passId, pushToken, now) => {
      const [ins] = await db.batch([
        db.prepare(`INSERT INTO apple_devices (device_id, pass_id, push_token, created_at)
                    SELECT ?, pass_id, ?, ? FROM apple_passes WHERE pass_id = ? ON CONFLICT(device_id, pass_id) DO NOTHING`)
          .bind(deviceId, pushToken, now, passId),
        db.prepare('UPDATE apple_devices SET push_token = ? WHERE device_id = ? AND pass_id = ?').bind(pushToken, deviceId, passId),
      ]);
      if (ins.meta.changes === 1) return 'new';
      return (await one('SELECT 1 AS x FROM apple_devices WHERE device_id = ? AND pass_id = ?', deviceId, passId)) ? 'existing' : null;
    },
    unregisterAppleDevice: async (deviceId, passId) => (await run(
      'DELETE FROM apple_devices WHERE device_id = ? AND pass_id = ?', deviceId, passId)).meta.changes,
    /** Passes on this device that changed after `since` (ms), with the newest change time. */
    applePassesUpdatedSince: (deviceId, since) => all(`SELECT a.pass_id AS passId, a.updated_at AS updatedAt
      FROM apple_devices d JOIN apple_passes a ON a.pass_id = d.pass_id WHERE d.device_id = ? AND a.updated_at > ?`, deviceId, since),
    /** Apple said this push token is no longer valid. */
    dropApplePushToken: (pushToken) => run('DELETE FROM apple_devices WHERE push_token = ?', pushToken),

    // ---------- housekeeping (hourly) ----------
    cleanup: async (now) => {
      await run('DELETE FROM requests WHERE created_at < ?', now - 10 * 60 * 1000);
      await run('DELETE FROM counters WHERE expires_at < ?', now);
      await run('DELETE FROM alerts WHERE created_at < ?', now - 30 * 24 * 3600 * 1000);
      await run('DELETE FROM sessions WHERE expires_at < ?', now);
    },
  };
}
