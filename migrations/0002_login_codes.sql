-- Email sign-in codes (worker/session.js also creates these on first use).
CREATE TABLE IF NOT EXISTS login_codes (
  email TEXT PRIMARY KEY,
  code_hash TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  sent_at INTEGER NOT NULL,
  name TEXT
);
CREATE TABLE IF NOT EXISTS login_code_sends (
  ip TEXT NOT NULL,
  sent_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_login_code_sends_ip ON login_code_sends(ip, sent_at);
