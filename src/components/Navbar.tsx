
import { Menu, ShoppingBag, UserCircle2, X } from 'lucide-react';
import { useEffect, useState } from 'react';
import { useCart } from '../lib/cart';
import { PrivacyModeToggle } from '../lib/privacy';
import { ThemeToggle } from '../lib/theme';
import type { AuthUser, PageRoute } from '../lib/api';

interface NavbarProps {
  currentPage: PageRoute;
  onNavigate: (page: PageRoute, subTab?: string) => void;
  user: AuthUser | null;
}

export function Navbar({ currentPage, onNavigate, user }: NavbarProps) {
  const [drawerOpen, setDrawerOpen] = useState(false);
  const { cart, setDrawerOpen: setCartDrawerOpen } = useCart();

  const isAdmin = user?.role === 'ADMIN' || user?.role === 'SUPER_ADMIN';
  const isMerchant = user?.role === 'MERCHANT';

  const primaryNav: Array<{ id: PageRoute; label: string }> = [
    { id: 'listings', label: 'Marketplace' },
    { id: 'ai', label: 'AI Assistant' },
    { id: 'woocommerce', label: 'WooCommerce' },
    { id: 'api-docs', label: 'Developers' },
    { id: 'pricing', label: 'Pricing' },
  ];

  const primaryActionPage: PageRoute = isAdmin
    ? 'admin'
    : isMerchant
      ? 'merchant-dashboard'
      : user
        ? 'transactions'
        : 'register';

  const primaryActionLabel = isAdmin
    ? 'Admin Console'
    : isMerchant
      ? 'Merchant Portal'
      : user
        ? 'My Orders'
        : 'Start Selling';

  useEffect(() => {
    setDrawerOpen(false);
  }, [currentPage]);

  useEffect(() => {
    if (!drawerOpen) return;

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setDrawerOpen(false);
    };

    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [drawerOpen]);

  const handleNav = (page: PageRoute, subTab?: string) => {
    setDrawerOpen(false);
    onNavigate(page, subTab);
  };

  return (
    <header className="hidden md:block sticky top-0 z-40 border-b border-subtle bg-canvas/95 backdrop-blur-md">
      <div className="mx-auto flex h-14 sm:h-16 max-w-7xl items-center justify-between gap-3 px-4 sm:px-6">
        <button
          type="button"
          onClick={() => handleNav('home')}
          className="inline-flex items-center gap-2.5 font-display text-base sm:text-lg font-bold tracking-tight text-ink whitespace-nowrap shrink-0 cursor-pointer"
        >
          <span
            aria-hidden="true"
            className="flex h-7 w-7 items-center justify-center rounded-md border border-accent/45 bg-accent-soft font-mono text-xs font-bold text-accent"
          >
            π
          </span>
          <span>TRADE CONNECT PI</span>
        </button>

        <nav
          className="hidden xl:flex items-center gap-5 text-sm font-medium text-ink-2"
          aria-label="Primary navigation"
        >
          {primaryNav.map((item) => (
            <button
              key={item.id}
              type="button"
              onClick={() => handleNav(item.id)}
              aria-current={currentPage === item.id ? 'page' : undefined}
              className={`whitespace-nowrap shrink-0 transition-colors cursor-pointer py-1 border-b-2 ${
                currentPage === item.id
                  ? 'text-ink border-accent font-semibold'
                  : 'border-transparent hover:text-ink'
              }`}
            >
              {item.label}
            </button>
          ))}
        </nav>

        <div className="flex items-center gap-2 shrink-0">
          <button
            type="button"
            onClick={() => setCartDrawerOpen(true)}
            aria-label={`Open shopping cart (${cart.itemCount} items)`}
            className="relative inline-flex min-h-[38px] min-w-[38px] items-center justify-center gap-1.5 rounded-md border border-strong bg-surface px-2.5 py-1.5 text-xs font-medium text-ink-2 hover:border-accent hover:text-ink transition-colors cursor-pointer shrink-0"
          >
            <ShoppingBag className="h-4 w-4 text-accent" aria-hidden="true" />
            <span className="hidden sm:inline">Cart</span>
            {cart.itemCount > 0 && (
              <span className="inline-flex min-w-[1.25rem] items-center justify-center rounded-sm bg-accent-fill px-1 py-0.5 font-mono text-[10px] font-bold leading-none text-[#0B0D12]">
                {cart.itemCount}
              </span>
            )}
          </button>

          <ThemeToggle compact />

          {user ? (
            <>
              <div className="hidden xl:block">
                <PrivacyModeToggle compact />
              </div>

              {isMerchant || isAdmin ? (
                <button
                  type="button"
                  onClick={() => handleNav('transactions')}
                  className="hidden sm:inline-flex min-h-[38px] items-center justify-center rounded-md border border-strong bg-surface px-3 py-1.5 text-xs font-medium text-ink-2 hover:border-accent hover:text-ink whitespace-nowrap shrink-0 cursor-pointer"
                >
                  Orders
                </button>
              ) : null}

              <button
                type="button"
                onClick={() => handleNav('register')}
                aria-label="Account and security settings"
                className="hidden sm:inline-flex min-h-[38px] items-center justify-center gap-1.5 rounded-md border border-strong bg-surface px-3 py-1.5 text-xs font-medium text-ink-2 hover:border-accent hover:text-ink whitespace-nowrap shrink-0 cursor-pointer"
              >
                <UserCircle2 className="h-3.5 w-3.5 text-accent" />
                <span>Account</span>
              </button>

              <button
                type="button"
                onClick={() => handleNav(primaryActionPage)}
                className="inline-flex min-h-[38px] items-center justify-center rounded-md bg-accent-fill px-3.5 sm:px-4 py-1.5 text-xs font-semibold text-[#0B0D12] hover:bg-accent-fill-hover transition-colors whitespace-nowrap shrink-0 cursor-pointer"
              >
                {primaryActionLabel}
              </button>
            </>
          ) : (
            <>
              <button
                type="button"
                onClick={() => handleNav('register', 'login')}
                className="hidden sm:inline-flex min-h-[38px] items-center justify-center rounded-md border border-strong bg-surface px-3.5 py-1.5 text-xs font-medium text-ink hover:border-accent whitespace-nowrap shrink-0 cursor-pointer"
              >
                Sign In
              </button>

              <button
                type="button"
                onClick={() => handleNav('register')}
                className="inline-flex min-h-[38px] items-center justify-center rounded-md bg-accent-fill px-3.5 sm:px-4 py-1.5 text-xs font-semibold text-[#0B0D12] hover:bg-accent-fill-hover transition-colors whitespace-nowrap shrink-0 cursor-pointer"
              >
                Start Selling
              </button>
            </>
          )}

          <button
            type="button"
            onClick={() => setDrawerOpen((prev) => !prev)}
            className="xl:hidden inline-flex min-h-[40px] min-w-[40px] items-center justify-center rounded-md border border-strong p-2 text-ink hover:bg-surface-hover cursor-pointer"
            aria-label={drawerOpen ? 'Close navigation menu' : 'Open navigation menu'}
            aria-expanded={drawerOpen}
          >
            {drawerOpen ? (
              <X className="h-5 w-5" />
            ) : (
              <Menu className="h-5 w-5" />
            )}
          </button>
        </div>
      </div>

      {drawerOpen && (
        <div className="xl:hidden border-t border-subtle bg-surface px-4 py-4 max-h-[calc(100vh-3.5rem)] overflow-y-auto space-y-5 shadow-xl">
          <div className="flex items-center justify-between gap-2 rounded-lg border border-subtle bg-surface-alt px-3 py-2.5">
            <span className="text-xs font-medium text-ink-2">Appearance</span>
            <ThemeToggle />
          </div>

          <div className="space-y-1">
            <div className="px-2 pb-1 text-[11px] font-medium text-ink-muted">
              Browse &amp; Shop
            </div>

            {[
              { id: 'home' as PageRoute, label: 'Home Overview' },
              { id: 'explore' as PageRoute, label: 'Explore Categories' },
              { id: 'listings' as PageRoute, subTab: 'catalog', label: 'Marketplace Catalog' },
              { id: 'listings' as PageRoute, subTab: 'matching', label: 'Post a Purchase Request' },
              { id: 'ai' as PageRoute, label: 'TRADE CONNECT AI Assistant' },
              { id: 'how-it-works' as PageRoute, label: 'How It Works' },
            ].map((item) => (
              <button
                key={`${item.id}-${item.label}`}
                type="button"
                onClick={() => handleNav(item.id, item.subTab)}
                className={`flex min-h-[44px] w-full items-center justify-between rounded-md px-3 text-left text-sm font-medium transition-colors cursor-pointer ${
                  currentPage === item.id && (!item.subTab || item.subTab === 'catalog')
                    ? 'bg-accent-soft text-accent font-semibold'
                    : 'text-ink-2 hover:bg-surface-hover hover:text-ink'
                }`}
              >
                <span>{item.label}</span>
              </button>
            ))}
          </div>

          <div className="border-t border-subtle pt-3 space-y-1">
            <div className="px-2 pb-1 text-[11px] font-medium text-ink-muted">
              Orders, Wallet &amp; Account
            </div>

            {[
              { id: 'transactions' as PageRoute, subTab: 'all', label: 'Orders & Payment Receipts' },
              { id: 'transactions' as PageRoute, subTab: 'invoices', label: 'Open Invoices' },
              { id: 'transactions' as PageRoute, subTab: 'favorites', label: 'Saved Pi Wallets' },
              { id: 'transactions' as PageRoute, subTab: 'disputes', label: 'Disputes & Refunds' },
              {
                id: 'register' as PageRoute,
                subTab: user ? undefined : 'login',
                label: user ? 'Account & Security Settings' : 'Sign In or Create Account',
              },
            ].map((item) => (
              <button
                key={item.label}
                type="button"
                onClick={() => handleNav(item.id, item.subTab)}
                className="flex min-h-[44px] w-full items-center rounded-md px-3 text-left text-sm font-medium text-ink-2 hover:bg-surface-hover hover:text-ink cursor-pointer"
              >
                {item.label}
              </button>
            ))}
          </div>

          <div className="border-t border-subtle pt-3 space-y-1">
            <div className="px-2 pb-1 text-[11px] font-medium text-ink-muted">
              For Businesses &amp; Developers
            </div>

            {[
              { id: 'woocommerce' as PageRoute, label: 'WooCommerce Plugin' },
              { id: 'api-docs' as PageRoute, label: 'API & SDK Docs' },
              { id: 'pricing' as PageRoute, label: 'Merchant Plans & Pricing' },
              { id: 'security' as PageRoute, label: 'Security & Buyer Protection' },
              { id: 'help' as PageRoute, label: 'Help Center & FAQ' },
              { id: 'contact' as PageRoute, label: 'Contact Support' },
            ].map((item) => (
              <button
                key={item.label}
                type="button"
                onClick={() => handleNav(item.id)}
                className="flex min-h-[44px] w-full items-center rounded-md px-3 text-left text-sm font-medium text-ink-2 hover:bg-surface-hover hover:text-ink cursor-pointer"
              >
                {item.label}
              </button>
            ))}
          </div>

          {(isMerchant || isAdmin || user) && (
            <div className="border-t border-subtle pt-3 space-y-2">
              {(isMerchant || isAdmin) && (
                <button
                  type="button"
                  onClick={() => handleNav('merchant-dashboard')}
                  className="min-h-[44px] w-full rounded-md bg-accent-fill px-4 py-2.5 text-center text-xs font-semibold text-[#0B0D12]"
                >
                  Open Merchant Portal
                </button>
              )}

              {isAdmin && (
                <button
                  type="button"
                  onClick={() => handleNav('admin')}
                  className="min-h-[44px] w-full rounded-md border border-accent/45 bg-accent-soft px-4 py-2.5 text-center text-xs font-semibold text-accent"
                >
                  Open Admin Console
                </button>
              )}

              {user && (
                <div className="pt-1">
                  <PrivacyModeToggle />
                </div>
              )}
            </div>
          )}
        </div>
      )}
    </header>
  );
}
