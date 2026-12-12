-- Apple Wallet (iPhone) passes. Apple only lets a pass update itself through its web service and push
-- service, so for iPhone passes we keep what Apple's update system needs, and nothing more:
--   apple_passes:  which passes are Apple ones, and when each last changed
--   apple_devices: the Apple device library ID and push token that registered for a pass
-- These are random values from Apple: no name, phone number, email or location. Deleted when the pass is
-- removed from Wallet (Apple tells us), the owner removes the card, or the café closes.
-- The owner agreed to this exception to "no device IDs" for iPhone passes only (2026-12-12).
ALTER TABLE cards ADD COLUMN wallet TEXT NOT NULL DEFAULT 'google';   -- 'google' or 'apple', copied to each fresh card

CREATE TABLE apple_passes (
  pass_id    TEXT PRIMARY KEY,
  cafe_id    TEXT NOT NULL,
  updated_at INTEGER NOT NULL          -- ms; Apple asks "what changed since?"
);
CREATE INDEX apple_passes_cafe ON apple_passes(cafe_id);

CREATE TABLE apple_devices (
  device_id  TEXT NOT NULL,            -- Apple's device library identifier (random, per device)
  pass_id    TEXT NOT NULL,
  push_token TEXT NOT NULL,            -- Apple push token for Wallet updates
  created_at INTEGER NOT NULL,
  PRIMARY KEY (device_id, pass_id)
);
CREATE INDEX apple_devices_pass ON apple_devices(pass_id);
