import type { PageRoute } from '../lib/api';
import { usePublicPiConfig } from '../lib/network';
import { getNetworkCopy, resolveDisplayNetworkMode } from '../lib/pi-sdk';

interface FooterProps {
  onNavigate: (page: PageRoute, subTab?: string) => void;
}

export function Footer({ onNavigate }: FooterProps) {
  const { publicConfig } = usePublicPiConfig();
  const hostname = typeof window === 'undefined' ? '' : window.location.hostname;
  const displayNetworkMode = resolveDisplayNetworkMode(publicConfig?.piNetworkMode, hostname);
  const networkCopy = getNetworkCopy(displayNetworkMode);
  const linkClass =
    'text-sm text-ink-muted hover:text-ink transition-colors text-left cursor-pointer py-0.5';

  return (
    <footer className="border-t border-subtle bg-surface-alt py-12 sm:py-14 text-ink-muted pb-24 md:pb-14">
      <div className="mx-auto max-w-7xl px-4 sm:px-6">
        <div className="grid grid-cols-1 gap-10 sm:grid-cols-2 lg:grid-cols-4">
          <div className="space-y-3">
            <button
              type="button"
              onClick={() => onNavigate('home')}
              className="font-display text-base font-bold tracking-tight text-ink cursor-pointer"
            >
              TRADE CONNECT PI
            </button>
            <p className="text-xs leading-relaxed text-ink-muted max-w-xs">
              Global Pi commerce infrastructure and payment gateway connecting shoppers, independent merchants, and WooCommerce storefronts.
            </p>
          </div>

          <div className="space-y-2.5">
            <div className="text-xs font-semibold text-ink">Shop &amp; Explore</div>
            <div className="flex flex-col gap-1.5">
              <button type="button" onClick={() => onNavigate('explore')} className={linkClass}>Explore Categories</button>
              <button type="button" onClick={() => onNavigate('listings', 'catalog')} className={linkClass}>Marketplace Catalog</button>
              <button type="button" onClick={() => onNavigate('listings', 'matching')} className={linkClass}>Post a Purchase Request</button>
              <button type="button" onClick={() => onNavigate('how-it-works')} className={linkClass}>How It Works</button>
              <button type="button" onClick={() => onNavigate('pricing')} className={linkClass}>Plans &amp; Fee Calculator</button>
            </div>
          </div>

          <div className="space-y-2.5">
            <div className="text-xs font-semibold text-ink">Businesses &amp; Orders</div>
            <div className="flex flex-col gap-1.5">
              <button type="button" onClick={() => onNavigate('register')} className={linkClass}>Create Account / Sign In</button>
              <button type="button" onClick={() => onNavigate('merchant-dashboard')} className={linkClass}>Merchant Portal</button>
              <button type="button" onClick={() => onNavigate('woocommerce')} className={linkClass}>WooCommerce Plugin</button>
              <button type="button" onClick={() => onNavigate('api-docs')} className={linkClass}>API &amp; SDK Docs</button>
              <button type="button" onClick={() => onNavigate('transactions')} className={linkClass}>My Orders &amp; Receipts</button>
              <button type="button" onClick={() => onNavigate('transactions', 'disputes')} className={linkClass}>Disputes &amp; Refunds</button>
            </div>
          </div>

          <div className="space-y-2.5">
            <div className="text-xs font-semibold text-ink">Trust &amp; Help</div>
            <div className="flex flex-col gap-1.5">
              <button type="button" onClick={() => onNavigate('ai')} className={linkClass}>TRADE CONNECT AI</button>
              <button type="button" onClick={() => onNavigate('security')} className={linkClass}>Security &amp; Buyer Protection</button>
              <button type="button" onClick={() => onNavigate('help')} className={linkClass}>Help Center &amp; FAQ</button>
              <button type="button" onClick={() => onNavigate('privacy')} className={linkClass}>Privacy Policy</button>
              <button type="button" onClick={() => onNavigate('terms')} className={linkClass}>Terms of Service</button>
              <button type="button" onClick={() => onNavigate('contact')} className={linkClass}>Contact Support</button>
            </div>
          </div>
        </div>

        <div className="mt-12 flex flex-col gap-3 border-t border-subtle pt-8 text-xs text-ink-muted sm:flex-row sm:items-center sm:justify-between">
          <span>TRADE CONNECT PI · Apache-2.0 Open Architecture</span>
          <span>{networkCopy.footerNetworkLine}</span>
        </div>
      </div>
    </footer>
  );
}
