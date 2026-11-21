import { Menu, X } from 'lucide-react';
import { useState } from 'react';
import { PrivacyModeToggle } from '../lib/privacy';
import type { AuthUser, PageRoute } from '../lib/api';

interface NavbarProps {
  currentPage: PageRoute;
  onNavigate: (page: PageRoute) => void;
  user: AuthUser | null;
}

export function Navbar({ currentPage, onNavigate, user }: NavbarProps) {
  const [mobileOpen, setMobileOpen] = useState(false);

  const navItems: Array<{ id: PageRoute; label: string }> = [
    { id: 'how-it-works', label: 'How It Works' },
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

  const handleNav = (page: PageRoute) => {
    setMobileOpen(false);
    onNavigate(page);
  };

  return (
    <header className="sticky top-0 z-40 border-b border-white/10 bg-[#0B0D12]/95 backdrop-blur-md">
      <div className="mx-auto flex max-w-7xl items-center justify-between gap-8 px-6 py-4">
        <button
          type="button"
          onClick={() => handleNav('home')}
          className="font-display text-lg font-bold tracking-tight text-[#F1F3F7] whitespace-nowrap shrink-0 cursor-pointer focus-visible:outline-2 focus-visible:outline-[#D4AF37]"
        >
          PI TRADE CONNECT
        </button>

        <nav className="hidden md:flex items-center gap-7 text-sm font-medium text-[#A3ACBE]" aria-label="Primary navigation">
          {navItems.map((item) => (
            <button
              key={item.id}
              type="button"
              onClick={() => handleNav(item.id)}
              className={`whitespace-nowrap shrink-0 transition-colors cursor-pointer pb-0.5 border-b ${
                currentPage === item.id
                  ? 'text-[#F1F3F7] border-[#D4AF37]'
                  : 'border-transparent hover:text-[#F1F3F7]'
              }`}
            >
              {item.label}
            </button>
          ))}
        </nav>

        <div className="flex items-center gap-3 shrink-0">
          {user && <PrivacyModeToggle compact />}
          <button
            type="button"
            onClick={() => handleNav(primaryActionPage)}
            className="hidden sm:inline-flex items-center justify-center rounded-md bg-[#D4AF37] px-4 py-2 text-xs font-semibold text-[#0B0D12] hover:bg-[#E5C158] transition-colors whitespace-nowrap shrink-0 cursor-pointer focus-visible:outline-2 focus-visible:outline-white"
          >
            {primaryActionLabel}
          </button>

          <button
            type="button"
            onClick={() => setMobileOpen((prev) => !prev)}
            className="md:hidden inline-flex items-center justify-center rounded-md border border-white/15 p-2 text-[#F1F3F7] hover:bg-white/5"
            aria-label="Toggle navigation menu"
          >
            {mobileOpen ? <X className="h-5 w-5" /> : <Menu className="h-5 w-5" />}
          </button>
        </div>
      </div>

      {mobileOpen && (
        <div className="md:hidden border-t border-white/10 bg-[#111520] px-6 py-4 space-y-3">
          {navItems.map((item) => (
            <button
              key={item.id}
              type="button"
              onClick={() => handleNav(item.id)}
              className="block w-full text-left py-2 text-sm font-medium text-[#D1D7E3] hover:text-white"
            >
              {item.label}
            </button>
          ))}
          {user && (
            <div className="pt-1">
              <PrivacyModeToggle />
            </div>
          )}
          <button
            type="button"
            onClick={() => handleNav(primaryActionPage)}
            className="block w-full rounded-md bg-[#D4AF37] px-4 py-2.5 text-center text-xs font-semibold text-[#0B0D12]"
          >
            {primaryActionLabel}
          </button>
        </div>
      )}
    </header>
  );
}
