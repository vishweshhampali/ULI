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
  plan: r.plan || 'basic',
  trialEndsAt: r.trial_ends_at ?? null,
  paidUntil: r.paid_until ?? null,
  basicSince: r.basic_since ?? null,
  tapEnabled: !!r.tap_enabled,
  tapVersion: r.tap_version ?? 1,
});

const toCustomer = (r) => r && ({
  passId: r.pass_id,
  cafeId: r.cafe_id,
  visits: !!r.visits_ok,
  marketing: !!r.marketing_ok,
  name: r.name,
  email: r.email,
  birthday: r.birthday,
  consentAt: r.consent_at,
  consentVersion: r.consent_version,
  updatedAt: r.updated_at,
});

const TRIAL_MS = 30 * 24 * 3600 * 1000;
const DAY = 24 * 3600 * 1000;

// Every column except the logo bytes, which are only read by getLogo.
const CAFE_COLS = 'id, name, target, secret_hash, owner_email, reward, color, logo_version, save_max, save_days, created_at, plan, trial_ends_at, paid_until, basic_since, tap_enabled, tap_version';

const SAVED_SQL = 'SELECT id, expires_at FROM saved_rewards WHERE pass_id = ? AND used_at IS NULL AND expires_at > ? ORDER BY expires_at, id';
const toSaved = (rows) => rows.map((r) => ({ id: r.id, expiresAt: r.expires_at }));

