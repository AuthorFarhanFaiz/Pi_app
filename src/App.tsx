import { lazy, Suspense, useCallback, useEffect, useState } from 'react';
import { AiContextDrawer } from './components/AiContextDrawer';
import { ErrorBoundary } from './components/ErrorBoundary';
import { Footer } from './components/Footer';
import { IdleSessionManager, type IdlePolicy } from './components/IdleSessionManager';
import { MobileBottomNav } from './components/MobileBottomNav';
import { Navbar } from './components/Navbar';
import { LoadingGrid } from './components/ui';
import { apiRequest, setCsrfToken, type AuthUser, type PageRoute } from './lib/api';
import { AiAssistantProvider } from './lib/ai-assistant';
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
  const [activeOrder, setActiveOrder] = useState<ActiveOrderState | null>(null);
  const [receipt, setReceipt] = useState<ReceiptState | null>(null);
  const [idlePolicy, setIdlePolicy] = useState<IdlePolicy>({
    timeoutSeconds: 900,
    warningSeconds: 60,
  });
  const [idleNotice, setIdleNotice] = useState('');

  useEffect(() => {
    apiRequest<{
      authenticated: boolean;
      user: AuthUser | null;
      csrfToken?: string;
      idlePolicy?: IdlePolicy;
    }>('/api/v1/auth/me')
      .then((res) => {
        if (res.csrfToken) setCsrfToken(res.csrfToken);
        if (res.idlePolicy) setIdlePolicy(res.idlePolicy);
        setUser(res.user);
      })
      .catch(() => {});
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

  const handleAuthChange = useCallback((nextUser: AuthUser | null) => {
    if (nextUser) {
      setIdleNotice('');
    }
    setUser(nextUser);
  }, []);

  const handleIdleLogout = useCallback(() => {
    setCsrfToken('');
    setUser(null);
    setIdleNotice(
      'You were automatically signed out due to inactivity to safeguard your account and wallet data.'
    );
    navigate('register', 'login');
  }, [navigate]);

  const handleManualLogout = useCallback(() => {
    setCsrfToken('');
    setUser(null);
    navigate('register', 'login');
  }, [navigate]);

  return (
    <ThemeProvider>
      <PrivacyProvider>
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
                      onReceiptReady={setReceipt}
                    />
                  )}
                  {currentPage === 'confirmation' && (
                    <ConfirmationPage receipt={receipt} onNavigate={navigate} />
                  )}
                  {currentPage === 'transactions' && (
                    <TransactionHistoryPage
                      user={user}
                      onNavigate={navigate}
                      onStartCheckout={setActiveOrder}
                      initialSubTab={routeSubTab}
                    />
                  )}
                  {currentPage === 'merchant-dashboard' && (
                    <MerchantDashboardPage
                      user={user}
                      onAuthChange={handleAuthChange}
                      onNavigate={navigate}
                      idlePolicy={idlePolicy}
                      initialSection={routeSubTab}
                    />
                  )}
                  {currentPage === 'admin' && (
                    <AdminDashboardPage user={user} onNavigate={navigate} />
                  )}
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
            <AiContextDrawer currentPage={currentPage} user={user} onNavigate={navigate} />
            <MobileBottomNav currentPage={currentPage} user={user} onNavigate={navigate} />
          </div>
        </AiAssistantProvider>
      </PrivacyProvider>
    </ThemeProvider>
  );
}
