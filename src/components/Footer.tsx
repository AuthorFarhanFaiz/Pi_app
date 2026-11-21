import type { PageRoute } from '../lib/api';

interface FooterProps {
  onNavigate: (page: PageRoute, subTab?: string) => void;
}

export function Footer({ onNavigate }: FooterProps) {
  const linkClass =
    'text-sm text-[#9AA3B5] hover:text-[#F1F3F7] transition-colors text-left cursor-pointer py-0.5';

  return (
    <footer className="border-t border-white/10 bg-[#080A0E] py-14 text-[#9AA3B5]">
      <div className="mx-auto max-w-7xl px-4 sm:px-6">
        <div className="grid grid-cols-1 gap-10 sm:grid-cols-2 lg:grid-cols-4">
          <div className="space-y-3">
            <button
              type="button"
              onClick={() => onNavigate('home')}
              className="font-display text-base font-bold tracking-tight text-[#F1F3F7] cursor-pointer"
            >
              PI TRADE CONNECT
            </button>
            <p className="text-xs leading-relaxed text-[#7E8799] max-w-xs">
              Authorized Pi Network commerce integration infrastructure for WooCommerce stores, independent platforms, and B2B merchants.
            </p>
          </div>

          <div className="space-y-2.5">
            <div className="text-xs font-semibold text-[#F1F3F7]">Platform</div>
            <div className="flex flex-col gap-1.5">
              <button type="button" onClick={() => onNavigate('explore')} className={linkClass}>Explore Ecosystems</button>
              <button type="button" onClick={() => onNavigate('how-it-works')} className={linkClass}>How It Works</button>
              <button type="button" onClick={() => onNavigate('listings', 'catalog')} className={linkClass}>Live Catalog &amp; Marketplace</button>
              <button type="button" onClick={() => onNavigate('listings', 'matching')} className={linkClass}>Buyer Purchase Matching</button>
              <button type="button" onClick={() => onNavigate('woocommerce')} className={linkClass}>WooCommerce Plugin</button>
              <button type="button" onClick={() => onNavigate('api-docs')} className={linkClass}>API &amp; SDK Reference</button>
              <button type="button" onClick={() => onNavigate('pricing')} className={linkClass}>Pricing &amp; Fee Calculator</button>
            </div>
          </div>

          <div className="space-y-2.5">
            <div className="text-xs font-semibold text-[#F1F3F7]">Portals &amp; Orders</div>
            <div className="flex flex-col gap-1.5">
              <button type="button" onClick={() => onNavigate('register')} className={linkClass}>Sign In / Merchant Registration</button>
              <button type="button" onClick={() => onNavigate('merchant-dashboard')} className={linkClass}>Merchant Dashboard</button>
              <button type="button" onClick={() => onNavigate('transactions')} className={linkClass}>Buyer Order History</button>
              <button type="button" onClick={() => onNavigate('transactions', 'disputes')} className={linkClass}>Buyer Dispute Resolution</button>
              <button type="button" onClick={() => onNavigate('transactions', 'invoices')} className={linkClass}>Open Invoices</button>
              <button type="button" onClick={() => onNavigate('admin')} className={linkClass}>Admin Console</button>
            </div>
          </div>

          <div className="space-y-2.5">
            <div className="text-xs font-semibold text-[#F1F3F7]">Governance &amp; Help</div>
            <div className="flex flex-col gap-1.5">
              <button type="button" onClick={() => onNavigate('security')} className={linkClass}>Security &amp; Compliance</button>
              <button type="button" onClick={() => onNavigate('help')} className={linkClass}>Help Center &amp; FAQ</button>
              <button type="button" onClick={() => onNavigate('privacy')} className={linkClass}>Privacy Policy</button>
              <button type="button" onClick={() => onNavigate('terms')} className={linkClass}>Terms of Service</button>
              <button type="button" onClick={() => onNavigate('contact')} className={linkClass}>Contact &amp; Support</button>
            </div>
          </div>
        </div>

        <div className="mt-12 flex flex-col gap-4 border-t border-white/10 pt-8 text-xs text-[#6E7789] sm:flex-row sm:items-center sm:justify-between">
          <span>PI TRADE CONNECT · Apache-2.0 Open Architecture · Testnet &amp; Mainnet Governance</span>
          <span>No guaranteed returns, price claims, or unapproved custodial escrow.</span>
        </div>
      </div>
    </footer>
  );
}
