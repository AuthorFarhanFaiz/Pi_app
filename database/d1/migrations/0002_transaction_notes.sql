-- PI TRADE CONNECT — Private User Transaction Labels & Notes (D1 Migration 0002)

CREATE TABLE IF NOT EXISTS transaction_notes (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  payment_id TEXT NOT NULL REFERENCES payments(id) ON DELETE CASCADE,
  label TEXT NOT NULL DEFAULT '',
  note TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE(user_id, payment_id)
);

CREATE INDEX IF NOT EXISTS idx_transaction_notes_user_payment
  ON transaction_notes(user_id, payment_id);
