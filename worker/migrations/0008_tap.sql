-- Tap to stamp (2026-12-25): a plain NFC sticker at the till opens tap.html; the customer's phone
-- (tap cookie) puts their card on the stamp page's waiting list, and staff confirm as usual.
ALTER TABLE cafes ADD COLUMN tap_enabled INTEGER NOT NULL DEFAULT 0;
-- Raised by "New sticker link": stickers with an older version stop working.
ALTER TABLE cafes ADD COLUMN tap_version INTEGER NOT NULL DEFAULT 1;
-- At most one waiting request per pass; requests older than 2 minutes are ignored and deleted hourly.
CREATE TABLE tap_requests (
  pass_id TEXT PRIMARY KEY,
  cafe_id TEXT NOT NULL,
  card_id TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX tap_requests_cafe ON tap_requests (cafe_id, created_at);
