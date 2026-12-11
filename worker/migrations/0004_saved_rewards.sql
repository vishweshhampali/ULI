-- Saved rewards: a customer can keep a completed card's reward for a later visit.
-- Each café chooses how many a card may hold (0 = off, at most 3) and how long each lasts (7 to 90 days).
-- Rows hold only the pass and dates: nothing about the customer.
ALTER TABLE cafes ADD COLUMN save_max INTEGER NOT NULL DEFAULT 3;
ALTER TABLE cafes ADD COLUMN save_days INTEGER NOT NULL DEFAULT 30;

CREATE TABLE saved_rewards (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  cafe_id    TEXT NOT NULL,
  pass_id    TEXT NOT NULL,
  card_id    TEXT NOT NULL,          -- the completed card that earned it
  saved_at   INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  used_at    INTEGER                 -- NULL until the reward is given
);
CREATE INDEX saved_pass ON saved_rewards(pass_id, used_at, expires_at);
CREATE INDEX saved_cafe ON saved_rewards(cafe_id);
