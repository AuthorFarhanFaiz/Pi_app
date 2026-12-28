import { lazy, Suspense, useCallback, useEffect, useRef, useState } from 'react';
import { AiContextDrawer } from './components/AiContextDrawer';
import { CartDrawer } from './components/CartDrawer';
import { ErrorBoundary } from './components/ErrorBoundary';
import { Footer } from './components/Footer';
import { IdleSessionManager, type IdlePolicy } from './components/IdleSessionManager';
import { MobileBottomNav } from './components/MobileBottomNav';
import { Navbar } from './components/Navbar';
import { Button, LoadingGrid } from './components/ui';
import {
  apiRequest,
  onAuthInvalidation,
  setCsrfToken,
  setWebViewSessionToken,
  type AuthUser,
  type PageRoute,
} from './lib/api';
import { AiAssistantProvider } from './lib/ai-assistant';
import { CartProvider, type CartCheckoutOrderResult } from './lib/cart';
import { PublicPiConfigProvider } from './lib/network';
import { PrivacyProvider } from './lib/privacy';
import { ThemeProvider } from './lib/theme';
import { getRouteTitle, parsePathToRoute, routeToPath } from './lib/router';
import {
  ApiDocsPage,
  ContactSupportPage,
  HelpCenterPage,
  HomePage,
  HowItWorksPage,
  LegalPage,
  PricingPage,
  SecurityAndCompliancePage,
  WooCommercePage,
} from './pages/HomeAndInfoPages';
import { NotFoundPage } from './pages/NotFoundPage';
const PiRecipientClaimPage = lazy(() => import('./pages/PiRecipientClaimPage').then((m) => ({ default: m.PiRecipientClaimPage })));
import type { ActiveOrderState, ReceiptState } from './pages/CommercePages';

const ExplorePage = lazy(() =>
  import('./pages/ExplorePage').then((m) => ({ default: m.ExplorePage }))
);
const ListingsAndMatchingPage = lazy(() =>
  import('./pages/CommercePages').then((m) => ({ default: m.ListingsAndMatchingPage }))
);
const CheckoutPage = lazy(() =>
  import('./pages/CommercePages').then((m) => ({ default: m.CheckoutPage }))
);
const ConfirmationPage = lazy(() =>
  import('./pages/CommercePages').then((m) => ({ default: m.ConfirmationPage }))
);
const TransactionHistoryPage = lazy(() =>
  import('./pages/CommercePages').then((m) => ({ default: m.TransactionHistoryPage }))
);
const AuthRegisterPage = lazy(() =>
  import('./pages/PortalPages').then((m) => ({ default: m.AuthRegisterPage }))
);
const PiOAuthCallbackPage = lazy(() =>
  import('./pages/PortalPages').then((m) => ({ default: m.PiOAuthCallbackPage }))
);
const MerchantDashboardPage = lazy(() =>
  import('./pages/PortalPages').then((m) => ({ default: m.MerchantDashboardPage }))
);
const AdminDashboardPage = lazy(() =>
  import('./pages/PortalPages').then((m) => ({ default: m.AdminDashboardPage }))
);
const AiAssistantPage = lazy(() =>
  import('./pages/AiAssistantPage').then((m) => ({ default: m.AiAssistantPage }))
);

function RouteLoadingFallback() {
  return (
    <div className="mx-auto max-w-7xl px-4 sm:px-6 py-14 space-y-6">
      <div className="space-y-2 animate-pulse">
        <div className="h-3 w-36 rounded bg-surface-alt" />
        <div className="h-8 w-72 rounded bg-surface-alt" />
      </div>
      <LoadingGrid rows={3} />
    </div>
  );
}

