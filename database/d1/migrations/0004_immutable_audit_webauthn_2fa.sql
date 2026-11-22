-- Immutable hash-chained audit logs, database-level immutability triggers,
-- WebAuthn biometric credentials/challenges, and mandatory merchant 2FA enforcement.

ALTER TABLE audit_logs ADD COLUMN prev_hash TEXT NOT NULL DEFAULT '';
ALTER TABLE audit_logs ADD COLUMN entry_hash TEXT NOT NULL DEFAULT '';
ALTER TABLE audit_logs ADD COLUMN nature_of_change TEXT NOT NULL DEFAULT '';

CREATE TRIGGER IF NOT EXISTS trg_audit_logs_no_update
BEFORE UPDATE ON audit_logs
BEGIN
  SELECT RAISE(ABORT, 'IMMUTABLE_AUDIT_LOG: Updates are forbidden on audit_logs');
END;

CREATE TRIGGER IF NOT EXISTS trg_audit_logs_no_delete
BEFORE DELETE ON audit_logs
BEGIN
  SELECT RAISE(ABORT, 'IMMUTABLE_AUDIT_LOG: Deletes are forbidden on audit_logs');
END;

CREATE TABLE IF NOT EXISTS webauthn_credentials (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  credential_id TEXT NOT NULL UNIQUE,
  public_key_b64 TEXT NOT NULL,
  counter INTEGER NOT NULL DEFAULT 0,
  transports_json TEXT NOT NULL DEFAULT '[]',
  device_label TEXT NOT NULL DEFAULT 'Biometric Passkey',
  aaguid TEXT NOT NULL DEFAULT '',
  device_type TEXT NOT NULL DEFAULT 'singleDevice',
  backed_up INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  last_used_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_webauthn_creds_user ON webauthn_credentials(user_id);

CREATE TABLE IF NOT EXISTS webauthn_challenges (
  id TEXT PRIMARY KEY,
  user_id TEXT REFERENCES users(id) ON DELETE CASCADE,
  challenge TEXT NOT NULL,
  flow_type TEXT NOT NULL CHECK (flow_type IN ('REGISTRATION', 'SESSION_AUTH', 'STEP_UP')),
  rp_id TEXT NOT NULL,
  expected_origin TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_webauthn_challenges_exp ON webauthn_challenges(expires_at);

ALTER TABLE sessions ADD COLUMN webauthn_verified_at TEXT;

INSERT OR IGNORE INTO system_settings (key, value) VALUES
  ('mandatory_merchant_2fa', 'true');
