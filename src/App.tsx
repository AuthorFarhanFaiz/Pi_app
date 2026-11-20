import { useEffect, useState } from 'react';
import { Navbar } from './components/Navbar';
import { Footer } from './components/Footer';
import { apiRequest, setCsrfToken, type AuthUser, type PageRoute } from './lib/api';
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
import {
  CheckoutPage,
  ConfirmationPage,
  ListingsAndMatchingPage,
  TransactionHistoryPage,
  type ActiveOrderState,
  type ReceiptState,
} from './pages/CommercePages';
import {
  AdminDashboardPage,
  AuthRegisterPage,
  MerchantDashboardPage,
} from './pages/PortalPages';

export default function App() {
  const [currentPage, setCurrentPage] = useState<PageRoute>('home');
  const [user, setUser] = useState<AuthUser | null>(null);
  const [activeOrder, setActiveOrder] = useState<ActiveOrderState | null>(null);
  const [receipt, setReceipt] = useState<ReceiptState | null>(null);

  useEffect(() => {
    apiRequest<{ authenticated: boolean; user: AuthUser | null; csrfToken?: string }>('/api/v1/auth/me')
      .then((res) => {
        if (res.csrfToken) setCsrfToken(res.csrfToken);
        setUser(res.user);
      })
      .catch(() => {});
  }, []);

  const navigate = (page: PageRoute) => {
    setCurrentPage(page);
    window.scrollTo({ top: 0, behavior: 'smooth' });
  };

  return (
    <div className="flex min-h-screen flex-col bg-[#0B0D12] text-[#F1F3F7]">
      <Navbar currentPage={currentPage} onNavigate={navigate} user={user} />

      <main className="flex-1">
        {currentPage === 'home' && <HomePage onNavigate={navigate} />}
        {currentPage === 'how-it-works' && <HowItWorksPage onNavigate={navigate} />}
        {currentPage === 'woocommerce' && <WooCommercePage onNavigate={navigate} />}
        {currentPage === 'api-docs' && <ApiDocsPage />}
        {currentPage === 'pricing' && <PricingPage onNavigate={navigate} />}
        {currentPage === 'security' && <SecurityAndCompliancePage />}
        {currentPage === 'help' && <HelpCenterPage onNavigate={navigate} />}
        {currentPage === 'privacy' && <LegalPage mode="privacy" />}
        {currentPage === 'terms' && <LegalPage mode="terms" />}
        {currentPage === 'contact' && <ContactSupportPage />}
        {currentPage === 'register' && (
          <AuthRegisterPage user={user} onAuthChange={setUser} onNavigate={navigate} />
        )}
        {currentPage === 'listings' && (
          <ListingsAndMatchingPage
            user={user}
            onNavigate={navigate}
            onStartCheckout={setActiveOrder}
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
          />
        )}
        {currentPage === 'merchant-dashboard' && (
          <MerchantDashboardPage user={user} onAuthChange={setUser} onNavigate={navigate} />
        )}
        {currentPage === 'admin' && (
          <AdminDashboardPage user={user} onNavigate={navigate} />
        )}
      </main>

      <Footer onNavigate={navigate} />
    </div>
  );
}
