import type { PageRoute } from '../lib/api';

interface FooterProps {
  onNavigate: (page: PageRoute) => void;
}

export function Footer({ onNavigate }: FooterProps) {
  const linkClass =
    'text-sm text-[#9AA3B5] hover:text-[#F1F3F7] transition-colors text-left cursor-pointer';

  return (
    <footer className="border-t border-white/10 bg-[#080A0E] py-14 text-[#9AA3B5]">
      <div className="mx-auto max-w-7xl px-6">
        <div className="grid grid-cols-1 gap-10 md:grid-cols-4">
          <div className="space-y-3">
            <div className="font-display text-base font-bold tracking-tight text-[#F1F3F7]">
              PI TRADE CONNECT
            </div>
            <p className="text-xs leading-relaxed text-[#7E8799] max-w-xs">
              Authorized Pi Network commerce integration infrastructure for WooCommerce stores, independent platforms, and B2B merchants.
            </p>
          </div>

          <div className="space-y-2.5">
            <div className="text-xs font-semibold text-[#F1F3F7]">Platform</div>
            <div className="flex flex-col gap-2">
              <button type="button" onClick={() => onNavigate('how-it-works')} className={linkClass}>How It Works</button>
              <button type="button" onClick={() => onNavigate('listings')} className={linkClass}>Catalog & Matching</button>
              <button type="button" onClick={() => onNavigate('woocommerce')} className={linkClass}>WooCommerce Plugin</button>
              <button type="button" onClick={() => onNavigate('api-docs')} className={linkClass}>API & SDK Reference</button>
              <button type="button" onClick={() => onNavigate('pricing')} className={linkClass}>Pricing & Fees</button>
            </div>
          </div>

          <div className="space-y-2.5">
            <div className="text-xs font-semibold text-[#F1F3F7]">Portals & Support</div>
            <div className="flex flex-col gap-2">
              <button type="button" onClick={() => onNavigate('register')} className={linkClass}>Merchant Registration</button>
              <button type="button" onClick={() => onNavigate('merchant-dashboard')} className={linkClass}>Merchant Dashboard</button>
              <button type="button" onClick={() => onNavigate('transactions')} className={linkClass}>Buyer Order History</button>
              <button type="button" onClick={() => onNavigate('admin')} className={linkClass}>Admin Console</button>
              <button type="button" onClick={() => onNavigate('help')} className={linkClass}>Help Center</button>
            </div>
          </div>

          <div className="space-y-2.5">
            <div className="text-xs font-semibold text-[#F1F3F7]">Governance & Legal</div>
            <div className="flex flex-col gap-2">
              <button type="button" onClick={() => onNavigate('security')} className={linkClass}>Security & Compliance</button>
              <button type="button" onClick={() => onNavigate('privacy')} className={linkClass}>Privacy Policy</button>
              <button type="button" onClick={() => onNavigate('terms')} className={linkClass}>Terms of Service</button>
              <button type="button" onClick={() => onNavigate('contact')} className={linkClass}>Contact & Disputes</button>
            </div>
          </div>
        </div>

        <div className="mt-12 flex flex-col gap-4 border-t border-white/10 pt-8 text-xs text-[#6E7789] sm:flex-row sm:items-center sm:justify-between">
          <span>PI TRADE CONNECT · Apache-2.0 Open Architecture · Testnet & Mainnet Governance</span>
          <span>No guaranteed returns, price claims, or unapproved custodial escrow.</span>
        </div>
      </div>
    </footer>
  );
}
