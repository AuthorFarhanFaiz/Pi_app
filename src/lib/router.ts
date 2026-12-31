import type { PageRoute } from './api';

export interface RouteMatch {
  page: PageRoute;
  subTab?: string;
}

const ROUTE_TITLES: Record<PageRoute, string> = {
  home: 'TRADE CONNECT PI — Buy, Sell & Connect Stores with Pi',
  ai: 'TRADE CONNECT AI — Intelligent Commerce Assistant — TRADE CONNECT PI',
  explore: 'Explore Categories & Store Integrations — TRADE CONNECT PI',
  'how-it-works': 'How It Works — TRADE CONNECT PI',
  listings: 'Marketplace & Buyer Requests — TRADE CONNECT PI',
  woocommerce: 'WooCommerce Pi Payment Plugin — TRADE CONNECT PI',
  'api-docs': 'Developers & REST SDK Reference — TRADE CONNECT PI',
  pricing: 'Merchant Plans & Fee Calculator — TRADE CONNECT PI',
  register: 'Account & Sign In — TRADE CONNECT PI',
  'signin-callback': 'Pi Sign-In Verification — TRADE CONNECT PI',
  'recipient-claim': 'Verify Pi Recipient Wallet — TRADE CONNECT PI',
  checkout: 'Pi Payment Checkout — TRADE CONNECT PI',
  confirmation: 'Payment Receipt — TRADE CONNECT PI',
  transactions: 'Orders, Receipts, Disputes & Invoices — TRADE CONNECT PI',
  'merchant-dashboard': 'Merchant Portal — TRADE CONNECT PI',
  admin: 'Admin Control Panel — TRADE CONNECT PI',
  security: 'Security & Buyer Protection — TRADE CONNECT PI',
  help: 'Help Center & Guides — TRADE CONNECT PI',
  privacy: 'Privacy Policy — TRADE CONNECT PI',
  terms: 'Terms of Service — TRADE CONNECT PI',
  contact: 'Contact & Support — TRADE CONNECT PI',
  'not-found': 'Page Not Found — TRADE CONNECT PI',
};

export function getRouteTitle(page: PageRoute): string {
  return ROUTE_TITLES[page] || ROUTE_TITLES.home;
}

export function parsePathToRoute(pathname: string, search = ''): RouteMatch {
  const clean = pathname.replace(/\/+$/, '') || '/';
  const params = new URLSearchParams(search);
  const tabParam = params.get('tab') || undefined;
  const catParam = params.get('cat') || undefined;

  if (clean.startsWith('/recipient-claim/')) {
    return { page: 'recipient-claim', subTab: decodeURIComponent(clean.slice('/recipient-claim/'.length)) };
  }

  switch (clean) {
    case '/':
    case '/home':
      return { page: 'home' };
    case '/ai':
    case '/assistant':
    case '/ai-assistant':
      return { page: 'ai', subTab: tabParam };
    case '/explore':
    case '/categories':
      return { page: 'explore', subTab: clean === '/categories' ? 'categories' : undefined };
    case '/how-it-works':
      return { page: 'how-it-works' };
    case '/marketplace':
    case '/live-catalog':
    case '/catalog':
      if (tabParam === 'matching') {
        return { page: 'listings', subTab: 'matching' };
      }
      if (catParam) {
        return { page: 'listings', subTab: `cat:${catParam}` };
      }
      return { page: 'listings', subTab: 'catalog' };
    case '/matching':
    case '/requests':
      return { page: 'listings', subTab: 'matching' };
    case '/woocommerce':
    case '/plugins/woocommerce':
      return { page: 'woocommerce' };
    case '/developers':
    case '/api-docs':
    case '/docs':
    case '/documentation':
      return { page: 'api-docs' };
    case '/pricing':
    case '/fees':
      return { page: 'pricing' };
    case '/register':
    case '/login':
    case '/auth':
    case '/account':
      return { page: 'register', subTab: clean === '/login' ? 'login' : tabParam };
    case '/recipient-claim':
      return { page: 'recipient-claim', subTab: params.get('token') || undefined };
    case '/signin/callback':
    case '/auth/pi/callback':
      return { page: 'signin-callback' };
    case '/checkout':
      return { page: 'checkout' };
    case '/confirmation':
    case '/receipt':
      return { page: 'confirmation' };
    case '/transactions':
    case '/orders':
      return { page: 'transactions', subTab: tabParam };
    case '/transactions/disputes':
    case '/disputes':
      return { page: 'transactions', subTab: 'disputes' };
    case '/transactions/favorites':
    case '/favorites':
    case '/wallet':
      return { page: 'transactions', subTab: 'favorites' };
    case '/transactions/invoices':
    case '/invoices':
      return { page: 'transactions', subTab: 'invoices' };
    case '/merchant-dashboard':
    case '/merchant':
    case '/business':
    case '/sell':
      return { page: 'merchant-dashboard', subTab: tabParam };
    case '/admin':
    case '/admin-console':
      return { page: 'admin', subTab: tabParam };
    case '/security':
    case '/compliance':
      return { page: 'security' };
    case '/help':
    case '/faq':
      return { page: 'help' };
    case '/privacy':
      return { page: 'privacy' };
    case '/terms':
      return { page: 'terms' };
    case '/contact':
    case '/support':
      return { page: 'contact' };
    default:
      return { page: 'not-found' };
  }
}

export function routeToPath(page: PageRoute, subTab?: string): string {
  switch (page) {
    case 'home':
      return '/';
    case 'ai':
      return subTab ? `/ai?tab=${encodeURIComponent(subTab)}` : '/ai';
    case 'explore':
      return '/explore';
    case 'how-it-works':
      return '/how-it-works';
    case 'listings':
      if (subTab === 'matching') return '/marketplace?tab=matching';
      if (subTab && subTab.startsWith('cat:')) {
        return `/marketplace?cat=${encodeURIComponent(subTab.slice(4))}`;
      }
      return '/marketplace';
    case 'woocommerce':
      return '/woocommerce';
    case 'api-docs':
      return '/developers';
    case 'pricing':
      return '/pricing';
    case 'register':
      return subTab === 'login' ? '/login' : '/register';
    case 'signin-callback':
      return '/signin/callback';
    case 'recipient-claim':
      return subTab ? `/recipient-claim/${encodeURIComponent(subTab)}` : '/recipient-claim';
    case 'checkout':
      return '/checkout';
    case 'confirmation':
      return '/confirmation';
    case 'transactions':
      if (subTab === 'disputes') return '/transactions/disputes';
      if (subTab === 'favorites') return '/transactions/favorites';
      if (subTab === 'invoices') return '/transactions/invoices';
      return '/transactions';
    case 'merchant-dashboard':
      return subTab ? `/merchant-dashboard?tab=${encodeURIComponent(subTab)}` : '/merchant-dashboard';
    case 'admin':
      return subTab ? `/admin?tab=${encodeURIComponent(subTab)}` : '/admin';
    case 'security':
      return '/security';
    case 'help':
      return '/help';
    case 'privacy':
      return '/privacy';
    case 'terms':
      return '/terms';
    case 'contact':
      return '/contact';
    case 'not-found':
    default:
      return '/not-found';
  }
}
