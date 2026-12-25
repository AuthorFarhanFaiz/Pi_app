import type Database from 'better-sqlite3';

const SYSTEM_CATEGORIES = [
  { id: 'cat_electronics', slug: 'electronics-hardware', name: 'Electronics & Hardware', description: 'Consumer electronics, audio gear, and commercial computing' },
  { id: 'cat_software', slug: 'digital-software', name: 'Digital Products & Software', description: 'Licensed software, SaaS subscriptions, and digital media' },
  { id: 'cat_services', slug: 'b2b-services', name: 'B2B & Freelance Services', description: 'Engineering, design, consulting, and trade logistics' },
  { id: 'cat_wholesale', slug: 'wholesale-commodities', name: 'Wholesale & B2B Supply', description: 'Bulk commercial procurement and industrial supplies' },
  { id: 'cat_hospitality', slug: 'booking-reservations', name: 'Booking & Reservations', description: 'Commercial appointments, rentals, and event reservations' },
  { id: 'cat_retail', slug: 'retail-goods', name: 'Retail & Consumer Goods', description: 'Physical retail merchandise shipped by verified stores' },
];

const DEFAULT_SYSTEM_SETTINGS = [
  { key: 'pi_network_mode', value: process.env.PI_NETWORK_MODE || 'testnet_sandbox', description: 'Active Pi Network integration environment' },
  { key: 'high_value_payments_enabled', value: process.env.ENABLE_HIGH_VALUE_PAYMENTS || 'false', description: 'Requires verified KYB, liquidity, and compliance before enabling' },
  { key: 'high_value_threshold_stroops', value: process.env.HIGH_VALUE_THRESHOLD_STROOPS || '10000000000', description: '1,000 Pi default high-value threshold until Mainnet compliance signoff' },
  { key: 'custodial_a2u_payouts_enabled', value: process.env.ENABLE_CUSTODIAL_A2U_PAYOUTS || 'false', description: 'Must remain false unless approved payment facilitator license and KYB exist' },
  {
    key: 'testnet_a2u_eligibility_enabled',
    value:
      process.env.ENABLE_TESTNET_A2U_ELIGIBILITY === 'true' && process.env.PI_NETWORK_MODE !== 'mainnet'
        ? 'true'
        : 'false',
    description: 'Allows Super Admin / Admin to execute isolated Testnet-only A2U payouts for 5-wallet eligibility (strictly blocked on Mainnet)',
  },
  { key: 'default_settlement_mode', value: 'DIRECT_MERCHANT_APP', description: 'Non-custodial connector mode where merchants use their own Pi App credentials' },
];

/**
 * Seeds ONLY structural reference categories and safe system configuration defaults.
 * Never creates fake merchants, fake orders, fake reviews, or artificial volume.
 */
export function seedReferenceData(db: Database.Database): void {
  const insertCat = db.prepare(`
    INSERT OR IGNORE INTO categories (id, slug, name, description)
    VALUES (@id, @slug, @name, @description)
  `);
  const insertSetting = db.prepare(`
    INSERT OR IGNORE INTO system_settings (key, value, description)
    VALUES (@key, @value, @description)
  `);

  const tx = db.transaction(() => {
    for (const cat of SYSTEM_CATEGORIES) {
      insertCat.run(cat);
    }
    for (const s of DEFAULT_SYSTEM_SETTINGS) {
      insertSetting.run(s);
    }
  });
  tx();
}
