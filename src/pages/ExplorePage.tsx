import { useCallback, useEffect, useState } from 'react';
import {
  ArrowRight,
  Blocks,
  Code2,
  Compass,
  PackageSearch,
  ShieldCheck,
  Store,
  Users,
} from 'lucide-react';
import { apiRequest, asArray, type AuthUser, type PageRoute } from '../lib/api';
import { AlertBanner, EmptyState, LoadingGrid, PageHeader, StatusText } from '../components/ui';

interface ExploreCategory {
  id: string;
  name: string;
  slug: string;
}

interface ExploreProduct {
  id: string;
  title: string;
  description: string;
  price_stroops: number;
  business_name: string;
  verification_status: string;
  category_name: string;
  discount_percent_for_pi: number;
}

interface PublicMetrics {
  merchantsRegistered: number;
  merchantsVerified: number;
  connectedStores: number;
  activeListings: number;
  completedTransactions: number;
  completedVolumePi: string;
}

export function ExplorePage({
  user,
  onNavigate,
}: {
  user: AuthUser | null;
  onNavigate: (page: PageRoute, subTab?: string) => void;
}) {
  const [categories, setCategories] = useState<ExploreCategory[]>([]);
  const [featuredProducts, setFeaturedProducts] = useState<ExploreProduct[]>([]);
  const [metrics, setMetrics] = useState<PublicMetrics | null>(null);
  const [selectedCat, setSelectedCat] = useState<string>('');
  const [loading, setLoading] = useState(true);
  const [apiError, setApiError] = useState('');

  const loadExploreData = useCallback(async (categorySlug = selectedCat) => {
    setLoading(true);
    setApiError('');
    try {
      const qs = categorySlug ? `?category=${encodeURIComponent(categorySlug)}` : '';
      const [catRes, listRes, metRes] = await Promise.all([
        apiRequest<{ categories?: ExploreCategory[] }>('/api/v1/commerce/categories'),
        apiRequest<{ products?: ExploreProduct[] }>(`/api/v1/commerce/listings${qs}`),
        apiRequest<PublicMetrics>('/api/v1/commerce/public-metrics'),
      ]);
      setCategories(asArray<ExploreCategory>(catRes.categories));
      setFeaturedProducts(asArray<ExploreProduct>(listRes.products).slice(0, 6));
      setMetrics(metRes);
    } catch (err) {
      setApiError((err as Error).message || 'Unable to load live network discovery data.');
      setCategories([]);
      setFeaturedProducts([]);
    } finally {
      setLoading(false);
    }
  }, [selectedCat]);

  useEffect(() => {
    void loadExploreData(selectedCat);
  }, [loadExploreData, selectedCat]);

  const connectors = [
    {
      title: 'WooCommerce Plugin (PHP / Blocks / HPOS)',
      status: 'Working · Testnet Ready',
      tone: 'good' as const,
      detail: 'Standalone installable WordPress gateway with server approval, completion verification, and HMAC-SHA256 webhooks.',
      actionLabel: 'Open WooCommerce Setup',
      page: 'woocommerce' as PageRoute,
    },
    {
      title: 'REST API v1 + JavaScript & PHP SDKs',
      status: 'Working · Open Source',
      tone: 'good' as const,
      detail: 'Connect bespoke stores, booking portals, B2B procurement workflows, and external carts with idempotency keys.',
      actionLabel: 'Read Developer Docs',
      page: 'api-docs' as PageRoute,
    },
    {
      title: 'Buyer–Seller Catalog & Matching',
      status: 'Working · Genuine Listings Only',
      tone: 'good' as const,
      detail: 'Real merchant products, services, and buyer purchase requests scored by category, budget, and KYB status.',
      actionLabel: 'Open Live Marketplace',
      page: 'listings' as PageRoute,
    },
    {
      title: 'Custodial A2U & Mainnet High-Value Mode',
      status: 'Disabled Until KYB Approval',
      tone: 'warn' as const,
      detail: 'Automated App-to-User payouts and transactions exceeding policy caps remain gated behind verified Pi KYB and compliance sign-off.',
      actionLabel: 'Review Compliance Policy',
      page: 'security' as PageRoute,
    },
  ];

  return (
    <div className="mx-auto max-w-7xl space-y-12 px-4 sm:px-6 py-12 sm:py-16">
      <PageHeader
        eyebrow="Ecosystem Discovery · Storefront Connectors · Verified Listings"
        title="Explore PI TRADE CONNECT"
        subtitle="Discover connected merchant ecosystems, verified marketplace categories, and production-ready integration pathways without fabricated inventory or synthetic metrics."
        breadcrumbs={[
          { label: 'Home', page: 'home' },
          { label: 'Explore' },
        ]}
        onNavigate={onNavigate}
        actions={
          <button
            type="button"
            onClick={() => onNavigate('listings', 'catalog')}
            className="inline-flex items-center gap-2 rounded-md bg-[#D4AF37] px-4 py-2.5 text-xs font-semibold text-[#0B0D12] hover:bg-[#E5C158] cursor-pointer"
          >
            Browse Full Catalog
            <ArrowRight className="h-3.5 w-3.5" />
          </button>
        }
      />

      {apiError && (
        <AlertBanner
          variant="warning"
          message={apiError}
          onRetry={() => void loadExploreData(selectedCat)}
        />
      )}

      {/* Role-based Entry Paths */}
      <section className="grid grid-cols-1 gap-5 md:grid-cols-3">
        <div className="rounded-lg border border-white/10 bg-[#121620] p-6 space-y-4">
          <div className="flex items-center gap-2 text-xs font-medium text-[#D4AF37]">
            <Users className="h-4 w-4" />
            For Buyers &amp; Pioneers
          </div>
          <h2 className="font-display text-lg font-semibold text-[#F1F3F7]">Shop Verified Merchants</h2>
          <p className="text-xs leading-relaxed text-[#A3ACBE]">
            Browse genuine merchant stores offering Pi discounts, submit direct purchase requests, and manage receipts or evidence-backed disputes.
          </p>
          <div className="flex flex-wrap gap-3 pt-1">
            <button
              type="button"
              onClick={() => onNavigate('listings', 'catalog')}
              className="text-xs font-semibold text-[#D4AF37] hover:underline cursor-pointer"
            >
              Open Marketplace &rarr;
            </button>
            <button
              type="button"
              onClick={() => onNavigate('transactions')}
              className="text-xs font-medium text-[#D1D7E3] hover:text-white cursor-pointer"
            >
              Order History
            </button>
          </div>
        </div>

        <div className="rounded-lg border border-white/10 bg-[#121620] p-6 space-y-4">
          <div className="flex items-center gap-2 text-xs font-medium text-[#D4AF37]">
            <Store className="h-4 w-4" />
            For Existing Store Owners
          </div>
          <h2 className="font-display text-lg font-semibold text-[#F1F3F7]">Connect Your Storefront</h2>
          <p className="text-xs leading-relaxed text-[#A3ACBE]">
            Install the WooCommerce plugin or issue API keys in minutes. Keep your own customer audience while accepting server-verified Pi payments.
          </p>
          <div className="flex flex-wrap gap-3 pt-1">
            <button
              type="button"
              onClick={() => onNavigate(user?.role === 'MERCHANT' ? 'merchant-dashboard' : 'register')}
              className="text-xs font-semibold text-[#D4AF37] hover:underline cursor-pointer"
            >
              {user?.role === 'MERCHANT' ? 'Open Merchant Portal' : 'Register Merchant'} &rarr;
            </button>
            <button
              type="button"
              onClick={() => onNavigate('pricing')}
              className="text-xs font-medium text-[#D1D7E3] hover:text-white cursor-pointer"
            >
              View Fees
            </button>
          </div>
        </div>

        <div className="rounded-lg border border-white/10 bg-[#121620] p-6 space-y-4">
          <div className="flex items-center gap-2 text-xs font-medium text-[#D4AF37]">
            <Code2 className="h-4 w-4" />
            For Platform Developers
          </div>
          <h2 className="font-display text-lg font-semibold text-[#F1F3F7]">Integrate REST &amp; Webhooks</h2>
          <p className="text-xs leading-relaxed text-[#A3ACBE]">
            Use JS/PHP SDK helpers, HMAC webhook verification, idempotency protection, and Testnet reconciliation APIs with clear schema contracts.
          </p>
          <div className="flex flex-wrap gap-3 pt-1">
            <button
              type="button"
              onClick={() => onNavigate('api-docs')}
              className="text-xs font-semibold text-[#D4AF37] hover:underline cursor-pointer"
            >
              Developer Reference &rarr;
            </button>
            <button
              type="button"
              onClick={() => onNavigate('how-it-works')}
              className="text-xs font-medium text-[#D1D7E3] hover:text-white cursor-pointer"
            >
              Architecture
            </button>
          </div>
        </div>
      </section>

      {/* Connector Matrix with Honest Implementation Status */}
      <section className="space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="space-y-1">
            <h2 className="font-display text-xl font-semibold text-[#F1F3F7]">Integration &amp; Compliance Matrix</h2>
            <p className="text-xs text-[#9AA3B5]">Transparent status of currently implemented connectors vs KYB-gated capabilities.</p>
          </div>
          {metrics && (
            <div className="font-mono text-xs text-[#9AA3B5] tabular-nums">
              {metrics.merchantsRegistered} Merchants · {metrics.connectedStores} Stores · {metrics.activeListings} Active Listings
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

      {/* Live Category Explorer & Real Database Listings */}
      <section className="space-y-5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2">
            <Compass className="h-5 w-5 text-[#D4AF37]" />
            <h2 className="font-display text-xl font-semibold text-[#F1F3F7]">Live Verified Categories &amp; Listings</h2>
          </div>
          <button
            type="button"
            onClick={() => onNavigate('listings', 'matching')}
            className="text-xs font-semibold text-[#D4AF37] hover:underline cursor-pointer"
          >
            Or post a Buyer Purchase Request &rarr;
          </button>
        </div>

        {categories.length > 0 && (
          <div className="flex flex-wrap gap-2" role="group" aria-label="Filter explore results by category">
            <button
              type="button"
              onClick={() => setSelectedCat('')}
              className={`min-h-[36px] rounded-md border px-3 py-1.5 text-xs font-medium cursor-pointer transition-colors ${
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
                className={`min-h-[36px] rounded-md border px-3 py-1.5 text-xs font-medium cursor-pointer transition-colors ${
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
            title="No matching public catalog items loaded"
            description={
              apiError
                ? 'Connect the backend API server to view live relational database listings and verified merchant offers.'
                : 'No products are currently published in this category. Registered merchants can publish inventory from the Merchant Dashboard.'
            }
            actionLabel="Open Marketplace & Matching"
            onAction={() => onNavigate('listings', 'catalog')}
          />
        ) : (
          <div className="grid grid-cols-1 gap-5 md:grid-cols-2 lg:grid-cols-3">
            {featuredProducts.map((p) => (
              <div key={p.id} className="rounded-lg border border-white/10 bg-[#121620] p-5 flex flex-col justify-between gap-4">
                <div className="space-y-2">
                  <div className="flex items-center justify-between gap-2 text-xs">
                    <span className="text-[#9AA3B5]">{p.category_name}</span>
                    <StatusText tone={p.verification_status === 'VERIFIED' ? 'good' : 'gold'}>
                      {p.verification_status}
                    </StatusText>
                  </div>
                  <h3 className="font-display text-base font-semibold text-[#F1F3F7]">{p.title}</h3>
                  <p className="text-xs text-[#A3ACBE] line-clamp-2">{p.description}</p>
                </div>

                <div className="border-t border-white/10 pt-3 flex items-center justify-between gap-2">
                  <div>
                    <div className="font-mono text-base font-bold text-[#D4AF37] tabular-nums">
                      {(Number(p.price_stroops || 0) / 1e7).toFixed(2)} Pi
                    </div>
                    <div className="text-[11px] text-[#7E8799] truncate max-w-[160px]">{p.business_name}</div>
                  </div>
                  <button
                    type="button"
                    onClick={() => onNavigate('listings', 'catalog')}
                    className="rounded-md border border-[#D4AF37]/40 bg-[#D4AF37]/10 px-3 py-1.5 text-xs font-semibold text-[#D4AF37] hover:bg-[#D4AF37] hover:text-[#0B0D12] cursor-pointer"
                  >
                    Inspect &amp; Pay
                  </button>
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
            <div className="text-sm font-semibold text-[#F1F3F7]">Security-First Architecture by Default</div>
            <div className="text-xs text-[#A3ACBE]">
              Server-verified payment lifecycles, mandatory merchant TOTP 2FA, WebAuthn biometric step-up, and tamper-evident audit logs.
            </div>
          </div>
        </div>
        <button
          type="button"
          onClick={() => onNavigate('security')}
          className="shrink-0 rounded-md border border-white/15 bg-[#0B0D12] px-4 py-2 text-xs font-medium text-[#F1F3F7] hover:border-[#D4AF37] cursor-pointer"
        >
          Security Overview
        </button>
      </div>
    </div>
  );
}
