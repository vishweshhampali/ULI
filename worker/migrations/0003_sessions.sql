-- Café owner sessions: "stay signed in" for 30 days after Google sign-in.
-- Only a SHA-256 hash of the session token is stored; the token itself lives in the owner's browser.
CREATE TABLE sessions (
  token_hash TEXT PRIMARY KEY,
  email      TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE INDEX sessions_email ON sessions(email);