export function D1Store(db) {
  /** A visit row, written only if the card now has this count and stamp time (i.e. the write just before it happened). */
  const visitIf = (v, cardId, count, at) => db.prepare(
    `INSERT INTO visits (cafe_id, pass_id, at, stamps) SELECT ?, ?, ?, ? WHERE EXISTS
       (SELECT 1 FROM cards WHERE card_id = ? AND count = ? AND last_stamp_at = ?)`)
    .bind(v.cafeId, v.passId, v.at, v.stamps, cardId, count, at);
  /** Tap to stamp: the pass's waiting request is done, only if the card now has this count and stamp time. */
  const tapDoneIf = (passId, cardId, count, at) => db.prepare(
    `DELETE FROM tap_requests WHERE pass_id = ? AND EXISTS
       (SELECT 1 FROM cards WHERE card_id = ? AND count = ? AND last_stamp_at = ?)`)
    .bind(passId, cardId, count, at);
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
      `INSERT INTO cafes (id, name, target, secret_hash, owner_email, reward, color, created_at, plan, trial_ends_at, paid_until)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      c.id, c.name, c.target, c.secretHash, c.ownerEmail ?? null, c.reward ?? null, c.color ?? null, c.createdAt,
      c.plan || 'basic', c.trialEndsAt ?? c.createdAt + TRIAL_MS, c.paidUntil ?? null),
    /** Plan changes: plan ('basic'|'premium') and/or paidUntil (ms, or null to clear). Leaving Premium starts the 30-day clock for its data. */
    setPlan: (id, { plan, paidUntil }, now) => run(
      `UPDATE cafes SET
         basic_since = CASE WHEN ?1 = 'basic' AND plan = 'premium' THEN ?3 WHEN ?1 = 'premium' THEN NULL ELSE basic_since END,
         plan = COALESCE(?1, plan),
         paid_until = CASE WHEN ?2 = 1 THEN ?4 ELSE paid_until END
       WHERE id = ?5`,
      plan ?? null, paidUntil !== undefined ? 1 : 0, now, paidUntil ?? null, id),
    deleteCafe: (id) => run('DELETE FROM cafes WHERE id = ?', id),
    /** Closes a café for good: its cards, then the café (with its logo). Returns how many cards went. */
    closeCafe: async (id) => {
      const [cards] = await db.batch([
        db.prepare('DELETE FROM cards WHERE cafe_id = ?').bind(id),
        db.prepare('DELETE FROM saved_rewards WHERE cafe_id = ?').bind(id),
        db.prepare('DELETE FROM apple_devices WHERE pass_id IN (SELECT pass_id FROM apple_passes WHERE cafe_id = ?)').bind(id),
        db.prepare('DELETE FROM apple_passes WHERE cafe_id = ?').bind(id),
        db.prepare('DELETE FROM customers WHERE cafe_id = ?').bind(id),
        db.prepare('DELETE FROM visits WHERE cafe_id = ?').bind(id),
        db.prepare('DELETE FROM message_queue WHERE message_id IN (SELECT id FROM messages WHERE cafe_id = ?)').bind(id),
        db.prepare('DELETE FROM messages WHERE cafe_id = ?').bind(id),
        db.prepare('DELETE FROM tap_requests WHERE cafe_id = ?').bind(id),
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
      const [cards, saved, cust] = await db.batch([
        db.prepare(`SELECT * FROM cards WHERE ${where}`).bind(...args),
        db.prepare(`SELECT id, expires_at FROM saved_rewards WHERE pass_id IN (SELECT pass_id FROM cards WHERE ${where})
                    AND used_at IS NULL AND expires_at > ? ORDER BY expires_at, id`).bind(...args, now),
        // Premium: whether this card's customer opted in (decides visit records and the "Your details" link).
        db.prepare(`SELECT visits_ok FROM customers WHERE pass_id IN (SELECT pass_id FROM cards WHERE ${where})`).bind(...args),
      ]);
      const c = cust.results[0];
      return { cards: cards.results.map(toCard), saved: toSaved(saved.results), customer: c ? { visits: !!c.visits_ok } : null };
    },
    cardsOfPass: async (passId) => (await all('SELECT * FROM cards WHERE pass_id = ? ORDER BY last_stamp_at DESC', passId)).map(toCard),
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
        db.prepare('DELETE FROM customers WHERE pass_id = ?').bind(passId),
        db.prepare('DELETE FROM visits WHERE pass_id = ?').bind(passId),
        db.prepare('DELETE FROM message_queue WHERE pass_id = ?').bind(passId),
        db.prepare('DELETE FROM tap_requests WHERE pass_id = ?').bind(passId),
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
    useSaved: async (passId, now, visit = null) => {
      const steps = [
        db.prepare(`UPDATE saved_rewards SET used_at = ? WHERE used_at IS NULL AND id = (
           SELECT id FROM saved_rewards WHERE pass_id = ? AND used_at IS NULL AND expires_at > ? ORDER BY expires_at, id LIMIT 1)`)
          .bind(now, passId, now),
        db.prepare(SAVED_SQL).bind(passId, now),
      ];
      if (visit) {
        steps.push(db.prepare(`INSERT INTO visits (cafe_id, pass_id, at, stamps) SELECT ?, ?, ?, ?
                               WHERE EXISTS (SELECT 1 FROM saved_rewards WHERE pass_id = ? AND used_at = ?)`)
          .bind(visit.cafeId, visit.passId, visit.at, visit.stamps, passId, now));
      }
      const [upd, saved] = await db.batch(steps);
      return upd.meta.changes === 1 ? toSaved(saved.results) : null;
    },

    /** Adds a stamp only if nobody changed the card since it was read. Returns true if it did. */
    /**
     * Undo: takes stamps back off a card if it still holds the count staff saw. The interval guard is
     * released so the right number can be stamped straight away, and the pass's latest visit goes too.
     */
    unstampIf: async (card, newCount, releaseAt, visitSince) => {
      const [res] = await db.batch([
        db.prepare('UPDATE cards SET count = ?, last_stamp_at = ? WHERE card_id = ? AND count = ? AND redeemed = 0')
          .bind(newCount, releaseAt, card.cardId, card.count),
        db.prepare(`DELETE FROM visits WHERE id = (SELECT max(id) FROM visits WHERE pass_id = ? AND at >= ?)
                    AND (SELECT count FROM cards WHERE card_id = ?) = ?`).bind(card.passId, visitSince, card.cardId, newCount),
      ]);
      return res.meta.changes === 1;
    },
    stampIf: async (card, newCount, now, visit = null, clearTap = false) => {
      const upd = db.prepare('UPDATE cards SET count = ?, last_stamp_at = ? WHERE card_id = ? AND count = ? AND redeemed = 0')
        .bind(newCount, now, card.cardId, card.count);
      if (!visit && !clearTap) return (await upd.run()).meta.changes === 1;
      // Premium, opted in: the visit is written in the same trip, and only if the stamp was.
      // Stamped from the tap list: the waiting request goes in the same trip too.
      const steps = [upd];
      if (visit) steps.push(visitIf(visit, card.cardId, newCount, now));
      if (clearTap) steps.push(tapDoneIf(card.passId, card.cardId, newCount, now));
      const [res] = await db.batch(steps);
      return res.meta.changes === 1;
    },

    /**
     * Fills the card (from its current count), marks it redeemed and adds the next card with the
     * carried stamps, all or nothing. Returns the pass's saved rewards afterwards if it did, or null
     * if it was refused because the card changed meanwhile.
     */
    completeAndCarry: async (old, fresh, target, now, save = null, visit = null, clearTap = false) => {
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
      if (visit) steps.push(visitIf(visit, fresh.cardId, fresh.count, now));
      if (clearTap) steps.push(tapDoneIf(old.passId, fresh.cardId, fresh.count, now));
      steps.push(db.prepare(SAVED_SQL).bind(old.passId, now));
      const res = await db.batch(steps);
      return res[1].meta.changes === 1 ? toSaved(res[res.length - 1].results) : null;
    },

    /** Marks a full card redeemed and adds the fresh card, all or nothing. Returns the pass's saved rewards if it did, else null. */
    redeemSwap: async (old, fresh, target, now, visit = null) => {
      const res = await db.batch([
        db.prepare(`INSERT INTO cards (card_id, cafe_id, pass_id, count, redeemed, last_stamp_at, wallet)
                    SELECT ?, cafe_id, pass_id, 0, 0, ?, wallet FROM cards WHERE card_id = ? AND redeemed = 0 AND count >= ?`)
          .bind(fresh.cardId, fresh.lastStampAt, old.cardId, target),
        db.prepare('UPDATE cards SET redeemed = 1 WHERE card_id = ? AND redeemed = 0 AND EXISTS (SELECT 1 FROM cards WHERE card_id = ?)')
          .bind(old.cardId, fresh.cardId),
        ...(visit ? [visitIf(visit, fresh.cardId, 0, fresh.lastStampAt)] : []),
        db.prepare(SAVED_SQL).bind(old.passId, now),
      ]);
      return res[0].meta.changes === 1 ? toSaved(res[res.length - 1].results) : null;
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
    /** Free plan use: adds to today's counts of Worker requests and tap doorbell (Durable Object) requests. */
    addUsage: (day, worker, bell, expiresAt) => db.batch([
      db.prepare(`INSERT INTO counters (key, n, expires_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET n = n + excluded.n`)
        .bind(`usage:worker:${day}`, worker, expiresAt),
      db.prepare(`INSERT INTO counters (key, n, expires_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET n = n + excluded.n`)
        .bind(`usage:bell:${day}`, bell, expiresAt),
    ]),
    /** Today's counts so far: {worker, bell}. */
    usageOn: async (day) => {
      const rows = await all('SELECT key, n FROM counters WHERE key IN (?, ?)', `usage:worker:${day}`, `usage:bell:${day}`);
      const n = (k) => rows.find((r) => r.key === `usage:${k}:${day}`)?.n || 0;
      return { worker: n('worker'), bell: n('bell') };
    },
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
      const r = await one(`SELECT a.updated_at AS pass_updated_at, c.*, cu.pass_id AS cu_pass, cu.marketing_ok AS cu_offers,
                                  m.header AS m_header, m.body AS m_body
                           FROM apple_passes a JOIN cards c ON c.pass_id = a.pass_id AND c.redeemed = 0
                           LEFT JOIN customers cu ON cu.pass_id = a.pass_id
                           LEFT JOIN messages m ON m.id = a.message_id
                           WHERE a.pass_id = ?`, passId);
      if (!r) return null;
      // The latest offer shows only while the customer still wants offers.
      const message = r.m_header && r.cu_offers ? { header: r.m_header, body: r.m_body } : null;
      return { card: toCard(r), updatedAt: r.pass_updated_at, customer: !!r.cu_pass, message };
    },
    /** Premium offer on an iPhone pass: the pass shows it from now on. Returns the push tokens (one round trip). */
    setAppleMessage: async (passId, messageId, now) => {
      const [, rows] = await db.batch([
        db.prepare('UPDATE apple_passes SET message_id = ?, updated_at = MAX(updated_at + 1, ?) WHERE pass_id = ?').bind(messageId, now, passId),
        db.prepare('SELECT push_token FROM apple_devices WHERE pass_id = ?').bind(passId),
      ]);
      return (rows.results || []).map((r) => r.push_token);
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

    // ---------- tap to stamp ----------
    /** A sticker tap: the café and the pass's current card there, in one trip. */
    tapContext: async (cafeId, passId) => {
      const [c, k] = await db.batch([
        db.prepare(`SELECT ${CAFE_COLS} FROM cafes WHERE id = ?`).bind(cafeId),
        db.prepare('SELECT * FROM cards WHERE pass_id = ? AND cafe_id = ? AND redeemed = 0').bind(passId || '', cafeId),
      ]);
      return { cafe: toCafe(c.results[0]) || null, card: toCard(k.results[0]) || null };
    },
    /**
     * Puts a pass on the café's waiting list, in one trip. A pass already waiting is refreshed only if its
     * request is over a minute old, and a café holds at most `max` live requests (others' requests, not this pass's).
     * Returns 'added', 'waiting' (already on the list) or 'busy' (list full).
     */
    addTap: async (t, liveSince, minuteAgo, max) => {
      const [ins, row] = await db.batch([
        db.prepare(`INSERT INTO tap_requests (pass_id, cafe_id, card_id, created_at)
                    SELECT ?1, ?2, ?3, ?4
                    WHERE (SELECT count(*) FROM tap_requests WHERE cafe_id = ?2 AND created_at > ?5 AND pass_id <> ?1) < ?7
                    ON CONFLICT(pass_id) DO UPDATE SET cafe_id = excluded.cafe_id, card_id = excluded.card_id, created_at = excluded.created_at
                    WHERE tap_requests.created_at < ?6`).bind(t.passId, t.cafeId, t.cardId, t.at, liveSince, minuteAgo, max),
        db.prepare('SELECT created_at FROM tap_requests WHERE pass_id = ? AND cafe_id = ?').bind(t.passId, t.cafeId),
      ]);
      if (ins.meta.changes === 1) return 'added';
      const r = row.results[0];
      return r && r.created_at > liveSince ? 'waiting' : 'busy';
    },
    /** The café's live waiting list, oldest first. */
    tapWaiting: async (cafeId, liveSince) => (await all(
      'SELECT card_id, created_at FROM tap_requests WHERE cafe_id = ? AND created_at > ? ORDER BY created_at', cafeId, liveSince))
      .map((r) => ({ cardId: r.card_id, at: r.created_at })),
    dismissTap: async (cafeId, cardId) => (await run('DELETE FROM tap_requests WHERE cafe_id = ? AND card_id = ?', cafeId, cardId)).meta.changes,
    /** Tap to stamp on or off, and/or a new sticker link (older stickers stop working). */
    setTap: async (id, enabled, newLink) => toCafe(await one(
      `UPDATE cafes SET tap_enabled = COALESCE(?, tap_enabled), tap_version = tap_version + ? WHERE id = ? RETURNING ${CAFE_COLS}`,
      enabled === undefined ? null : enabled ? 1 : 0, newLink ? 1 : 0, id)),

    // ---------- housekeeping (hourly) ----------
    cleanup: async (now) => {
      await run('DELETE FROM requests WHERE created_at < ?', now - 10 * 60 * 1000);
      await run('DELETE FROM counters WHERE expires_at < ?', now);
      await run('DELETE FROM alerts WHERE created_at < ?', now - 30 * 24 * 3600 * 1000);
      await run('DELETE FROM sessions WHERE expires_at < ?', now);
      await run('DELETE FROM tap_requests WHERE created_at < ?', now - 10 * 60 * 1000);
      // Premium data: visits after 2 years; everything 30 days after a café leaves Premium or its trial/payment ends.
      await run('DELETE FROM visits WHERE at < ?', now - 730 * DAY);
      const gone = `SELECT id FROM cafes WHERE (plan = 'basic' AND basic_since IS NOT NULL AND basic_since < ?1)
                    OR max(COALESCE(trial_ends_at, 0), COALESCE(paid_until, 0)) < ?1`;
      await db.batch([
        db.prepare(`DELETE FROM customers WHERE cafe_id IN (${gone})`).bind(now - 30 * DAY),
        db.prepare(`DELETE FROM visits WHERE cafe_id IN (${gone})`).bind(now - 30 * DAY),
      ]);
    },

    // ---------- Premium: customers who opted in, visits, messages ----------
    getCustomer: async (passId) => toCustomer(await one('SELECT * FROM customers WHERE pass_id = ?', passId)),
    /** Creates or replaces a pass's opt-in record. */
    putCustomer: (c) => run(
      `INSERT INTO customers (pass_id, cafe_id, visits_ok, marketing_ok, name, email, birthday, consent_at, consent_version, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(pass_id) DO UPDATE SET visits_ok = excluded.visits_ok, marketing_ok = excluded.marketing_ok,
         name = excluded.name, email = excluded.email, birthday = excluded.birthday,
         consent_at = excluded.consent_at, consent_version = excluded.consent_version, updated_at = excluded.updated_at`,
      c.passId, c.cafeId, c.visits ? 1 : 0, c.marketing ? 1 : 0, c.name ?? null, c.email ?? null, c.birthday ?? null,
      c.consentAt, c.consentVersion, c.updatedAt),
    /** Forgets a customer: their details and visit history (the card itself stays). */
    deleteCustomer: (passId) => db.batch([
      db.prepare('DELETE FROM customers WHERE pass_id = ?').bind(passId),
      db.prepare('DELETE FROM visits WHERE pass_id = ?').bind(passId),
      db.prepare('DELETE FROM message_queue WHERE pass_id = ?').bind(passId),
    ]),
    deleteVisitsOf: (passId) => run('DELETE FROM visits WHERE pass_id = ?', passId),
    visitsOfPass: async (passId) => (await all('SELECT at, stamps FROM visits WHERE pass_id = ? ORDER BY at DESC LIMIT 200', passId)),
    customersOfCafe: async (cafeId) => (await all('SELECT * FROM customers WHERE cafe_id = ? ORDER BY consent_at', cafeId)).map(toCustomer),
    /** Per opted-in pass: number of visits, distinct visit days and the last visit. */
    visitStatsOfCafe: async (cafeId) => all(
      `SELECT pass_id AS passId, count(*) AS visits, max(at) AS lastAt FROM visits WHERE cafe_id = ? GROUP BY pass_id`, cafeId),
    visitsOfCafeSince: async (cafeId, since) => all('SELECT pass_id AS passId, at, stamps FROM visits WHERE cafe_id = ? AND at >= ? ORDER BY at', cafeId, since),
    messagesOfCafe: async (cafeId) => all(
      'SELECT id, header, body, created_at AS createdAt, total, sent FROM messages WHERE cafe_id = ? ORDER BY id DESC LIMIT 20', cafeId),
    /** Opted-in passes that would get a message now (cards still in use, Google or Apple Wallet). */
    messageRecipients: async (cafeId) => (await one(
      `SELECT count(*) AS n FROM customers cu WHERE cu.cafe_id = ? AND cu.marketing_ok = 1
         AND EXISTS (SELECT 1 FROM cards c WHERE c.pass_id = cu.pass_id AND c.redeemed = 0)`, cafeId)).n,
    /**
     * Queues a message for every opted-in pass of the café. Returns {id, total}, or null when the café
     * already sent `limit.max` messages since `limit.since` (checked in the same statement as the insert).
     */
    queueMessage: async (cafeId, header, body, now, limit) => {
      const msg = await one(
        `INSERT INTO messages (cafe_id, header, body, created_at) SELECT ?1, ?2, ?3, ?4
         WHERE (SELECT count(*) FROM messages WHERE cafe_id = ?1 AND created_at > ?5) < ?6 RETURNING id`,
        cafeId, header, body, now, limit ? limit.since : now, limit ? limit.max : 1);
      if (!msg) return null;
      const [ins] = await db.batch([
        db.prepare(`INSERT INTO message_queue (message_id, pass_id)
                    SELECT ?, cu.pass_id FROM customers cu WHERE cu.cafe_id = ? AND cu.marketing_ok = 1
                      AND EXISTS (SELECT 1 FROM cards c WHERE c.pass_id = cu.pass_id AND c.redeemed = 0)`)
          .bind(msg.id, cafeId),
        db.prepare('UPDATE messages SET total = (SELECT count(*) FROM message_queue WHERE message_id = ?) WHERE id = ?').bind(msg.id, msg.id),
      ]);
      return { id: msg.id, total: ins.meta.changes };
    },
    /**
     * Takes the next queued sends off the queue (so two runs at once never send the same one twice),
     * with the message, café and the pass's current card.
     */
    nextMessages: async (limit) => {
      const claimed = await all(
        `DELETE FROM message_queue WHERE rowid IN (SELECT rowid FROM message_queue ORDER BY message_id LIMIT ?)
         RETURNING message_id AS messageId, pass_id AS passId`, limit);
      if (!claimed.length) return [];
      return all(
        `SELECT json_extract(j.value, '$[0]') AS messageId, json_extract(j.value, '$[1]') AS passId,
                m.header, m.body, m.cafe_id AS cafeId, c.card_id AS cardId, c.wallet
         FROM json_each(?) j JOIN messages m ON m.id = json_extract(j.value, '$[0]')
         LEFT JOIN cards c ON c.pass_id = json_extract(j.value, '$[1]') AND c.redeemed = 0
         ORDER BY m.id`, JSON.stringify(claimed.map((r) => [r.messageId, r.passId])));
    },

    /** Marks one queued send done (sent=true if it reached the wallet). */
    messageDone: (messageId, passId, sent) => db.batch([
      db.prepare('DELETE FROM message_queue WHERE message_id = ? AND pass_id = ?').bind(messageId, passId),
      db.prepare('UPDATE messages SET sent = sent + ? WHERE id = ?').bind(sent ? 1 : 0, messageId),
    ]),
    /** For the operator: Premium totals across all cafés (numbers only). */
    premiumTotals: async (since) => one(
      `SELECT (SELECT count(*) FROM customers) AS optedIn,
              (SELECT count(*) FROM customers WHERE marketing_ok = 1) AS offers,
              (SELECT count(*) FROM visits WHERE at >= ?) AS visits30,
              (SELECT COALESCE(sum(sent), 0) FROM messages WHERE created_at >= ?) AS messagesSent30`, since, since),
  };
}
