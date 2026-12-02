-- Café branding: reward text, card colour and logo (shown on the pass, join page and poster).
ALTER TABLE cafes ADD COLUMN reward TEXT;
ALTER TABLE cafes ADD COLUMN color TEXT;
ALTER TABLE cafes ADD COLUMN logo BLOB;                                -- PNG or JPEG, at most 200 KB
ALTER TABLE cafes ADD COLUMN logo_version INTEGER NOT NULL DEFAULT 0;  -- bumps the logo URL so Wallet refetches
