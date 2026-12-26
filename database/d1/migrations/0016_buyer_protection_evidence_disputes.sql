-- 0016: Buyer protection evidence and structured order disputes.
-- This migration does not change Pi payment settlement or introduce escrow.

CREATE TABLE IF NOT EXISTS order_fulfillment_evidence (
  id TEXT PRIMARY KEY,
  order_id TEXT NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  merchant_id TEXT NOT NULL REFERENCES merchants(id) ON DELETE CASCADE,
  submitted_by_user_id TEXT NOT NULL REFERENCES users(id),
  evidence_type TEXT NOT NULL CHECK (
    evidence_type IN (
      'PACKING_PHOTO',
      'COURIER_RECEIPT',
      'DELIVERY_PROOF',
      'DIGITAL_DELIVERY',
      'SERVICE_DELIVERABLE',
      'SERVICE_MILESTONE'
    )
  ),
  evidence_ref TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_order_fulfillment_evidence_order
  ON order_fulfillment_evidence(order_id, created_at);
CREATE INDEX IF NOT EXISTS idx_order_fulfillment_evidence_merchant
  ON order_fulfillment_evidence(merchant_id, created_at);

CREATE TABLE IF NOT EXISTS order_disputes (
  id TEXT PRIMARY KEY,
  order_id TEXT NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  payment_id TEXT REFERENCES payments(id),
  merchant_id TEXT NOT NULL REFERENCES merchants(id) ON DELETE CASCADE,
  buyer_user_id TEXT REFERENCES users(id),
  reason_category TEXT NOT NULL CHECK (
    reason_category IN (
      'ITEM_NOT_RECEIVED',
      'WRONG_ITEM',
      'DAMAGED_ITEM',
      'NOT_AS_DESCRIBED',
      'DIGITAL_NOT_RECEIVED',
      'SERVICE_NOT_DELIVERED',
      'SERVICE_INCOMPLETE',
      'DUPLICATE_CHARGE',
      'OTHER'
    )
  ),
  description TEXT NOT NULL,
  evidence_json TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL DEFAULT 'OPEN' CHECK (
    status IN ('OPEN', 'UNDER_REVIEW', 'RESOLVED_BUYER', 'RESOLVED_SELLER', 'CLOSED')
  ),
  resolution_notes TEXT,
  reviewed_by_user_id TEXT REFERENCES users(id),
  reviewed_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_order_disputes_order ON order_disputes(order_id, created_at);
CREATE INDEX IF NOT EXISTS idx_order_disputes_merchant ON order_disputes(merchant_id, status, created_at);
CREATE INDEX IF NOT EXISTS idx_order_disputes_buyer ON order_disputes(buyer_user_id, created_at);

CREATE TABLE IF NOT EXISTS order_dispute_events (
  id TEXT PRIMARY KEY,
  dispute_id TEXT NOT NULL REFERENCES order_disputes(id) ON DELETE CASCADE,
  actor_type TEXT NOT NULL CHECK (actor_type IN ('BUYER', 'MERCHANT', 'ADMIN', 'SYSTEM')),
  actor_user_id TEXT REFERENCES users(id),
  event_type TEXT NOT NULL,
  notes TEXT NOT NULL DEFAULT '',
  metadata_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_order_dispute_events_dispute
  ON order_dispute_events(dispute_id, created_at);
