import { Menu, X } from 'lucide-react';
import { useEffect, useState } from 'react';
import { PrivacyModeToggle } from '../lib/privacy';
import type { AuthUser, PageRoute } from '../lib/api';

interface NavbarProps {
  currentPage: PageRoute;
  onNavigate: (page: PageRoute, subTab?: string) => void;
  user: AuthUser | null;
}

export function Navbar({ currentPage, onNavigate, user }: NavbarProps) {
  const [mobileOpen, setMobileOpen] = useState(false);

  const navItems: Array<{ id: PageRoute; label: string }> = [
    { id: 'explore', label: 'Explore' },
    { id: 'listings', label: 'Marketplace' },
    { id: 'woocommerce', label: 'WooCommerce' },
    { id: 'api-docs', label: 'Developers' },
    { id: 'pricing', label: 'Pricing' },
  ];

  const primaryActionPage: PageRoute = user
    ? user.role === 'ADMIN' || user.role === 'SUPER_ADMIN'
      ? 'admin'
      : user.role === 'MERCHANT'
        ? 'merchant-dashboard'
        : 'transactions'
    : 'register';

  const primaryActionLabel = user
    ? user.role === 'ADMIN' || user.role === 'SUPER_ADMIN'
      ? 'Admin Console'
      : user.role === 'MERCHANT'
        ? 'Merchant Portal'
        : 'My Orders'
    : 'Merchant Access';

  useEffect(() => {
    setMobileOpen(false);
  }, [currentPage]);

  const handleNav = (page: PageRoute, subTab?: string) => {
    setMobileOpen(false);
    onNavigate(page, subTab);
  };

  return (
    <header className="sticky top-0 z-40 border-b border-white/10 bg-[#0B0D12]/95 backdrop-blur-md">
      <div className="mx-auto flex h-14 sm:h-16 max-w-7xl items-center justify-between gap-4 px-4 sm:px-6">
        <button
          type="button"
          onClick={() => handleNav('home')}
          className="font-display text-base sm:text-lg font-bold tracking-tight text-[#F1F3F7] whitespace-nowrap shrink-0 cursor-pointer"
        >
          PI TRADE CONNECT
        </button>

        <nav
          className="hidden lg:flex items-center gap-6 text-sm font-medium text-[#A3ACBE]"
          aria-label="Primary navigation"
        >
          {navItems.map((item) => (
            <button
              key={item.id}
              type="button"
              onClick={() => handleNav(item.id)}
              aria-current={currentPage === item.id ? 'page' : undefined}
              className={`whitespace-nowrap shrink-0 transition-colors cursor-pointer py-1 border-b-2 ${
                currentPage === item.id
                  ? 'text-[#F1F3F7] border-[#D4AF37]'
                  : 'border-transparent hover:text-[#F1F3F7]'
              }`}
            >
              {item.label}
            </button>
          ))}
        </nav>

        <div className="flex items-center gap-2.5 shrink-0">
          {user && (
            <div className="hidden sm:block">
              <PrivacyModeToggle compact />
            </div>
          )}
          <button
            type="button"
            onClick={() => handleNav(primaryActionPage)}
            className="hidden sm:inline-flex items-center justify-center rounded-md bg-[#D4AF37] px-4 py-2 text-xs font-semibold text-[#0B0D12] hover:bg-[#E5C158] transition-colors whitespace-nowrap shrink-0 cursor-pointer"
          >
            {primaryActionLabel}
          </button>

          <button
            type="button"
            onClick={() => setMobileOpen((prev) => !prev)}
            className="lg:hidden inline-flex min-h-[40px] min-w-[40px] items-center justify-center rounded-md border border-white/15 p-2 text-[#F1F3F7] hover:bg-white/5 cursor-pointer"
            aria-label={mobileOpen ? 'Close navigation menu' : 'Open navigation menu'}
            aria-expanded={mobileOpen}
          >
            {mobileOpen ? <X className="h-5 w-5" /> : <Menu className="h-5 w-5" />}
          </button>
        </div>
      </div>

      {mobileOpen && (
        <div className="lg:hidden border-t border-white/10 bg-[#10141E] px-4 py-4 max-h-[calc(100vh-3.5rem)] overflow-y-auto space-y-4">
          <div className="space-y-1">
            <div className="px-2 pb-1 text-[11px] font-medium text-[#7E8799]">Platform Navigation</div>
            {[
              { id: 'home' as PageRoute, label: 'Home Overview' },
              ...navItems,
              { id: 'how-it-works' as PageRoute, label: 'How It Works' },
              { id: 'security' as PageRoute, label: 'Security & Compliance' },
              { id: 'help' as PageRoute, label: 'Help Center & FAQ' },
              { id: 'contact' as PageRoute, label: 'Contact & Support' },
            ].map((item) => (
              <button
                key={item.id}
                type="button"
                onClick={() => handleNav(item.id)}
                className={`flex min-h-[44px] w-full items-center justify-between rounded-md px-3 text-left text-sm font-medium transition-colors cursor-pointer ${
                  currentPage === item.id
                    ? 'bg-[#D4AF37]/12 text-[#D4AF37]'
                    : 'text-[#D1D7E3] hover:bg-white/5 hover:text-white'
                }`}
              >
                <span>{item.label}</span>
              </button>
            ))}
          </div>

          <div className="border-t border-white/10 pt-3 space-y-2">
            <div className="px-2 text-[11px] font-medium text-[#7E8799]">Portals & Account</div>
            <div className="grid grid-cols-1 gap-2">
              <button
                type="button"
                onClick={() => handleNav('transactions')}
                className="min-h-[44px] rounded-md border border-white/15 bg-[#0B0D12] px-3 text-left text-xs font-medium text-[#F1F3F7]"
              >
                Buyer Order History, Disputes &amp; Invoices
              </button>
              <button
                type="button"
                onClick={() => handleNav(primaryActionPage)}
                className="min-h-[44px] w-full rounded-md bg-[#D4AF37] px-4 py-2.5 text-center text-xs font-semibold text-[#0B0D12]"
              >
                {primaryActionLabel}
              </button>
            </div>
            {user && (
              <div className="pt-1">
                <PrivacyModeToggle />
              </div>
            )}
          </div>
        </div>
      )}
    </header>
  );
}
