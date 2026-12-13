-- Plans (Basic £20, Premium £30), the 30-day free trial, and Premium's opt-in customer data.
-- Basic cafés never store anything about customers. Premium cafés store only what a customer chose
-- to share on the join page (and can change or delete at /me.html).

ALTER TABLE cafes ADD COLUMN plan TEXT NOT NULL DEFAULT 'basic';   -- 'basic' | 'premium'
ALTER TABLE cafes ADD COLUMN trial_ends_at INTEGER;                -- ms; free trial until then
ALTER TABLE cafes ADD COLUMN paid_until INTEGER;                   -- ms; set by the admin until payments are automatic
ALTER TABLE cafes ADD COLUMN basic_since INTEGER;                  -- ms; when the café last left Premium (its customer data goes 30 days later)

-- Cafés that exist today get the full 30-day trial from now.
UPDATE cafes SET trial_ends_at = CAST(strftime('%s', 'now') AS INTEGER) * 1000 + 30 * 86400000;

-- One row per wallet pass whose customer opted in to something. Nothing here for anyone else.
CREATE TABLE customers (
  pass_id         TEXT PRIMARY KEY,
  cafe_id         TEXT NOT NULL,
  visits_ok       INTEGER NOT NULL DEFAULT 0,  -- the café may see when this card is used
  marketing_ok    INTEGER NOT NULL DEFAULT 0,  -- offers on the card and (if given) by email
  name            TEXT,
  email           TEXT,                        -- kept only together with marketing_ok
  birthday        TEXT,                        -- 'MM-DD', no year
  consent_at      INTEGER NOT NULL,
  consent_version TEXT NOT NULL,
  updated_at      INTEGER NOT NULL
);
CREATE INDEX customers_cafe ON customers(cafe_id);

-- Visits of opted-in cards at Premium cafés: when, and how many stamps. Kept 2 years.
CREATE TABLE visits (
  id      INTEGER PRIMARY KEY AUTOINCREMENT,
  cafe_id TEXT NOT NULL,
  pass_id TEXT NOT NULL,
  at      INTEGER NOT NULL,
  stamps  INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX visits_cafe_at ON visits(cafe_id, at);
CREATE INDEX visits_pass ON visits(pass_id);

-- Messages a Premium café sends to opted-in cards, and the passes still waiting for one.
CREATE TABLE messages (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  cafe_id    TEXT NOT NULL,
  header     TEXT NOT NULL,
  body       TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  total      INTEGER NOT NULL DEFAULT 0,
  sent       INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX messages_cafe ON messages(cafe_id, created_at);

CREATE TABLE message_queue (
  message_id INTEGER NOT NULL,
  pass_id    TEXT NOT NULL,
  PRIMARY KEY (message_id, pass_id)
);
