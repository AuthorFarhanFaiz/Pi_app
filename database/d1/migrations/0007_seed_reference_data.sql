-- Migration 0007: Idempotent Reference Categories & Safe Compliance System Defaults
-- Never seeds fake merchants, fake orders, fake reviews, or fake transaction volume.

INSERT OR IGNORE INTO categories (id, slug, name, description) VALUES
  ('cat_electronics', 'electronics-hardware', 'Electronics & Hardware', 'Consumer electronics, audio gear, and commercial computing'),
  ('cat_software', 'digital-software', 'Digital Products & Software', 'Licensed software, SaaS subscriptions, and digital media'),
  ('cat_services', 'b2b-services', 'B2B & Freelance Services', 'Engineering, design, consulting, and trade logistics'),
  ('cat_wholesale', 'wholesale-commodities', 'Wholesale & B2B Supply', 'Bulk commercial procurement and industrial supplies'),
  ('cat_hospitality', 'booking-reservations', 'Booking & Reservations', 'Commercial appointments, rentals, and event reservations'),
  ('cat_retail', 'retail-goods', 'Retail & Consumer Goods', 'Physical retail merchandise shipped by verified stores');

INSERT OR IGNORE INTO system_settings (key, value, description) VALUES
  ('pi_network_mode', 'testnet_sandbox', 'Active Pi Network integration environment'),
  ('high_value_payments_enabled', 'false', 'Requires verified KYB, liquidity, and compliance before enabling'),
  ('high_value_threshold_stroops', '10000000000', '1,000 Pi default high-value threshold until Mainnet compliance signoff'),
  ('custodial_a2u_payouts_enabled', 'false', 'Must remain false unless approved payment facilitator license and KYB exist'),
  ('default_settlement_mode', 'DIRECT_MERCHANT_APP', 'Non-custodial connector mode where merchants use their own Pi App credentials');