export default function App() {
  const initialRoute =
    typeof window !== 'undefined'
      ? parsePathToRoute(window.location.pathname, window.location.search)
      : { page: 'home' as PageRoute };

  const [currentPage, setCurrentPage] = useState<PageRoute>(initialRoute.page);
  const [lastVisitedRoute, setLastVisitedRoute] = useState<PageRoute>(
    initialRoute.page === 'ai' ? 'home' : initialRoute.page
  );
  const [routeSubTab, setRouteSubTab] = useState<string | undefined>(initialRoute.subTab);
  const [user, setUser] = useState<AuthUser | null>(null);
  const [authHydrated, setAuthHydrated] = useState(false);
  const [activeOrder, setActiveOrderState] = useState<ActiveOrderState | null>(() => {
    if (typeof window === 'undefined') return null;
    try {
      const raw = window.sessionStorage.getItem('ptc_active_checkout_order');
      if (!raw) return null;
      const parsed = JSON.parse(raw) as ActiveOrderState;
      return parsed && typeof parsed.id === 'string' && typeof parsed.orderReference === 'string' ? parsed : null;
    } catch {
      return null;
    }
  });
  const [receipt, setReceipt] = useState<ReceiptState | null>(null);
  const [checkoutQueue, setCheckoutQueue] = useState<ActiveOrderState[]>([]);
  const [idlePolicy, setIdlePolicy] = useState<IdlePolicy>({
    timeoutSeconds: 900,
    warningSeconds: 60,
  });
  const [idleNotice, setIdleNotice] = useState('');

  const setActiveOrder = useCallback((next: ActiveOrderState | null) => {
    setActiveOrderState(next);
    if (typeof window === 'undefined') return;
    try {
      if (next) {
        window.sessionStorage.setItem('ptc_active_checkout_order', JSON.stringify(next));
      } else {
        window.sessionStorage.removeItem('ptc_active_checkout_order');
      }
    } catch {
      // Ignore storage quota errors
    }
  }, []);

  const handleReceiptReady = useCallback(
    (nextReceipt: ReceiptState) => {
      setReceipt(nextReceipt);
      setActiveOrder(null);
    },
    [setActiveOrder]
  );

  const userRef = useRef<AuthUser | null>(user);
  userRef.current = user;
  const currentPageRef = useRef<PageRoute>(currentPage);
  currentPageRef.current = currentPage;
  const authGenerationRef = useRef(0);

  useEffect(() => {
    let active = true;
    const startGen = authGenerationRef.current;
    apiRequest<{
      authenticated: boolean;
      user: AuthUser | null;
      csrfToken?: string;
      idlePolicy?: IdlePolicy;
      sessionExpiredReason?: string;
    }>('/api/v1/auth/me')
      .then((res) => {
        if (!active || authGenerationRef.current !== startGen) return;
        if (res.csrfToken) setCsrfToken(res.csrfToken);
        if (res.idlePolicy) setIdlePolicy(res.idlePolicy);
        if (!res.user) {
          setWebViewSessionToken('');
        }
        setUser(res.user);
        if (!res.user && res.sessionExpiredReason === 'SESSION_IDLE_EXPIRED') {
          setIdleNotice(
            'You were signed out automatically due to inactivity to safeguard your account and wallet data.'
          );
        }
      })
      .catch(() => {})
      .finally(() => {
        if (active) setAuthHydrated(true);
      });
    return () => {
      active = false;
    };
  }, []);

  useEffect(() => {
    document.title = getRouteTitle(currentPage);
  }, [currentPage]);

  useEffect(() => {
    const handlePopState = () => {
      const matched = parsePathToRoute(window.location.pathname, window.location.search);
      setCurrentPage(matched.page);
      setRouteSubTab(matched.subTab);
    };
    window.addEventListener('popstate', handlePopState);
    return () => window.removeEventListener('popstate', handlePopState);
  }, []);

  const navigate = useCallback((page: PageRoute, subTab?: string) => {
    setCurrentPage((prev) => {
      if (page === 'ai' && prev !== 'ai') {
        setLastVisitedRoute(prev);
      } else if (page !== 'ai') {
        setLastVisitedRoute(page);
      }
      return page;
    });
    setRouteSubTab(subTab);
    if (typeof window !== 'undefined') {
      const targetUrl = routeToPath(page, subTab);
      const currentFull = `${window.location.pathname}${window.location.search}`;
      if (targetUrl !== currentFull && page !== 'not-found') {
        window.history.pushState({ page, subTab }, '', targetUrl);
      }
      window.scrollTo({ top: 0, behavior: 'smooth' });
    }
  }, []);

  const handleAuthChange = useCallback(
    (nextUser: AuthUser | null) => {
      authGenerationRef.current += 1;
      if (nextUser) {
        setIdleNotice('');
      } else {
        setWebViewSessionToken('');
        setActiveOrder(null);
      }
      setUser(nextUser);
    },
    [setActiveOrder]
  );

  const handleIdleLogout = useCallback(() => {
    authGenerationRef.current += 1;
    setCsrfToken('');
    setWebViewSessionToken('');
    setUser(null);
    setActiveOrder(null);
    setIdleNotice(
      'You were automatically signed out due to inactivity to safeguard your account and wallet data.'
    );
    navigate('register', 'login');
  }, [navigate, setActiveOrder]);

  const handleManualLogout = useCallback(() => {
    authGenerationRef.current += 1;
    setCsrfToken('');
    setWebViewSessionToken('');
    setUser(null);
    setActiveOrder(null);
    navigate('register', 'login');
  }, [navigate, setActiveOrder]);

  useEffect(() => {
    return onAuthInvalidation((evt) => {
      authGenerationRef.current += 1;
      setCsrfToken('');
      setWebViewSessionToken('');
      if (userRef.current !== null) {
        setUser(null);
        setIdleNotice(
          evt.code === 'SESSION_IDLE_EXPIRED'
            ? 'You were signed out automatically due to inactivity to safeguard your account and wallet data.'
            : 'Your session is no longer active or was revoked. Please sign in to continue.'
        );
        if (currentPageRef.current === 'merchant-dashboard' || currentPageRef.current === 'admin') {
          navigate('register', 'login');
        }
      }
    });
  }, [navigate]);

  const handleOrdersCreated = useCallback(
    (orders: CartCheckoutOrderResult[]) => {
      if (!orders.length) return;
      const [first, ...rest] = orders;
      setActiveOrder(first as ActiveOrderState);
      setCheckoutQueue(rest as ActiveOrderState[]);
      navigate('checkout');
    },
    [navigate, setActiveOrder]
  );

  const handleAdvanceQueuedOrder = useCallback(() => {
    if (checkoutQueue.length === 0) return;
    const [next, ...rest] = checkoutQueue;
    setActiveOrder(next);
    setCheckoutQueue(rest);
    navigate('checkout');
  }, [checkoutQueue, navigate, setActiveOrder]);

  return (
    <ThemeProvider>
      <PublicPiConfigProvider>
        <PrivacyProvider>
          <CartProvider userId={user?.id}>
          <AiAssistantProvider user={user} currentPage={currentPage}>
            <div className="flex min-h-screen flex-col bg-canvas text-ink">
              <Navbar currentPage={currentPage} onNavigate={navigate} user={user} />

              <IdleSessionManager
                user={user}
                serverPolicy={idlePolicy}
                onIdleLogout={handleIdleLogout}
                onManualLogout={handleManualLogout}
              />

              <main className="flex-1">
                {checkoutQueue.length > 0 && currentPage !== 'checkout' && (
                  <div className="border-b border-accent/35 bg-accent-soft px-4 py-3">
                    <div className="mx-auto flex max-w-7xl flex-wrap items-center justify-between gap-3 text-xs">
                      <span className="font-medium text-ink">
                        You have <strong>{checkoutQueue.length}</strong> remaining merchant order
                        {checkoutQueue.length === 1 ? '' : 's'} queued from your multi-merchant cart checkout.
                      </span>
                      <div className="flex items-center gap-2">
                        <Button type="button" size="sm" onClick={handleAdvanceQueuedOrder}>
                          Continue Next Merchant Payment
                        </Button>
                        <Button
                          type="button"
                          size="sm"
                          variant="ghost"
                          onClick={() => setCheckoutQueue([])}
                        >
                          Dismiss
                        </Button>
                      </div>
                    </div>
                  </div>
                )}
                <ErrorBoundary
                  key={`${currentPage}:${routeSubTab || ''}`}
                  fallbackTitle="This page encountered a display error"
                  onResetHome={() => navigate('home')}
                >
                  <Suspense fallback={<RouteLoadingFallback />}>
                  {currentPage === 'home' && <HomePage onNavigate={navigate} />}
                  {currentPage === 'explore' && <ExplorePage user={user} onNavigate={navigate} />}
                  {currentPage === 'how-it-works' && <HowItWorksPage onNavigate={navigate} />}
                  {currentPage === 'woocommerce' && <WooCommercePage onNavigate={navigate} />}
                  {currentPage === 'api-docs' && <ApiDocsPage onNavigate={navigate} />}
                  {currentPage === 'pricing' && <PricingPage onNavigate={navigate} />}
                  {currentPage === 'security' && <SecurityAndCompliancePage onNavigate={navigate} />}
                  {currentPage === 'help' && <HelpCenterPage onNavigate={navigate} />}
                  {currentPage === 'privacy' && <LegalPage mode="privacy" onNavigate={navigate} />}
                  {currentPage === 'terms' && <LegalPage mode="terms" onNavigate={navigate} />}
                  {currentPage === 'contact' && <ContactSupportPage onNavigate={navigate} />}
                  {currentPage === 'register' && (
                    <AuthRegisterPage
                      user={user}
                      onAuthChange={handleAuthChange}
                      onNavigate={navigate}
                      idlePolicy={idlePolicy}
                      sessionNotice={idleNotice}
                      onClearSessionNotice={() => setIdleNotice('')}
                      initialTab={routeSubTab}
                    />
                  )}
                  {currentPage === 'recipient-claim' && <PiRecipientClaimPage token={routeSubTab || ''} />}
                  {currentPage === 'signin-callback' && (
                    <PiOAuthCallbackPage
                      currentUser={user}
                      onAuthChange={handleAuthChange}
                      onNavigate={navigate}
                    />
                  )}
                  {currentPage === 'listings' && (
                    <ListingsAndMatchingPage
                      user={user}
                      onNavigate={navigate}
                      onStartCheckout={setActiveOrder}
                      initialTab={routeSubTab}
                    />
                  )}
                  {currentPage === 'checkout' && (
                    <CheckoutPage
                      order={activeOrder}
                      onNavigate={navigate}
                      onReceiptReady={handleReceiptReady}
                      onOrderCancelled={() => {
                        if (checkoutQueue.length > 0) {
                          const [next, ...rest] = checkoutQueue;
                          setActiveOrder(next);
                          setCheckoutQueue(rest);
                        } else {
                          setActiveOrder(null);
                        }
                      }}
                    />
                  )}
                  {currentPage === 'confirmation' && (
                    <ConfirmationPage receipt={receipt} onNavigate={navigate} />
                  )}
                  {currentPage === 'transactions' &&
                    (!authHydrated ? (
                      <RouteLoadingFallback />
                    ) : (
                      <TransactionHistoryPage
                        user={user}
                        onNavigate={navigate}
                        onStartCheckout={setActiveOrder}
                        initialSubTab={routeSubTab}
                      />
                    ))}
                  {currentPage === 'merchant-dashboard' &&
                    (!authHydrated ? (
                      <RouteLoadingFallback />
                    ) : (
                      <MerchantDashboardPage
                        user={user}
                        onAuthChange={handleAuthChange}
                        onNavigate={navigate}
                        idlePolicy={idlePolicy}
                        initialSection={routeSubTab}
                      />
                    ))}
                  {currentPage === 'admin' &&
                    (!authHydrated ? (
                      <RouteLoadingFallback />
                    ) : (
                      <AdminDashboardPage user={user} onNavigate={navigate} />
                    ))}
                  {currentPage === 'ai' && (
                    <AiAssistantPage
                      user={user}
                      onNavigate={navigate}
                      initialSubTab={routeSubTab}
                      lastVisitedRoute={lastVisitedRoute}
                    />
                  )}
                  {currentPage === 'not-found' && <NotFoundPage onNavigate={navigate} />}
                </Suspense>
              </ErrorBoundary>
            </main>

            <Footer onNavigate={navigate} />
            <CartDrawer
              user={user}
              onNavigate={navigate}
              onOrdersCreated={handleOrdersCreated}
            />
            <AiContextDrawer currentPage={currentPage} user={user} onNavigate={navigate} />
            <MobileBottomNav currentPage={currentPage} user={user} onNavigate={navigate} />
          </div>
          </AiAssistantProvider>
        </CartProvider>
      </PrivacyProvider>
      </PublicPiConfigProvider>
    </ThemeProvider>
  );
}
