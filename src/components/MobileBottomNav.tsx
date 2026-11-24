import { useEffect, useState } from 'react';
import { Compass, Home, Menu, Receipt, ShoppingBag, Store, X } from 'lucide-react';
import type { AuthUser, PageRoute } from '../lib/api';
import { PrivacyModeToggle } from '../lib/privacy';

interface MobileBottomNavProps {
  currentPage: PageRoute;
  user: AuthUser | null;
  onNavigate: (page: PageRoute, subTab?: string) => void;
}

export function MobileBottomNav({ currentPage, user, onNavigate }: MobileBottomNavProps) {
  const [sheetOpen, setSheetOpen] = useState(false);
  const isAdmin = user?.role === 'ADMIN' || user?.role === 'SUPER_ADMIN';
  const isMerchant = user?.role === 'MERCHANT';

  useEffect(() => {
    setSheetOpen(false);
  }, [currentPage]);

  useEffect(() => {
    if (!sheetOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setSheetOpen(false);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [sheetOpen]);

  const handleGo = (page: PageRoute, subTab?: string) => {
    setSheetOpen(false);
    onNavigate(page, subTab);
  };

  const fourthTab: { page: PageRoute; label: string; Icon: typeof Store } = isMerchant
    ? { page: 'merchant-dashboard', label: 'Business', Icon: Store }
    : { page: 'transactions', label: 'Orders', Icon: Receipt };

  const tabs: Array<{ page: PageRoute | 'menu'; label: string; Icon: typeof Home }> = [
    { page: 'home', label: 'Home', Icon: Home },
    { page: 'explore', label: 'Explore', Icon: Compass },
    { page: 'listings', label: 'Shop', Icon: ShoppingBag },
    { page: fourthTab.page, label: fourthTab.label, Icon: fourthTab.Icon },
    { page: 'menu', label: 'More', Icon: Menu },
  ];

  return (
    <>
      <nav
        aria-label="Mobile quick navigation"
        className="md:hidden fixed bottom-0 left-0 right-0 z-40 border-t border-white/10 bg-[#0B0D12]/95 backdrop-blur-md pb-safe"
      >
        <div className="grid h-16 grid-cols-5 items-center">
          {tabs.map((tab) => {
            const active = tab.page === 'menu' ? sheetOpen : currentPage === tab.page;
            const Icon = tab.Icon;
            return (
              <button
                key={tab.label}
                type="button"
                onClick={() => {
                  if (tab.page === 'menu') {
                    setSheetOpen((prev) => !prev);
                  } else {
                    handleGo(tab.page);
                  }
                }}
                aria-current={tab.page !== 'menu' && active ? 'page' : undefined}
                className={`flex min-h-[44px] flex-col items-center justify-center gap-1 px-1 transition-colors cursor-pointer ${
                  active ? 'text-[#D4AF37]' : 'text-[#9AA3B5] hover:text-[#F1F3F7]'
                }`}
              >
                <Icon className="h-5 w-5 shrink-0" aria-hidden="true" />
                <span className="text-[10px] font-medium leading-none tracking-tight">{tab.label}</span>
              </button>
            );
          })}
        </div>
      </nav>

      {sheetOpen && (
        <div
          className="md:hidden fixed inset-0 z-50 flex items-end bg-black/70 backdrop-blur-sm"
          onClick={() => setSheetOpen(false)}
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-label="All navigation shortcuts"
            onClick={(e) => e.stopPropagation()}
            className="w-full max-h-[82vh] overflow-y-auto rounded-t-2xl border-t border-white/15 bg-[#121620] p-5 pb-8 space-y-5"
          >
            <div className="mx-auto h-1 w-10 rounded-full bg-white/20" aria-hidden="true" />
            <div className="flex items-center justify-between">
              <div>
                <div className="text-xs font-medium text-[#D4AF37]">TRADE CONNECT PI</div>
                <h2 className="font-display text-lg font-bold text-[#F1F3F7]">All Destinations</h2>
              </div>
              <button
                type="button"
                aria-label="Close navigation sheet"
                onClick={() => setSheetOpen(false)}
                className="min-h-[40px] min-w-[40px] flex items-center justify-center rounded-md text-[#9AA3B5] hover:bg-white/5 hover:text-white cursor-pointer"
              >
                <X className="h-5 w-5" />
              </button>
            </div>

            {user && (
              <div className="flex items-center justify-between rounded-lg border border-white/10 bg-[#0B0D12] px-3.5 py-2.5">
                <div className="min-w-0">
                  <div className="text-xs font-semibold text-[#F1F3F7] truncate">{user.fullName}</div>
                  <div className="text-[11px] text-[#9AA3B5] truncate">
                    {user.email || (user.piUsername ? `@${user.piUsername}` : 'Pi Pioneer Account')}
                  </div>
                </div>
                <PrivacyModeToggle compact />
              </div>
            )}

            <div className="grid grid-cols-1 gap-4 text-sm">
              <div className="space-y-1">
                <div className="text-[11px] font-medium text-[#7E8799]">Assistant, Buyer &amp; Orders</div>
                <button type="button" onClick={() => handleGo('ai')} className="flex min-h-[44px] w-full items-center rounded-md px-3 text-left text-[#D4AF37] font-semibold hover:bg-white/5 cursor-pointer">
                  TRADE CONNECT AI Assistant
                </button>
                <button type="button" onClick={() => handleGo('listings', 'matching')} className="flex min-h-[44px] w-full items-center rounded-md px-3 text-left text-[#F1F3F7] hover:bg-white/5 cursor-pointer">
                  Post Purchase Request
                </button>
                <button type="button" onClick={() => handleGo('transactions', 'all')} className="flex min-h-[44px] w-full items-center rounded-md px-3 text-left text-[#F1F3F7] hover:bg-white/5 cursor-pointer">
                  Orders &amp; Payment History
                </button>
                <button type="button" onClick={() => handleGo('transactions', 'favorites')} className="flex min-h-[44px] w-full items-center rounded-md px-3 text-left text-[#F1F3F7] hover:bg-white/5 cursor-pointer">
                  Saved Pi Wallets
                </button>
                <button type="button" onClick={() => handleGo('transactions', 'disputes')} className="flex min-h-[44px] w-full items-center rounded-md px-3 text-left text-[#F1F3F7] hover:bg-white/5 cursor-pointer">
                  Disputes &amp; Refunds
                </button>
              </div>

              <div className="space-y-1 border-t border-white/10 pt-3">
                <div className="text-[11px] font-medium text-[#7E8799]">Business &amp; Store Integrations</div>
                <button type="button" onClick={() => handleGo(isMerchant || isAdmin ? 'merchant-dashboard' : 'register')} className="flex min-h-[44px] w-full items-center rounded-md px-3 text-left text-[#D4AF37] font-semibold hover:bg-white/5 cursor-pointer">
                  {isMerchant || isAdmin ? 'Open Merchant Portal' : 'Start Selling / Merchant Sign In'}
                </button>
                <button type="button" onClick={() => handleGo('woocommerce')} className="flex min-h-[44px] w-full items-center rounded-md px-3 text-left text-[#F1F3F7] hover:bg-white/5 cursor-pointer">
                  WooCommerce Plugin
                </button>
                <button type="button" onClick={() => handleGo('api-docs')} className="flex min-h-[44px] w-full items-center rounded-md px-3 text-left text-[#F1F3F7] hover:bg-white/5 cursor-pointer">
                  Developers &amp; API Reference
                </button>
                <button type="button" onClick={() => handleGo('pricing')} className="flex min-h-[44px] w-full items-center rounded-md px-3 text-left text-[#F1F3F7] hover:bg-white/5 cursor-pointer">
                  Merchant Plans &amp; Fee Calculator
                </button>
              </div>

              <div className="space-y-1 border-t border-white/10 pt-3">
                <div className="text-[11px] font-medium text-[#7E8799]">Account, Support &amp; Governance</div>
                <button type="button" onClick={() => handleGo('register', user ? undefined : 'login')} className="flex min-h-[44px] w-full items-center rounded-md px-3 text-left text-[#F1F3F7] hover:bg-white/5 cursor-pointer">
                  {user ? 'Account & Passkey Security' : 'Sign In'}
                </button>
                {isAdmin && (
                  <button type="button" onClick={() => handleGo('admin')} className="flex min-h-[44px] w-full items-center rounded-md px-3 text-left text-[#D4AF37] font-semibold hover:bg-white/5 cursor-pointer">
                    Admin Console
                  </button>
                )}
                <button type="button" onClick={() => handleGo('how-it-works')} className="flex min-h-[44px] w-full items-center rounded-md px-3 text-left text-[#A3ACBE] hover:bg-white/5 cursor-pointer">
                  How It Works
                </button>
                <button type="button" onClick={() => handleGo('security')} className="flex min-h-[44px] w-full items-center rounded-md px-3 text-left text-[#A3ACBE] hover:bg-white/5 cursor-pointer">
                  Security &amp; Protection
                </button>
                <button type="button" onClick={() => handleGo('help')} className="flex min-h-[44px] w-full items-center rounded-md px-3 text-left text-[#A3ACBE] hover:bg-white/5 cursor-pointer">
                  Help Center &amp; FAQ
                </button>
                <button type="button" onClick={() => handleGo('contact')} className="flex min-h-[44px] w-full items-center rounded-md px-3 text-left text-[#A3ACBE] hover:bg-white/5 cursor-pointer">
                  Contact Support
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
    </>
  );
}
