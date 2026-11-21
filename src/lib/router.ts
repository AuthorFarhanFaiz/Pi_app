import type { PageRoute } from './api';

export interface RouteMatch {
  page: PageRoute;
  subTab?: string;
}

const ROUTE_TITLES: Record<PageRoute, string> = {
  home: 'PI TRADE CONNECT — Global Commerce & Pi Payment Integration Network',
  explore: 'Explore Ecosystems — PI TRADE CONNECT',
  'how-it-works': 'How It Works — PI TRADE CONNECT',
  listings: 'Marketplace & Live Catalog — PI TRADE CONNECT',
  woocommerce: 'WooCommerce Plugin — PI TRADE CONNECT',
  'api-docs': 'Developers & REST SDK Reference — PI TRADE CONNECT',
  pricing: 'Merchant Plans & Fee Calculator — PI TRADE CONNECT',
  register: 'Account & Merchant Access — PI TRADE CONNECT',
  checkout: 'Pi Payment Checkout — PI TRADE CONNECT',
  confirmation: 'Payment Confirmation Receipt — PI TRADE CONNECT',
  transactions: 'Transactions, Disputes & Invoices — PI TRADE CONNECT',
  'merchant-dashboard': 'Merchant Portal — PI TRADE CONNECT',
  admin: 'Admin Control Panel — PI TRADE CONNECT',
  security: 'Security & Risk Governance — PI TRADE CONNECT',
  help: 'Help Center & Operational FAQ — PI TRADE CONNECT',
  privacy: 'Privacy Policy — PI TRADE CONNECT',
  terms: 'Terms of Service — PI TRADE CONNECT',
  contact: 'Contact & Integration Support — PI TRADE CONNECT',
  'not-found': 'Page Not Found — PI TRADE CONNECT',
};

export function getRouteTitle(page: PageRoute): string {
  return ROUTE_TITLES[page] || ROUTE_TITLES.home;
}

export function parsePathToRoute(pathname: string, search = ''): RouteMatch {
  const clean = pathname.replace(/\/+$/, '') || '/';
  const params = new URLSearchParams(search);
  const tabParam = params.get('tab') || undefined;

  switch (clean) {
    case '/':
    case '/home':
      return { page: 'home' };
    case '/explore':
      return { page: 'explore' };
    case '/how-it-works':
      return { page: 'how-it-works' };
    case '/marketplace':
    case '/live-catalog':
    case '/catalog':
      return { page: 'listings', subTab: tabParam === 'matching' ? 'matching' : 'catalog' };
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
      return { page: 'transactions', subTab: 'favorites' };
    case '/transactions/invoices':
    case '/invoices':
      return { page: 'transactions', subTab: 'invoices' };
    case '/merchant-dashboard':
    case '/merchant':
      return { page: 'merchant-dashboard', subTab: tabParam };
    case '/admin':
    case '/admin-console':
      return { page: 'admin' };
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
    case 'explore':
      return '/explore';
    case 'how-it-works':
      return '/how-it-works';
    case 'listings':
      return subTab === 'matching' ? '/marketplace?tab=matching' : '/marketplace';
    case 'woocommerce':
      return '/woocommerce';
    case 'api-docs':
      return '/developers';
    case 'pricing':
      return '/pricing';
    case 'register':
      return subTab === 'login' ? '/login' : '/register';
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
      return '/admin';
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
