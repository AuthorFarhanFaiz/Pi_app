import { useCallback, useEffect, useState } from 'react';
import {
  ArrowRight,
  Blocks,
  Compass,
  PackageSearch,
  PlugZap,
  ShieldCheck,
  ShoppingBag,
  Store,
  Wallet,
} from 'lucide-react';
import { AlertBanner, Button, EmptyState, LoadingGrid, PageHeader, StatusText } from '../components/ui';
import { apiRequest, asArray, type AuthUser, type PageRoute } from '../lib/api';
import { formatUserError } from '../lib/errors';
import { formatInteger, formatPi, humanizeStatus } from '../lib/format';

interface PublicMetrics {
  merchantsRegistered: number;
  merchantsVerified: number;
  connectedStores: number;
  activeListings: number;
  completedTransactions: number;
  completedVolumePi: string;
}

interface CategoryItem {
  id: string;
  slug: string;
  name: string;
  description: string;
}

interface FeaturedListing {
  id: string;
  title: string;
  description: string;
  price_stroops: number;
  category_name: string;
  category_slug: string;
  business_name: string;
  verification_status: string;
}

export function ExplorePage({
  user,
  onNavigate,
}: {
  user: AuthUser | null;
  onNavigate: (page: PageRoute, subTab?: string) => void;
}) {
  const [metrics, setMetrics] = useState<PublicMetrics | null>(null);
  const [categories, setCategories] = useState<CategoryItem[]>([]);
  const [featuredProducts, setFeaturedProducts] = useState<FeaturedListing[]>([]);
  const [selectedCat, setSelectedCat] = useState<string>('');
  const [loading, setLoading] = useState(true);
  const [apiError, setApiError] = useState('');

  const loadExplore = useCallback(async (categorySlug: string) => {
    setLoading(true);
    setApiError('');
    try {
      const catQuery = categorySlug ? `?category=${encodeURIComponent(categorySlug)}` : '';
      const [mRes, cRes, lRes] = await Promise.allSettled([
        apiRequest<PublicMetrics>('/api/v1/commerce/public-metrics'),
        apiRequest<{ categories?: CategoryItem[] }>('/api/v1/commerce/categories'),
        apiRequest<{ products?: FeaturedListing[] }>(`/api/v1/commerce/listings${catQuery}`),
      ]);

      if (mRes.status === 'fulfilled') setMetrics(mRes.value);
      if (cRes.status === 'fulfilled') setCategories(asArray<CategoryItem>(cRes.value.categories));
      if (lRes.status === 'fulfilled') {
        setFeaturedProducts(asArray<FeaturedListing>(lRes.value.products).slice(0, 6));
      } else {
        setFeaturedProducts([]);
      }

      const firstRejected = [mRes, cRes, lRes].find((r) => r.status === 'rejected') as PromiseRejectedResult | undefined;
      if (firstRejected) {
        setApiError(formatUserError(firstRejected.reason, 'Live catalog data is currently unavailable.'));
      }
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadExplore(selectedCat);
  }, [selectedCat, loadExplore]);

  const roleHubs = [
    {
      eyebrow: 'For Shoppers & Buyers',
      title: 'Browse & Buy with Verified Receipts',
      desc: 'Compare products and services priced clearly in Pi, pay through server-verified checkout, or submit a purchase request for sellers to respond to.',
      icon: ShoppingBag,
      primaryLabel: 'Open Marketplace',
      primaryAction: () => onNavigate('listings', 'catalog'),
      secondaryLabel: user ? 'My Orders & Receipts' : 'Post Purchase Request',
      secondaryAction: () => onNavigate(user ? 'transactions' : 'listings', user ? undefined : 'matching'),
    },
    {
      eyebrow: 'For Merchants & Store Owners',
      title: 'Manage Stores, Listings & Invoices',
      desc: 'Connect WooCommerce or custom stores, publish physical goods or services, send recurring invoices, and track every order with mandatory 2FA protection.',
      icon: Store,
      primaryLabel: user?.role === 'MERCHANT' ? 'Open Merchant Portal' : 'Start Selling with Pi',
      primaryAction: () => onNavigate(user?.role === 'MERCHANT' ? 'merchant-dashboard' : 'register'),
      secondaryLabel: 'Merchant Plans & Pricing',
      secondaryAction: () => onNavigate('pricing'),
    },
    {
      eyebrow: 'For Store Builders & Developers',
      title: 'WooCommerce Plugin & REST API v1',
      desc: 'Install our official WordPress gateway ZIP without editing code, or connect any custom app with REST API keys and HMAC-signed webhooks.',
      icon: PlugZap,
      primaryLabel: 'WooCommerce Plugin',
      primaryAction: () => onNavigate('woocommerce'),
      secondaryLabel: 'API & SDK Docs',
      secondaryAction: () => onNavigate('api-docs'),
    },
  ];

  const connectors = [
    {
      title: 'WooCommerce Payment Gateway Plugin',
      status: 'READY (ZIP)',
      tone: 'good' as const,
      detail: 'WordPress 6.2+ & WooCommerce 8–9 plugin with Classic + Checkout Blocks support, HPOS storage compatibility, and signed webhook verification.',
      actionLabel: 'Install Guide & Download',
      page: 'woocommerce' as PageRoute,
    },
    {
      title: 'JavaScript & PHP Developer SDKs',
      status: 'READY (v1 API)',
      tone: 'good' as const,
      detail: 'Connect custom web stores, SaaS apps, or booking systems to server-verified Pi payment creation, approval, and blockchain completion.',
      actionLabel: 'Open API Reference',
      page: 'api-docs' as PageRoute,
    },
    {
      title: 'Marketplace Catalog & Request Matching',
      status: 'LIVE RELATIONAL DB',
      tone: 'gold' as const,
      detail: '100% genuine seller listings and buyer purchase requests scored by category, budget, stock availability, and delivery region.',
      actionLabel: 'Open Marketplace',
      page: 'listings' as PageRoute,
    },
    {
      title: 'Direct Merchant-Owned App Settlement',
      status: 'NON-CUSTODIAL DEFAULT',
      tone: 'warn' as const,
      detail: 'Customer Pi goes directly to your connected merchant wallet. High-value commercial tiers and facilitated payouts stay gated until KYB approval.',
      actionLabel: 'Read Security & KYB Rules',
      page: 'security' as PageRoute,
    },
  ];

  return (
    <div className="mx-auto max-w-7xl space-y-12 px-4 sm:px-6 py-10 sm:py-12">
      <PageHeader
        eyebrow="Ecosystem Directory & Store Connectors"
        title="Explore TRADE CONNECT PI"
        subtitle="Choose your path below — shop verified listings, launch your store checkout, or inspect live commerce categories."
        breadcrumbs={[
          { label: 'Home', page: 'home' },
          { label: 'Explore' },
        ]}
        onNavigate={onNavigate}
        actions={
          <div className="flex flex-wrap gap-2">
            <Button size="sm" variant="secondary" onClick={() => onNavigate('how-it-works')}>
              How It Works
            </Button>
            <Button size="sm" onClick={() => onNavigate('listings', 'catalog')}>
              Browse Marketplace
            </Button>
          </div>
        }
      />

      {apiError && (
        <AlertBanner
          variant="warning"
          message={apiError}
          onRetry={() => void loadExplore(selectedCat)}
          onDismiss={() => setApiError('')}
        />
      )}

      {/* Role Pathways */}
      <section className="grid grid-cols-1 gap-6 lg:grid-cols-3">
        {roleHubs.map((hub) => {
          const Icon = hub.icon;
          return (
            <div key={hub.title} className="flex flex-col justify-between rounded-lg border border-white/10 bg-[#121620] p-6 space-y-6">
              <div className="space-y-3">
                <div className="flex items-center gap-2 text-xs font-medium text-[#D4AF37]">
                  <Icon className="h-4 w-4 shrink-0" />
                  <span>{hub.eyebrow}</span>
                </div>
                <h2 className="font-display text-lg font-semibold text-[#F1F3F7]">{hub.title}</h2>
                <p className="text-xs leading-relaxed text-[#A3ACBE]">{hub.desc}</p>
              </div>
              <div className="flex flex-wrap gap-2.5 pt-2 border-t border-white/10">
                <Button size="sm" onClick={hub.primaryAction}>
                  {hub.primaryLabel}
                  <ArrowRight className="h-3.5 w-3.5" />
                </Button>
                <Button size="sm" variant="secondary" onClick={hub.secondaryAction}>
                  {hub.secondaryLabel}
                </Button>
              </div>
            </div>
          );
        })}
      </section>

      {/* Connector Status Overview */}
      <section className="space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="space-y-1">
            <h2 className="font-display text-xl font-semibold text-[#F1F3F7]">Available Store Connectors &amp; Payment Modes</h2>
            <p className="text-xs text-[#9AA3B5]">Clear implementation status so store owners know exactly what is ready today.</p>
          </div>
          {metrics && (
            <div className="font-mono text-xs text-[#9AA3B5] tabular-nums">
              {formatInteger(metrics.merchantsRegistered)} Merchants · {formatInteger(metrics.connectedStores)} Stores · {formatInteger(metrics.activeListings)} Active Listings
            </div>
          )}
        </div>

        <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
          {connectors.map((c) => (
            <div key={c.title} className="rounded-lg border border-white/10 bg-[#121620] p-6 flex flex-col justify-between gap-4">
              <div className="space-y-2">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2 text-sm font-semibold text-[#F1F3F7]">
                    <Blocks className="h-4 w-4 text-[#D4AF37] shrink-0" />
                    <span>{c.title}</span>
                  </div>
                  <StatusText tone={c.tone}>{c.status}</StatusText>
                </div>
                <p className="text-xs leading-relaxed text-[#A3ACBE]">{c.detail}</p>
              </div>
              <div>
                <button
                  type="button"
                  onClick={() => onNavigate(c.page)}
                  className="inline-flex items-center gap-1.5 text-xs font-semibold text-[#D4AF37] hover:underline cursor-pointer"
                >
                  {c.actionLabel}
                  <ArrowRight className="h-3.5 w-3.5" />
                </button>
              </div>
            </div>
          ))}
        </div>
      </section>

      {/* Live Category Filter & Featured Listings */}
      <section className="space-y-5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2">
            <Compass className="h-5 w-5 text-[#D4AF37]" />
            <h2 className="font-display text-xl font-semibold text-[#F1F3F7]">Browse Categories &amp; Featured Listings</h2>
          </div>
          <button
            type="button"
            onClick={() => onNavigate('listings', 'matching')}
            className="text-xs font-semibold text-[#D4AF37] hover:underline cursor-pointer"
          >
            Post a Buyer Purchase Request &rarr;
          </button>
        </div>

        {categories.length > 0 && (
          <div className="flex flex-wrap gap-2" role="group" aria-label="Filter explore results by category">
            <button
              type="button"
              onClick={() => setSelectedCat('')}
              className={`min-h-[38px] rounded-md border px-3 py-1.5 text-xs font-medium cursor-pointer transition-colors ${
                selectedCat === ''
                  ? 'border-[#D4AF37] bg-[#D4AF37]/15 text-[#D4AF37]'
                  : 'border-white/15 bg-[#121620] text-[#A3ACBE] hover:text-white'
              }`}
            >
              All Categories
            </button>
            {categories.map((c) => (
              <button
                key={c.id}
                type="button"
                onClick={() => setSelectedCat(c.slug)}
                className={`min-h-[38px] rounded-md border px-3 py-1.5 text-xs font-medium cursor-pointer transition-colors ${
                  selectedCat === c.slug
                    ? 'border-[#D4AF37] bg-[#D4AF37]/15 text-[#D4AF37]'
                    : 'border-white/15 bg-[#121620] text-[#A3ACBE] hover:text-white'
                }`}
              >
                {c.name}
              </button>
            ))}
          </div>
        )}

        {loading ? (
          <LoadingGrid rows={3} />
        ) : featuredProducts.length === 0 ? (
          <EmptyState
            icon={<PackageSearch className="h-8 w-8" />}
            title="No matching public listings yet"
            description={
              apiError
                ? 'Live catalog items will appear once the database migrations finish initializing.'
                : 'No products have been published in this category yet. Merchants can publish new items from their Merchant Portal.'
            }
            actionLabel="Open Full Marketplace"
            onAction={() => onNavigate('listings', 'catalog')}
            secondaryLabel="Start Selling"
            onSecondaryAction={() => onNavigate('register')}
          />
        ) : (
          <div className="grid grid-cols-1 gap-5 md:grid-cols-2 lg:grid-cols-3">
            {featuredProducts.map((p) => (
              <div key={p.id} className="rounded-lg border border-white/10 bg-[#121620] p-5 flex flex-col justify-between gap-4">
                <div className="space-y-2">
                  <div className="flex items-center justify-between gap-2 text-xs">
                    <span className="text-[#9AA3B5]">{p.category_name}</span>
                    <StatusText tone={p.verification_status === 'VERIFIED' ? 'good' : 'gold'}>
                      {humanizeStatus(p.verification_status)}
                    </StatusText>
                  </div>
                  <h3 className="font-display text-base font-semibold text-[#F1F3F7]">{p.title}</h3>
                  <p className="text-xs text-[#A3ACBE] line-clamp-2">{p.description}</p>
                </div>

                <div className="border-t border-white/10 pt-3 flex items-center justify-between gap-2">
                  <div>
                    <div className="font-mono text-base font-bold text-[#D4AF37] tabular-nums">
                      {formatPi(Number(p.price_stroops || 0) / 1e7, 2)}
                    </div>
                    <div className="text-[11px] text-[#7E8799] truncate max-w-[160px]">{p.business_name}</div>
                  </div>
                  <Button size="sm" onClick={() => onNavigate('listings', 'catalog')}>
                    <Wallet className="h-3.5 w-3.5" />
                    Order in Marketplace
                  </Button>
                </div>
              </div>
            ))}
          </div>
        )}
      </section>

      <div className="rounded-lg border border-white/10 bg-[#121620] p-6 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div className="flex items-start gap-3">
          <ShieldCheck className="h-5 w-5 text-[#D4AF37] shrink-0 mt-0.5" />
          <div className="space-y-1">
            <div className="text-sm font-semibold text-[#F1F3F7]">Built-In Security &amp; Buyer Protection</div>
            <div className="text-xs text-[#A3ACBE]">
              Server-verified payment checks, mandatory merchant 2FA, biometric step-up for high-value orders, and immutable transaction logs.
            </div>
          </div>
        </div>
        <Button size="sm" variant="secondary" onClick={() => onNavigate('security')}>
          Security Overview
        </Button>
      </div>
    </div>
  );
}
