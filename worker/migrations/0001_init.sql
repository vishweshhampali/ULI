-- Stamp card database (Cloudflare D1, SQLite).
-- Customers: only random IDs, a count and the last stamp time. No names, emails, devices, IPs or visit log.
-- Cafés: the owner's Google email is kept so their Sheet can be shared with them and they can sign in.

CREATE TABLE cafes (
  id           TEXT PRIMARY KEY,
  name         TEXT NOT NULL,
  target       INTEGER NOT NULL,
  secret_hash  TEXT NOT NULL,          -- SHA-256 of the staff secret; the secret itself is never stored
  owner_email  TEXT,                   -- NULL for cafés added by hand
  sheet_id     TEXT,                   -- the café's Google Sheet copy, set by the Apps Script exporter
  created_at   INTEGER NOT NULL
);
CREATE INDEX cafes_owner ON cafes(owner_email);

CREATE TABLE cards (
  card_id       TEXT PRIMARY KEY,      -- 26 Crockford base32 characters, 128 random bits
  cafe_id       TEXT NOT NULL,
  pass_id       TEXT NOT NULL,         -- the wallet pass; shared by a card and the fresh cards after each reward
  count         INTEGER NOT NULL DEFAULT 0,
  redeemed      INTEGER NOT NULL DEFAULT 0,
  last_stamp_at INTEGER                -- ms since epoch; also set when the card is created
);
CREATE INDEX cards_short ON cards(cafe_id, substr(card_id, 1, 8));
CREATE INDEX cards_pass ON cards(pass_id);

-- Answers to stamp/redeem requests for safe retries. Kept 10 minutes. answer NULL = still running.
CREATE TABLE requests (
  key        TEXT PRIMARY KEY,
  answer     TEXT,
  created_at INTEGER NOT NULL
);

-- Rate-limit counters (per café per minute/hour). Numbers only, no caller data.
CREATE TABLE counters (
  key        TEXT PRIMARY KEY,
  n          INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);

-- Alerts for the operator, emailed by the Apps Script exporter.
CREATE TABLE alerts (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  kind       TEXT NOT NULL,
  subject    TEXT NOT NULL,
  body       TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  sent_at    INTEGER
);
CREATE INDEX alerts_kind ON alerts(kind, created_at);
