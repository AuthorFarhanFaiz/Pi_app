-- Trade Connect Pi v1.0.1 - Security, Single Super Admin Governance & Lookup Integrity

CREATE UNIQUE INDEX IF NOT EXISTS idx_single_super_admin
  ON users(role)
  WHERE role = 'SUPER_ADMIN';

CREATE UNIQUE INDEX IF NOT EXISTS idx_transactions_payment_type_unique
  ON transactions(payment_id, tx_type);

CREATE INDEX IF NOT EXISTS idx_orders_buyer_email
  ON orders(LOWER(buyer_email));

CREATE INDEX IF NOT EXISTS idx_payments_order_status
  ON payments(order_id, status);
