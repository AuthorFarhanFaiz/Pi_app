import { useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  ArrowDown,
  ArrowUp,
  ArrowUpDown,
  Calendar,
  CheckCircle2,
  Download,
  FileText,
  Fingerprint,
  Layers,
  Package,
  Printer,
  QrCode,
  Search,
  ShieldAlert,
  ShoppingBag,
  Star,
  StickyNote,
  Tag,
  X,
} from 'lucide-react';
import { jsPDF } from 'jspdf';
import autoTable from 'jspdf-autotable';
import { startAuthentication } from '@simplewebauthn/browser';
import { ApiError, apiRequest, asArray, type AuthUser, type PageRoute } from '../lib/api';
import { ensurePiSdkInitialized, fetchPublicPiConfig, getWindowPi, type PublicPiConfig } from '../lib/pi-sdk';
import { PrivacyMask, PrivacyModeToggle } from '../lib/privacy';
import { QrScannerModal } from '../components/QrScannerModal';
import { ErrorBoundary } from '../components/ErrorBoundary';
import { AlertBanner, PageHeader } from '../components/ui';
import {
  extractIsoDate,
  filterPaymentsByTimeRange,
  getDateBucketInfo,
  TransactionSummaryDashboard,
  type GroupByMode,
  type TimeRangeMode,
} from '../components/TransactionSummaryDashboard';

interface CategoryItem {
  id: string;
  name: string;
  slug: string;
}

interface ListingItem {
  id: string;
  listingType: 'PRODUCT' | 'SERVICE';
  title: string;
  description: string;
  pricePi: string;
  category_name: string;
  category_id: string;
  business_name: string;
  verification_status: string;
  country: string;
  quantity_available?: number;
  billing_unit?: string;
  delivery_days?: number;
  image_url?: string | null;
}

interface PurchaseRequestItem {
  id: string;
  title: string;
  specifications: string;
  maxPricePi: string;
  quantity: number;
  delivery_region: string;
  category_name: string;
  status: string;
  matches: Array<{
    id: string;
    listing_id: string;
    listing_type: string;
    match_score: number;
    reasons_json: string;
    business_name: string;
    verification_status: string;
  }>;
  offers: Array<{
    id: string;
    offeredPricePi: string;
    delivery_terms: string;
    business_name: string;
    status: string;
  }>;
}

export interface ActiveOrderState {
  id: string;
  orderReference: string;
  itemTitle: string;
  quantity: number;
  subtotalPi: string;
  discountPi: string;
  totalPi: string;
  serviceFeePi: string;
  netSellerPi: string;
  effectiveRateBps: number;
  merchant: {
    id: string;
    business_name: string;
    verification_status: string;
    country: string;
    support_email: string;
  };
}

export interface ReceiptState {
  orderId: string;
  orderReference: string;
  paymentId: string;
  piPaymentId: string;
  txid: string;
  grossPi: string;
  feePi: string;
  netSellerPi: string;
  network: string;
  verifiedByPiApi: boolean;
}

export function ListingsAndMatchingPage({
  user,
  onNavigate,
  onStartCheckout,
  initialTab,
}: {
  user: AuthUser | null;
  onNavigate: (p: PageRoute, subTab?: string) => void;
  onStartCheckout: (order: ActiveOrderState) => void;
  initialTab?: string;
}) {
  const [categories, setCategories] = useState<CategoryItem[]>([]);
  const [selectedCat, setSelectedCat] = useState('');
  const [query, setQuery] = useState('');
  const [products, setProducts] = useState<ListingItem[]>([]);
  const [services, setServices] = useState<ListingItem[]>([]);
  const [requests, setRequests] = useState<PurchaseRequestItem[]>([]);
  const [activeTab, setActiveTab] = useState<'catalog' | 'matching'>(
    initialTab === 'matching' ? 'matching' : 'catalog'
  );
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [orderingId, setOrderingId] = useState<string | null>(null);

  // Purchase request form
  const [reqCat, setReqCat] = useState('cat_electronics');
  const [reqTitle, setReqTitle] = useState('');
  const [reqSpecs, setReqSpecs] = useState('');
  const [reqMaxPi, setReqMaxPi] = useState('50');
  const [reqQty, setReqQty] = useState(1);
  const [reqRegion, setReqRegion] = useState('GLOBAL');
  const [reqMsg, setReqMsg] = useState('');

  const [buyerEmail, setBuyerEmail] = useState(user?.email || '');

  useEffect(() => {
    if (initialTab === 'matching' || initialTab === 'catalog') {
      setActiveTab(initialTab);
    }
  }, [initialTab]);

  const loadData = async () => {
    setLoading(true);
    setError('');
    try {
      const [catRes, listRes, reqRes] = await Promise.all([
        apiRequest<{ categories?: CategoryItem[] }>('/api/v1/commerce/categories'),
        apiRequest<{ products?: ListingItem[]; services?: ListingItem[] }>(
          `/api/v1/commerce/listings?categoryId=${encodeURIComponent(selectedCat)}&q=${encodeURIComponent(query)}`
        ),
        apiRequest<{ purchaseRequests?: PurchaseRequestItem[] }>('/api/v1/commerce/purchase-requests'),
      ]);
      setCategories(asArray<CategoryItem>(catRes.categories));
      setProducts(asArray<ListingItem>(listRes.products));
      setServices(asArray<ListingItem>(listRes.services));
      setRequests(asArray<PurchaseRequestItem>(reqRes.purchaseRequests));
    } catch (e) {
      setError((e as Error).message || 'Unable to load catalog data.');
      setCategories([]);
      setProducts([]);
      setServices([]);
      setRequests([]);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void loadData();
  }, [selectedCat]);

  const handleSearchSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    void loadData();
  };

  const handleOrderListing = async (item: ListingItem) => {
    if (orderingId) return;
    setError('');
    const emailToUse = buyerEmail.trim() || user?.email || '';
    if (!emailToUse || !emailToUse.includes('@')) {
      setError('Enter your buyer receipt email above before initiating checkout.');
      return;
    }
    setOrderingId(item.id);
    try {
      const res = await apiRequest<{ order: ActiveOrderState }>('/api/v1/commerce/orders', {
        method: 'POST',
        body: JSON.stringify({
          listingType: item.listingType,
          listingId: item.id,
          quantity: 1,
          buyerEmail: emailToUse,
          sourcePlatform: 'DIRECT_WEB',
        }),
      });
      onStartCheckout(res.order);
      onNavigate('checkout');
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setOrderingId(null);
    }
  };

  const handleCreatePurchaseRequest = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    setReqMsg('');
    try {
      const res = await apiRequest<{ requestId: string; matchesFound: number }>(
        '/api/v1/commerce/purchase-requests',
        {
          method: 'POST',
          body: JSON.stringify({
            categoryId: reqCat,
            title: reqTitle,
            specifications: reqSpecs,
            maxPricePi: reqMaxPi,
            quantity: reqQty,
            deliveryRegion: reqRegion,
          }),
        }
      );
      setReqMsg(`Purchase request submitted (${res.matchesFound} genuine merchant match(es) found).`);
      setReqTitle('');
      setReqSpecs('');
      await loadData();
    } catch (e) {
      setError((e as Error).message);
    }
  };

  const allListings = [...products, ...services];

  return (
    <div className="mx-auto max-w-7xl space-y-8 px-4 sm:px-6 py-10 sm:py-12">
      <PageHeader
        eyebrow="Verified Merchant Catalog & Matching Engine"
        title="Products, Services & Purchase Requests"
        subtitle="Every listing below is published directly by registered merchants. No simulated stores or synthetic inventory are ever injected."
        breadcrumbs={[
          { label: 'Home', page: 'home' },
          { label: 'Marketplace' },
        ]}
        onNavigate={onNavigate}
        actions={
          <div className="flex items-center gap-1 rounded-lg border border-white/10 bg-[#121620] p-1 shrink-0">
            <button
              type="button"
              onClick={() => setActiveTab('catalog')}
              className={`rounded-md px-3.5 py-2 text-xs font-medium whitespace-nowrap cursor-pointer ${
                activeTab === 'catalog' ? 'bg-[#D4AF37] text-[#0B0D12]' : 'text-[#A3ACBE] hover:text-white'
              }`}
            >
              Merchant Listings ({allListings.length})
            </button>
            <button
              type="button"
              onClick={() => setActiveTab('matching')}
              className={`rounded-md px-3.5 py-2 text-xs font-medium whitespace-nowrap cursor-pointer ${
                activeTab === 'matching' ? 'bg-[#D4AF37] text-[#0B0D12]' : 'text-[#A3ACBE] hover:text-white'
              }`}
            >
              Buyer Matching ({requests.length})
            </button>
          </div>
        }
      />

      {error && (
        <AlertBanner
          variant="error"
          message={error}
          onRetry={() => void loadData()}
          onDismiss={() => setError('')}
        />
      )}

      {activeTab === 'catalog' ? (
        <div className="space-y-6">
          <div className="flex flex-col gap-3 rounded-lg border border-white/10 bg-[#121620] p-4 md:flex-row md:items-center">
            <form onSubmit={handleSearchSubmit} className="flex flex-1 gap-2">
              <input
                type="search"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="Search merchant products or services..."
                className="flex-1 rounded-md border border-white/15 bg-[#0B0D12] px-3 py-2 text-sm text-[#F1F3F7]"
              />
              <button type="submit" className="inline-flex items-center gap-1.5 rounded-md border border-white/15 bg-[#191F2E] px-4 py-2 text-xs font-medium text-[#F1F3F7] cursor-pointer">
                <Search className="h-3.5 w-3.5" />
                Search
              </button>
            </form>

            <select
              value={selectedCat}
              onChange={(e) => setSelectedCat(e.target.value)}
              aria-label="Filter by category"
              className="rounded-md border border-white/15 bg-[#0B0D12] px-3 py-2 text-sm text-[#F1F3F7]"
            >
              <option value="">All Categories</option>
              {categories.map((c) => (
                <option key={c.id} value={c.id}>{c.name}</option>
              ))}
            </select>

            <input
              type="email"
              value={buyerEmail}
              onChange={(e) => setBuyerEmail(e.target.value)}
              placeholder="Buyer email for receipt"
              aria-label="Buyer receipt email"
              className="rounded-md border border-white/15 bg-[#0B0D12] px-3 py-2 text-sm text-[#F1F3F7] md:w-56"
            />
          </div>

          {loading ? (
            <div className="grid grid-cols-1 gap-6 md:grid-cols-3">
              {[1, 2, 3].map((n) => (
                <div key={n} className="h-64 animate-pulse rounded-lg border border-white/10 bg-[#121620]" />
              ))}
            </div>
          ) : allListings.length === 0 ? (
            <div className="rounded-lg border border-white/10 bg-[#121620] p-12 text-center space-y-4">
              <Package className="mx-auto h-8 w-8 text-[#7E8799]" />
              <h2 className="font-display text-lg font-semibold text-[#F1F3F7]">
                No merchant listings published yet
              </h2>
              <p className="mx-auto max-w-md text-xs leading-relaxed text-[#9AA3B5]">
                PI TRADE CONNECT never generates fake stores or synthetic products. Register a merchant account to publish real products or services, or connect an existing WooCommerce store.
              </p>
              <div className="flex justify-center gap-3 pt-2">
                <button
                  type="button"
                  onClick={() => onNavigate('register')}
                  className="rounded-md bg-[#D4AF37] px-4 py-2 text-xs font-semibold text-[#0B0D12] cursor-pointer"
                >
                  Register Merchant & Publish Listing
                </button>
                <button
                  type="button"
                  onClick={() => onNavigate('woocommerce')}
                  className="rounded-md border border-white/15 px-4 py-2 text-xs font-medium text-[#F1F3F7] cursor-pointer"
                >
                  Connect WooCommerce Store
                </button>
              </div>
            </div>
          ) : (
            <div className="grid grid-cols-1 gap-6 md:grid-cols-2 lg:grid-cols-3">
              {allListings.map((item) => {
                const fallbackImg =
                  item.listingType === 'SERVICE'
                    ? '/src/assets/images/merchant_store_services_1795186622111.jpg'
                    : '/src/assets/images/merchant_store_electronics_1795186621175.jpg';
                return (
                  <article key={item.id} className="flex flex-col justify-between overflow-hidden rounded-lg border border-white/10 bg-[#121620]">
                    <div>
                      <div className="aspect-[4/3] w-full overflow-hidden bg-[#0B0D12]">
                        <img
                          src={item.image_url || fallbackImg}
                          alt={item.title}
                          referrerPolicy="no-referrer"
                          onError={(e) => {
                            const imgEl = e.currentTarget;
                            if (imgEl.dataset.fallbackApplied) return;
                            imgEl.dataset.fallbackApplied = '1';
                            imgEl.src = fallbackImg;
                          }}
                          className="h-full w-full object-cover"
                        />
                      </div>
                      <div className="p-5 space-y-2.5">
                        <div className="text-xs text-[#9AA3B5]">
                          {item.listingType} · {item.category_name} · {item.country}
                        </div>
                        <h3 className="font-display text-lg font-semibold text-[#F1F3F7]">{item.title}</h3>
                        <p className="text-xs leading-relaxed text-[#A3ACBE] line-clamp-3">{item.description}</p>
                        <div className="pt-1 text-xs text-[#9AA3B5]">
                          Seller: <span className="text-[#F1F3F7]">{item.business_name}</span> ({item.verification_status})
                        </div>
                      </div>
                    </div>

                    <div className="flex items-center justify-between border-t border-white/10 px-5 py-4">
                      <div>
                        <div className="font-mono text-lg font-semibold text-[#D4AF37] tabular-nums">
                          {item.pricePi} Pi
                        </div>
                        <div className="text-xs text-[#7E8799] tabular-nums">
                          {item.listingType === 'PRODUCT'
                            ? `${item.quantity_available ?? 0} in stock`
                            : `${item.billing_unit} · ${item.delivery_days}d`}
                        </div>
                      </div>
                      <button
                        type="button"
                        disabled={orderingId === item.id}
                        onClick={() => handleOrderListing(item)}
                        className="inline-flex min-h-[40px] items-center gap-1.5 rounded-md bg-[#D4AF37] px-4 py-2 text-xs font-semibold text-[#0B0D12] hover:bg-[#E5C158] disabled:opacity-50 cursor-pointer"
                      >
                        <ShoppingBag className="h-3.5 w-3.5" />
                        {orderingId === item.id ? 'Creating Order...' : 'Buy with Pi'}
                      </button>
                    </div>
                  </article>
                );
              })}
            </div>
          )}
        </div>
      ) : (
        <div className="grid grid-cols-1 gap-8 lg:grid-cols-12">
          <div className="lg:col-span-5">
            <form onSubmit={handleCreatePurchaseRequest} className="rounded-lg border border-white/10 bg-[#121620] p-6 space-y-4">
              <h2 className="font-display text-lg font-semibold text-[#F1F3F7]">Post Genuine Purchase Request</h2>
              <p className="text-xs text-[#A3ACBE]">
                Our matching engine evaluates active verified merchant listings for category, budget, stock, and delivery compatibility.
              </p>
              {!user && (
                <div className="rounded-md border border-amber-500/30 bg-amber-500/10 p-3 text-xs text-amber-200">
                  Sign in or register as a Buyer or Merchant to submit purchase requests.
                </div>
              )}
              {reqMsg && (
                <div className="rounded-md border border-emerald-500/30 bg-emerald-500/10 p-3 text-xs text-emerald-200">
                  {reqMsg}
                </div>
              )}
              <label className="block space-y-1 text-xs text-[#A3ACBE]">
                <span>Category</span>
                <select value={reqCat} onChange={(e) => setReqCat(e.target.value)} className="w-full rounded-md border border-white/15 bg-[#0B0D12] px-3 py-2 text-sm text-[#F1F3F7]">
                  {categories.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
                </select>
              </label>
              <label className="block space-y-1 text-xs text-[#A3ACBE]">
                <span>Item / Service Needed</span>
                <input required minLength={4} value={reqTitle} onChange={(e) => setReqTitle(e.target.value)} placeholder="e.g. USB-C Audio Interface or WooCommerce Audit" className="w-full rounded-md border border-white/15 bg-[#0B0D12] px-3 py-2 text-sm text-[#F1F3F7]" />
              </label>
              <label className="block space-y-1 text-xs text-[#A3ACBE]">
                <span>Technical Specifications</span>
                <textarea required minLength={10} rows={3} value={reqSpecs} onChange={(e) => setReqSpecs(e.target.value)} className="w-full rounded-md border border-white/15 bg-[#0B0D12] px-3 py-2 text-sm text-[#F1F3F7]" />
              </label>
              <div className="grid grid-cols-3 gap-3">
                <label className="space-y-1 text-xs text-[#A3ACBE]">
                  <span>Max Pi</span>
                  <input required type="number" step="0.01" min="0.01" value={reqMaxPi} onChange={(e) => setReqMaxPi(e.target.value)} className="w-full rounded-md border border-white/15 bg-[#0B0D12] px-3 py-2 font-mono text-sm text-[#F1F3F7]" />
                </label>
                <label className="space-y-1 text-xs text-[#A3ACBE]">
                  <span>Qty</span>
                  <input required type="number" min="1" value={reqQty} onChange={(e) => setReqQty(Number(e.target.value))} className="w-full rounded-md border border-white/15 bg-[#0B0D12] px-3 py-2 font-mono text-sm text-[#F1F3F7]" />
                </label>
                <label className="space-y-1 text-xs text-[#A3ACBE]">
                  <span>Region</span>
                  <input required value={reqRegion} onChange={(e) => setReqRegion(e.target.value)} className="w-full rounded-md border border-white/15 bg-[#0B0D12] px-3 py-2 text-sm text-[#F1F3F7]" />
                </label>
              </div>
              <button type="submit" disabled={!user} className="w-full rounded-md bg-[#D4AF37] py-2.5 text-xs font-semibold text-[#0B0D12] disabled:opacity-40 cursor-pointer">
                Run Matching & Publish Request
              </button>
            </form>
          </div>

          <div className="lg:col-span-7 space-y-4">
            {requests.length === 0 ? (
              <div className="rounded-lg border border-white/10 bg-[#121620] p-8 text-center text-xs text-[#9AA3B5]">
                No buyer purchase requests posted yet. Submit a genuine request on the left to match with active merchants.
              </div>
            ) : (
              requests.map((r) => (
                <div key={r.id} className="rounded-lg border border-white/10 bg-[#121620] p-5 space-y-3">
                  <div className="flex items-start justify-between gap-4">
                    <div>
                      <div className="text-xs text-[#9AA3B5]">{r.category_name} · Region: {r.delivery_region} · Status: {r.status}</div>
                      <h3 className="font-display text-base font-semibold text-[#F1F3F7]">{r.title}</h3>
                    </div>
                    <div className="font-mono text-sm font-semibold text-[#D4AF37] tabular-nums shrink-0">
                      Max {r.maxPricePi} Pi × {r.quantity}
                    </div>
                  </div>
                  <p className="text-xs text-[#A3ACBE]">{r.specifications}</p>
                  {r.matches.length > 0 && (
                    <div className="border-t border-white/10 pt-3 space-y-1.5">
                      <div className="text-xs font-medium text-[#F1F3F7]">Matched Verified Listings</div>
                      {r.matches.map((m) => (
                        <div key={m.id} className="flex items-center justify-between text-xs text-[#A3ACBE]">
                          <span>{m.business_name} ({m.verification_status}) · {m.listing_type}</span>
                          <span className="font-mono text-[#D4AF37] tabular-nums">Match {m.match_score}%</span>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              ))
            )}
          </div>
        </div>
      )}
    </div>
  );
}

export function CheckoutPage({
  order,
  onNavigate,
  onReceiptReady,
}: {
  order: ActiveOrderState | null;
  onNavigate: (p: PageRoute) => void;
  onReceiptReady: (receipt: ReceiptState) => void;
}) {
  const [statusLog, setStatusLog] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [needsStepUp, setNeedsStepUp] = useState(false);
  const [stepUpActive, setStepUpActive] = useState(false);
  const [stepUpBusy, setStepUpBusy] = useState(false);
  const [hasWebAuthnCreds, setHasWebAuthnCreds] = useState(false);
  const [publicConfig, setPublicConfig] = useState<PublicPiConfig | null>(null);
  const [hasPiBrowser, setHasPiBrowser] = useState(false);

  useEffect(() => {
    void fetchPublicPiConfig().then(setPublicConfig);
    setHasPiBrowser(Boolean(getWindowPi()));
  }, []);

  useEffect(() => {
    if (!order) return;
    apiRequest<{ credentials: Array<{ id: string }>; stepUpActive: boolean }>('/api/v1/auth/webauthn/credentials')
      .then((res) => {
        setHasWebAuthnCreds(res.credentials.length > 0);
        setStepUpActive(res.stepUpActive);
      })
      .catch(() => {});
  }, [order?.id]);

  if (!order) {
    return (
      <div className="mx-auto max-w-2xl px-6 py-20 text-center space-y-4">
        <h1 className="font-display text-2xl font-bold text-[#F1F3F7]">No Active Checkout Order</h1>
        <p className="text-sm text-[#A3ACBE]">Select a merchant product or service from the catalog to start a server-verified checkout session.</p>
        <button type="button" onClick={() => onNavigate('listings')} className="rounded-md bg-[#D4AF37] px-5 py-2.5 text-xs font-semibold text-[#0B0D12] cursor-pointer">
          Browse Catalog
        </button>
      </div>
    );
  }

  const pushLog = (msg: string) => setStatusLog((prev) => [...prev, msg]);

  const executeThreePhasePayment = async (useSandboxHarness: boolean) => {
    setError('');
    setBusy(true);
    setStatusLog([]);
    try {
      const cfg = publicConfig ?? (await fetchPublicPiConfig());
      if (useSandboxHarness && !cfg.sandboxHarnessActive) {
        throw new Error(
          `Testnet Sandbox Simulator is disabled because the backend is running in "${cfg.piNetworkMode}" mode.`
        );
      }

      const piPaymentId = useSandboxHarness
        ? `pi_sandbox_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`
        : '';

      if (!useSandboxHarness) {
        const pi = ensurePiSdkInitialized(cfg);
        pushLog(
          `Initializing Pi SDK v2.0 (mode: ${cfg.piNetworkMode}, sdkSandbox: ${String(cfg.piSdkSandboxMode)}${cfg.piAppId ? `, app: ${cfg.piAppId}` : ''})...`
        );
        const authResult = await pi.authenticate(['username', 'payments'], (incompletePayment) => {
          if (incompletePayment?.identifier) {
            pushLog(`Incomplete Pi payment detected (${incompletePayment.identifier}); triggering server reconciliation...`);
            void apiRequest(`/api/v1/payments/${encodeURIComponent(incompletePayment.identifier)}/reconcile`, {
              method: 'POST',
            }).catch(() => {});
          }
        });
        if (authResult?.accessToken) {
          pushLog(`Pi Browser authenticated as @${authResult.user?.username || 'pioneer'}. Verifying token on server...`);
          await apiRequest('/api/v1/auth/pi-verify', {
            method: 'POST',
            body: JSON.stringify({ accessToken: authResult.accessToken }),
          }).catch(() => {
            // Guest buyers without a platform session still proceed to server payment approval/completion
          });
        }

        await pi.createPayment(
          {
            amount: Number(order.totalPi),
            memo: `PI TRADE CONNECT ${order.orderReference}`,
            metadata: {
              orderId: order.id,
              orderReference: order.orderReference,
              piAppId: cfg.piAppId || undefined,
            },
          },
          {
            onReadyForServerApproval: async (paymentId: string) => {
              pushLog(`1. Registered payment ${paymentId} on server...`);
              await apiRequest('/api/v1/payments/create', {
                method: 'POST',
                body: JSON.stringify({
                  orderId: order.id,
                  piPaymentId: paymentId,
                  payerPiUid: authResult?.user?.uid,
                }),
              });
              pushLog('2. Calling POST /api/v1/payments/approve (Pi Platform /approve)...');
              await apiRequest('/api/v1/payments/approve', {
                method: 'POST',
                body: JSON.stringify({ piPaymentId: paymentId }),
              });
            },
            onReadyForServerCompletion: async (paymentId: string, txid: string) => {
              pushLog(`3. Verifying blockchain txid ${txid} via POST /api/v1/payments/complete...`);
              const comp = await apiRequest<{
                paymentId: string;
                piPaymentId: string;
                txid: string;
                orderId: string;
                orderReference: string;
                receipt: { grossPi: string; feePi: string; netSellerPi: string; network: string; verifiedByPiApi: boolean };
              }>('/api/v1/payments/complete', {
                method: 'POST',
                body: JSON.stringify({ piPaymentId: paymentId, txid }),
              });
              onReceiptReady({
                orderId: comp.orderId,
                orderReference: comp.orderReference,
                paymentId: comp.paymentId,
                piPaymentId: comp.piPaymentId,
                txid: comp.txid,
                ...comp.receipt,
              });
              onNavigate('confirmation');
            },
            onCancel: () => setError('Payment cancelled by buyer in Pi Wallet.'),
            onError: (err: Error) => setError(err?.message || 'Pi SDK error'),
          }
        );
        return;
      }

      // Deterministic Testnet Sandbox 3-phase backend lifecycle verification
      pushLog(`1. Creating server-bound payment record (${piPaymentId})...`);
      await apiRequest('/api/v1/payments/create', {
        method: 'POST',
        body: JSON.stringify({
          orderId: order.id,
          piPaymentId,
          payerPiUid: 'testnet_sandbox_pioneer',
        }),
      });

      pushLog('2. Requesting backend approval (PENDING -> APPROVED)...');
      await apiRequest('/api/v1/payments/approve', {
        method: 'POST',
        body: JSON.stringify({ piPaymentId }),
      });

      const simulatedTxid = `testnet_tx_${crypto.randomUUID ? crypto.randomUUID().replace(/-/g, '') : Date.now().toString(16)}`;
      pushLog(`3. Submitting Testnet blockchain txid (${simulatedTxid.slice(0, 22)}...) for server completion...`);
      const comp = await apiRequest<{
        paymentId: string;
        piPaymentId: string;
        txid: string;
        orderId: string;
        orderReference: string;
        receipt: { grossPi: string; feePi: string; netSellerPi: string; network: string; verifiedByPiApi: boolean };
      }>('/api/v1/payments/complete', {
        method: 'POST',
        body: JSON.stringify({ piPaymentId, txid: simulatedTxid }),
      });

      onReceiptReady({
        orderId: comp.orderId,
        orderReference: comp.orderReference,
        paymentId: comp.paymentId,
        piPaymentId: comp.piPaymentId,
        txid: comp.txid,
        ...comp.receipt,
      });
      onNavigate('confirmation');
    } catch (e) {
      if (e instanceof ApiError && e.code === 'WEBAUTHN_STEP_UP_REQUIRED') {
        setNeedsStepUp(true);
        setStepUpActive(false);
      }
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const handleBiometricStepUp = async () => {
    setError('');
    setStepUpBusy(true);
    try {
      const optRes = await apiRequest<{ challengeId: string; options: Parameters<typeof startAuthentication>[0]['optionsJSON'] }>(
        '/api/v1/auth/webauthn/step-up/options',
        { method: 'POST', body: JSON.stringify({}) }
      );
      const assertion = await startAuthentication({ optionsJSON: optRes.options });
      await apiRequest('/api/v1/auth/webauthn/step-up/verify', {
        method: 'POST',
        body: JSON.stringify({ challengeId: optRes.challengeId, response: assertion }),
      });
      setStepUpActive(true);
      setNeedsStepUp(false);
      pushLog('Biometric WebAuthn step-up verified (15m high-value window active).');
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Biometric step-up verification failed');
    } finally {
      setStepUpBusy(false);
    }
  };

  return (
    <div className="mx-auto max-w-4xl space-y-8 px-6 py-12">
      <div className="space-y-2">
        <div className="text-xs font-medium text-[#D4AF37]">Server-Verified Buyer Checkout</div>
        <h1 className="font-display text-3xl font-bold text-[#F1F3F7]">Order {order.orderReference}</h1>
      </div>

      <div className="grid grid-cols-1 gap-8 md:grid-cols-12">
        <div className="md:col-span-7 rounded-lg border border-white/10 bg-[#121620] p-6 space-y-5">
          <div className="space-y-1">
            <div className="text-xs text-[#9AA3B5]">Item / Service</div>
            <div className="text-base font-semibold text-[#F1F3F7]">{order.itemTitle} (×{order.quantity})</div>
          </div>

          <div className="border-t border-white/10 pt-4 space-y-2 text-sm">
            <div className="flex justify-between text-[#A3ACBE]">
              <span>Subtotal</span>
              <span className="font-mono tabular-nums"><PrivacyMask>{order.subtotalPi} Pi</PrivacyMask></span>
            </div>
            <div className="flex justify-between text-[#A3ACBE]">
              <span>Merchant Discount</span>
              <span className="font-mono tabular-nums">-<PrivacyMask>{order.discountPi} Pi</PrivacyMask></span>
            </div>
            <div className="flex justify-between text-[#A3ACBE]">
              <span>Platform Service Fee Disclosure ({(order.effectiveRateBps / 100).toFixed(2)}%)</span>
              <span className="font-mono tabular-nums"><PrivacyMask>{order.serviceFeePi} Pi</PrivacyMask></span>
            </div>
            <div className="flex justify-between border-t border-white/10 pt-3 text-base font-semibold text-[#F1F3F7]">
              <span>Total Pi Payable</span>
              <span className="font-mono text-[#D4AF37] tabular-nums"><PrivacyMask>{order.totalPi} Pi</PrivacyMask></span>
            </div>
          </div>

          <div className="rounded-md border border-white/10 bg-[#0B0D12] p-4 text-xs text-[#9AA3B5] space-y-1">
            <div className="font-semibold text-[#F1F3F7]">Verified Seller Disclosure</div>
            <div>Business: {order.merchant.business_name}</div>
            <div>KYB Status: {order.merchant.verification_status} · Region: {order.merchant.country}</div>
            <div>Support Contact: {order.merchant.support_email}</div>
          </div>
        </div>

        <div className="md:col-span-5 rounded-lg border border-white/10 bg-[#121620] p-6 space-y-4">
          <h2 className="font-display text-lg font-semibold text-[#F1F3F7]">Authorize Pi Payment</h2>
          <p className="text-xs leading-relaxed text-[#A3ACBE]">
            Amounts are locked server-side. Orders are marked paid strictly after server verification of Pi blockchain completion.
          </p>

          {(needsStepUp || (Number(order.totalPi) >= 100 && hasWebAuthnCreds && !stepUpActive)) && (
            <div className="rounded-md border border-[#D4AF37]/40 bg-[#D4AF37]/10 p-3.5 space-y-2.5 text-xs">
              <div className="flex items-start gap-2 text-[#F1F3F7]">
                <Fingerprint className="h-4 w-4 text-[#D4AF37] shrink-0 mt-0.5" />
                <div>
                  <div className="font-semibold">Biometric High-Value Verification Required</div>
                  <div className="text-[#A3ACBE] mt-0.5">
                    Orders of 100 Pi or more require hardware TouchID / FaceID / Passkey verification on your session.
                  </div>
                </div>
              </div>
              <button
                type="button"
                disabled={stepUpBusy}
                onClick={handleBiometricStepUp}
                className="w-full inline-flex items-center justify-center gap-2 rounded-md bg-[#D4AF37] py-2 text-xs font-semibold text-[#0B0D12] hover:bg-[#E5C158] disabled:opacity-50 cursor-pointer"
              >
                <Fingerprint className="h-3.5 w-3.5" />
                {stepUpBusy ? 'Waiting for Biometric Prompt...' : 'Verify TouchID / FaceID (WebAuthn)'}
              </button>
            </div>
          )}

          {stepUpActive && Number(order.totalPi) >= 100 && (
            <div className="rounded-md border border-emerald-500/30 bg-emerald-500/10 p-2.5 text-xs text-emerald-200 flex items-center gap-2">
              <CheckCircle2 className="h-4 w-4 shrink-0" />
              <span>Biometric WebAuthn step-up verified for high-value settlement.</span>
            </div>
          )}

          {error && (
            <div className="rounded-md border border-red-500/30 bg-red-500/10 p-3 text-xs text-red-200 flex items-start gap-2">
              <ShieldAlert className="h-4 w-4 shrink-0 mt-0.5" />
              <span>{error}</span>
            </div>
          )}

          <div className="rounded-md border border-white/10 bg-[#0B0D12] p-3 text-[11px] space-y-1 text-[#9AA3B5]">
            <div className="flex items-center justify-between">
              <span>Network Environment</span>
              <span className="font-mono font-semibold text-[#D4AF37]">
                {publicConfig?.piNetworkMode || 'testnet_sandbox'}
              </span>
            </div>
            <div className="flex items-center justify-between">
              <span>Registered Pi App ID</span>
              <span className="font-mono text-[#F1F3F7]">
                {publicConfig?.piAppId || 'Not Configured (Sandbox)'}
              </span>
            </div>
            <div className="flex items-center justify-between">
              <span>Pi Browser SDK</span>
              <span className={`font-mono ${hasPiBrowser ? 'text-emerald-300' : 'text-amber-300'}`}>
                {hasPiBrowser ? 'Detected (window.Pi)' : 'Standard Browser (Use Pi Browser for Live Signing)'}
              </span>
            </div>
          </div>

          <div className="space-y-3">
            <button
              type="button"
              disabled={busy}
              onClick={() => executeThreePhasePayment(false)}
              className="w-full rounded-md bg-[#D4AF37] py-3 text-xs font-semibold text-[#0B0D12] hover:bg-[#E5C158] disabled:opacity-50 cursor-pointer"
            >
              Pay with Pi Browser SDK (v2.0)
            </button>
            {(publicConfig?.sandboxHarnessActive ?? false) && (
              <button
                type="button"
                disabled={busy}
                onClick={() => executeThreePhasePayment(true)}
                className="w-full rounded-md border border-white/15 bg-[#191F2E] py-3 text-xs font-medium text-[#F1F3F7] hover:border-[#D4AF37] disabled:opacity-50 cursor-pointer"
              >
                Run Testnet Sandbox 3-Phase Verification
              </button>
            )}
          </div>

          {statusLog.length > 0 && (
            <div className="rounded-md bg-[#080A0E] p-3 font-mono text-[11px] text-[#A3ACBE] space-y-1">
              {statusLog.map((line) => <div key={line}>{line}</div>)}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

export function ConfirmationPage({
  receipt,
  onNavigate,
}: {
  receipt: ReceiptState | null;
  onNavigate: (p: PageRoute) => void;
}) {
  if (!receipt) {
    return (
      <div className="mx-auto max-w-2xl px-6 py-20 text-center space-y-4">
        <h1 className="font-display text-2xl font-bold text-[#F1F3F7]">No Payment Receipt Loaded</h1>
        <button type="button" onClick={() => onNavigate('transactions')} className="rounded-md bg-[#D4AF37] px-5 py-2.5 text-xs font-semibold text-[#0B0D12] cursor-pointer">
          View Transaction History
        </button>
      </div>
    );
  }

  return (
    <div className="mx-auto max-w-2xl px-6 py-16">
      <div className="rounded-lg border border-white/10 bg-[#121620] p-8 space-y-6">
        <div className="flex items-center gap-3">
          <CheckCircle2 className="h-7 w-7 text-emerald-400" />
          <div>
            <div className="text-xs text-emerald-400 font-medium">Server-Verified Completed Payment</div>
            <h1 className="font-display text-2xl font-bold text-[#F1F3F7]">Receipt · {receipt.orderReference}</h1>
          </div>
        </div>

        <div className="divide-y divide-white/10 text-xs">
          <div className="flex justify-between py-2.5">
            <span className="text-[#9AA3B5]">Network</span>
            <span className="font-mono text-[#F1F3F7]">{receipt.network}</span>
          </div>
          <div className="flex justify-between py-2.5">
            <span className="text-[#9AA3B5]">Pi Payment ID</span>
            <span className="font-mono text-[#F1F3F7]"><PrivacyMask>{receipt.piPaymentId}</PrivacyMask></span>
          </div>
          <div className="flex justify-between py-2.5">
            <span className="text-[#9AA3B5]">Blockchain TXID</span>
            <span className="font-mono text-[#F1F3F7] truncate max-w-[260px]"><PrivacyMask>{receipt.txid}</PrivacyMask></span>
          </div>
          <div className="flex justify-between py-2.5">
            <span className="text-[#9AA3B5]">Total Paid</span>
            <span className="font-mono font-semibold text-[#D4AF37] tabular-nums"><PrivacyMask>{receipt.grossPi} Pi</PrivacyMask></span>
          </div>
          <div className="flex justify-between py-2.5">
            <span className="text-[#9AA3B5]">Platform Service Fee</span>
            <span className="font-mono text-[#F1F3F7] tabular-nums"><PrivacyMask>{receipt.feePi} Pi</PrivacyMask></span>
          </div>
          <div className="flex justify-between py-2.5">
            <span className="text-[#9AA3B5]">Seller Net Allocation</span>
            <span className="font-mono text-[#F1F3F7] tabular-nums"><PrivacyMask>{receipt.netSellerPi} Pi</PrivacyMask></span>
          </div>
        </div>

        <div className="flex gap-3 pt-2">
          <button type="button" onClick={() => onNavigate('transactions')} className="rounded-md bg-[#D4AF37] px-4 py-2.5 text-xs font-semibold text-[#0B0D12] cursor-pointer">
            View My Transactions
          </button>
          <button type="button" onClick={() => onNavigate('listings')} className="rounded-md border border-white/15 px-4 py-2.5 text-xs font-medium text-[#F1F3F7] cursor-pointer">
            Return to Catalog
          </button>
        </div>
      </div>
    </div>
  );
}

function escapeCsvCell(value: unknown): string {
  const raw = value === null || value === undefined ? '' : String(value);
  const safe = /^[=+\-@\t\r]/.test(raw) ? `'${raw}` : raw;
  return `"${safe.replace(/"/g, '""')}"`;
}

function getTransactionStatusBadgeClass(status: string): string {
  switch (status.toUpperCase()) {
    case 'COMPLETED':
      return 'border-emerald-500/35 bg-emerald-500/15 text-emerald-300';
    case 'PENDING':
    case 'CREATED':
    case 'APPROVED':
    case 'REFUND_PENDING':
      return 'border-amber-500/35 bg-amber-500/15 text-amber-300';
    case 'FAILED':
    case 'CANCELLED':
    case 'EXPIRED':
    case 'DISPUTED':
      return 'border-red-500/35 bg-red-500/15 text-red-300';
    case 'REFUNDED':
      return 'border-sky-500/35 bg-sky-500/15 text-sky-300';
    default:
      return 'border-white/15 bg-white/5 text-[#D1D7E3]';
  }
}

export function TransactionHistoryPage({
  user,
  onNavigate,
  onStartCheckout,
  initialSubTab,
}: {
  user: AuthUser | null;
  onNavigate: (p: PageRoute, subTab?: string) => void;
  onStartCheckout?: (order: ActiveOrderState) => void;
  initialSubTab?: string;
}) {
  const [payments, setPayments] = useState<Array<Record<string, unknown>>>([]);
  const [favoriteWallets, setFavoriteWallets] = useState<Array<Record<string, unknown>>>([]);
  const [openInvoices, setOpenInvoices] = useState<Array<ActiveOrderState & { sourcePlatform?: string; createdAt?: string }>>([]);
  const [searchQuery, setSearchQuery] = useState('');
  const [statusFilter, setStatusFilter] = useState(initialSubTab === 'disputes' ? 'DISPUTED' : 'ALL');
  const [networkFilter, setNetworkFilter] = useState('ALL');
  const [favoritesOnly, setFavoritesOnly] = useState(initialSubTab === 'favorites');
  const [timeRange, setTimeRange] = useState<TimeRangeMode>('ALL');
  const [groupBy, setGroupBy] = useState<GroupByMode>('NONE');
  const [sortField, setSortField] = useState<'DATE' | 'AMOUNT' | 'STATUS'>('DATE');
  const [sortDirection, setSortDirection] = useState<'asc' | 'desc'>('desc');
  const [isExportModalOpen, setIsExportModalOpen] = useState(false);
  const [exportFormat, setExportFormat] = useState<'CSV' | 'PDF'>('CSV');
  const [exportStartDate, setExportStartDate] = useState('');
  const [exportEndDate, setExportEndDate] = useState('');
  const [isQrScannerOpen, setIsQrScannerOpen] = useState(false);
  const [editingNotePayment, setEditingNotePayment] = useState<Record<string, unknown> | null>(null);
  const [noteLabelInput, setNoteLabelInput] = useState('');
  const [noteTextInput, setNoteTextInput] = useState('');
  const [savingNote, setSavingNote] = useState(false);
  const [togglingFavoriteAddr, setTogglingFavoriteAddr] = useState<string | null>(null);
  const [msg, setMsg] = useState('');
  const [err, setErr] = useState('');
  const [disputeModalPayment, setDisputeModalPayment] = useState<Record<string, unknown> | null>(null);
  const [viewingDisputePayment, setViewingDisputePayment] = useState<Record<string, unknown> | null>(null);
  const [disputeReason, setDisputeReason] = useState('NON_DELIVERY');
  const [disputeDesc, setDisputeDesc] = useState('');
  const [disputeEvidence, setDisputeEvidence] = useState('');
  const [disputeEvidenceRef, setDisputeEvidenceRef] = useState('');
  const [submittingDispute, setSubmittingDispute] = useState(false);

  useEffect(() => {
    if (initialSubTab === 'disputes') {
      setStatusFilter('DISPUTED');
      setFavoritesOnly(false);
    } else if (initialSubTab === 'favorites') {
      setFavoritesOnly(true);
      setStatusFilter('ALL');
    } else if (initialSubTab === 'all') {
      setStatusFilter('ALL');
      setFavoritesOnly(false);
    }
  }, [initialSubTab]);

  const loadHistory = () => {
    if (!user) return;
    setErr('');
    apiRequest<{
      payments?: Array<Record<string, unknown>>;
      favorites?: Array<Record<string, unknown>>;
    }>('/api/v1/payments/history/me')
      .then((r) => {
        setPayments(asArray<Record<string, unknown>>(r.payments));
        setFavoriteWallets(asArray<Record<string, unknown>>(r.favorites));
      })
      .catch((e) => {
        setErr((e as Error).message || 'Unable to load payment history.');
        setPayments([]);
      });

    apiRequest<{
      invoices?: Array<ActiveOrderState & { sourcePlatform?: string; createdAt?: string }>;
    }>('/api/v1/commerce/invoices/me')
      .then((r) => setOpenInvoices(asArray(r.invoices)))
      .catch(() => setOpenInvoices([]));
  };

  useEffect(() => {
    loadHistory();
  }, [user]);

  useEffect(() => {
    if (!isExportModalOpen && !editingNotePayment && !disputeModalPayment && !viewingDisputePayment) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setIsExportModalOpen(false);
        setEditingNotePayment(null);
        setDisputeModalPayment(null);
        setViewingDisputePayment(null);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [isExportModalOpen, editingNotePayment, disputeModalPayment, viewingDisputePayment]);

  const availableStatuses = useMemo(() => {
    const base = ['COMPLETED', 'PENDING', 'APPROVED', 'CREATED', 'FAILED', 'CANCELLED', 'EXPIRED', 'REFUND_PENDING', 'REFUNDED', 'DISPUTED'];
    const dynamic = payments.map((p) => String(p.status || '')).filter(Boolean);
    return Array.from(new Set([...base, ...dynamic]));
  }, [payments]);

  const availableNetworks = useMemo(() => {
    const base = ['TESTNET', 'MAINNET'];
    const dynamic = payments.map((p) => String(p.network_environment || '')).filter(Boolean);
    return Array.from(new Set([...base, ...dynamic]));
  }, [payments]);

  const favoriteAddressSet = useMemo(() => {
    return new Set(favoriteWallets.map((f) => String(f.wallet_address || '').toLowerCase()).filter(Boolean));
  }, [favoriteWallets]);

  const filteredPayments = useMemo(() => {
    const needle = searchQuery.trim().toLowerCase();
    const byAttributes = payments.filter((p) => {
      if (statusFilter !== 'ALL' && String(p.status || '') !== statusFilter) {
        return false;
      }
      if (networkFilter !== 'ALL' && String(p.network_environment || '') !== networkFilter) {
        return false;
      }
      if (favoritesOnly) {
        const addr = String(p.recipient_address || p.merchant_support_email || '').toLowerCase();
        if (!addr || !favoriteAddressSet.has(addr)) return false;
      }
      if (!needle) return true;
      const searchable = [
        p.id,
        p.transaction_id,
        p.pi_payment_id,
        p.pi_txid,
        p.order_reference,
        p.recipient_address,
        p.merchant_support_email,
        p.business_name,
        p.status,
        p.private_label,
        p.private_note,
      ]
        .map((v) => String(v ?? '').toLowerCase())
        .join(' ');
      return searchable.includes(needle);
    });
    return filterPaymentsByTimeRange(byAttributes, timeRange);
  }, [payments, searchQuery, statusFilter, networkFilter, favoritesOnly, favoriteAddressSet, timeRange]);

  const sortedPayments = useMemo(() => {
    const copy = [...filteredPayments];
    copy.sort((a, b) => {
      let cmp = 0;
      if (sortField === 'AMOUNT') {
        const aVal = a.amount_stroops !== undefined ? Number(a.amount_stroops) : Number(a.amountPi || 0);
        const bVal = b.amount_stroops !== undefined ? Number(b.amount_stroops) : Number(b.amountPi || 0);
        cmp = aVal - bVal;
      } else if (sortField === 'STATUS') {
        cmp = String(a.status || '').localeCompare(String(b.status || ''));
      } else {
        cmp = String(a.created_at || '').localeCompare(String(b.created_at || ''));
      }
      if (cmp === 0) {
        cmp = String(b.created_at || '').localeCompare(String(a.created_at || ''));
        return cmp !== 0 ? cmp : String(a.id || '').localeCompare(String(b.id || ''));
      }
      return sortDirection === 'asc' ? cmp : -cmp;
    });
    return copy;
  }, [filteredPayments, sortField, sortDirection]);

  const groupedPayments = useMemo(() => {
    if (groupBy === 'NONE') return [];
    const groups = new Map<
      string,
      { key: string; label: string; totalPi: number; items: Array<Record<string, unknown>> }
    >();
    for (const p of sortedPayments) {
      const info = getDateBucketInfo(p.created_at, groupBy);
      const bucket = groups.get(info.key) ?? {
        key: info.key,
        label: info.label,
        totalPi: 0,
        items: [],
      };
      bucket.totalPi += Number(p.amountPi || 0);
      bucket.items.push(p);
      groups.set(info.key, bucket);
    }
    return Array.from(groups.values()).sort((a, b) =>
      sortField === 'DATE' && sortDirection === 'asc'
        ? a.key.localeCompare(b.key)
        : b.key.localeCompare(a.key)
    );
  }, [sortedPayments, groupBy, sortField, sortDirection]);

  const isInvalidDateRange = Boolean(exportStartDate && exportEndDate && exportStartDate > exportEndDate);

  const exportCandidatePayments = useMemo(() => {
    if (isInvalidDateRange) return [];
    if (!exportStartDate && !exportEndDate) return sortedPayments;
    return sortedPayments.filter((p) => {
      const txDate = extractIsoDate(p.created_at);
      if (!txDate) return false;
      if (exportStartDate && txDate < exportStartDate) return false;
      if (exportEndDate && txDate > exportEndDate) return false;
      return true;
    });
  }, [sortedPayments, exportStartDate, exportEndDate, isInvalidDateRange]);

  const exportTotalPi = useMemo(() => {
    const total = exportCandidatePayments.reduce((sum, p) => sum + Number(p.amountPi || 0), 0);
    return total.toFixed(2);
  }, [exportCandidatePayments]);

  if (!user) {
    return (
      <div className="mx-auto max-w-2xl px-6 py-20 text-center space-y-4">
        <FileText className="mx-auto h-8 w-8 text-[#7E8799]" />
        <h1 className="font-display text-2xl font-bold text-[#F1F3F7]">Sign In to View Transaction History</h1>
        <p className="text-sm text-[#A3ACBE]">Access verified Pi receipts, submit refund requests, or file evidence-backed order disputes.</p>
        <button type="button" onClick={() => onNavigate('register')} className="rounded-md bg-[#D4AF37] px-5 py-2.5 text-xs font-semibold text-[#0B0D12] cursor-pointer">
          Sign In / Register
        </button>
      </div>
    );
  }

  const openExportModal = (format: 'CSV' | 'PDF') => {
    setExportFormat(format);
    setIsExportModalOpen(true);
  };

  const handleConfirmCsvDownload = (rangeSuffix: string) => {
    const headers = [
      'Transaction ID',
      'Order Reference',
      'Recipient',
      'Recipient Address',
      'Network',
      'Amount (Pi)',
      'Payment Status',
      'Order Status',
      'Pi Payment ID',
      'Blockchain TXID',
      'Private Label',
      'Private Note',
      'Risk Level',
      'Created At',
      'Completed At',
    ];
    const rows = exportCandidatePayments.map((p) =>
      [
        p.transaction_id || p.id,
        p.order_reference,
        p.business_name,
        p.recipient_address || p.merchant_support_email || '',
        p.network_environment,
        p.amountPi,
        p.status,
        p.order_status,
        p.pi_payment_id,
        p.pi_txid,
        p.private_label || '',
        p.private_note || '',
        p.risk_level,
        p.created_at,
        p.completed_at,
      ]
        .map(escapeCsvCell)
        .join(',')
    );
    const csvContent = '\uFEFF' + [headers.map(escapeCsvCell).join(','), ...rows].join('\r\n');
    const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = `pi-trade-connect-transactions-${rangeSuffix}.csv`;
    document.body.appendChild(anchor);
    anchor.click();
    document.body.removeChild(anchor);
    URL.revokeObjectURL(url);
    setIsExportModalOpen(false);
    setMsg(`Exported ${exportCandidatePayments.length} filtered transaction${exportCandidatePayments.length === 1 ? '' : 's'} to CSV.`);
  };

  const handleConfirmPdfDownload = (rangeSuffix: string) => {
    const doc = new jsPDF({ orientation: 'landscape', unit: 'pt', format: 'a4' });
    const generatedAt = new Date().toISOString().replace('T', ' ').slice(0, 19) + ' UTC';
    const rangeSummary =
      exportStartDate || exportEndDate
        ? `${exportStartDate || 'Beginning'} to ${exportEndDate || 'Present'}`
        : timeRange === 'ALL'
          ? 'All Recorded Dates'
          : `Time Range: ${timeRange}`;

    doc.setFillColor(11, 13, 18);
    doc.rect(0, 0, doc.internal.pageSize.getWidth(), 68, 'F');
    doc.setTextColor(212, 175, 55);
    doc.setFontSize(15);
    doc.text('PI TRADE CONNECT — TRANSACTION REPORT', 36, 30);
    doc.setTextColor(225, 229, 238);
    doc.setFontSize(9.5);
    doc.text(`Account: ${user.email}   |   Generated: ${generatedAt}`, 36, 48);

    doc.setTextColor(40, 44, 52);
    doc.setFontSize(9.5);
    doc.text(
      `Date Scope: ${rangeSummary}   |   Status Filter: ${statusFilter}   |   Network: ${networkFilter}   |   Records: ${exportCandidatePayments.length}   |   Total Volume: ${exportTotalPi} Pi`,
      36,
      88
    );

    const bodyRows = exportCandidatePayments.map((p) => {
      const label = String(p.private_label || '').trim();
      const note = String(p.private_note || '').trim();
      const combinedNote = [label ? `[${label}]` : '', note].filter(Boolean).join(' ') || '-';
      return [
        String(p.pi_txid || p.transaction_id || p.pi_payment_id || p.id),
        String(p.order_reference || ''),
        String(p.business_name || ''),
        String(p.recipient_address || p.merchant_support_email || '-'),
        `${String(p.amountPi || '0.00')} Pi`,
        String(p.status || ''),
        combinedNote,
        p.created_at ? String(p.created_at).slice(0, 19).replace('T', ' ') : '-',
      ];
    });

    autoTable(doc, {
      startY: 102,
      head: [['Transaction ID', 'Order Ref', 'Recipient', 'Recipient Address', 'Amount', 'Status', 'Private Label / Note', 'Date (UTC)']],
      body: bodyRows,
      styles: {
        fontSize: 7.5,
        cellPadding: 5,
        textColor: [24, 28, 36],
        lineColor: [220, 224, 230],
        lineWidth: 0.5,
      },
      headStyles: {
        fillColor: [18, 22, 32],
        textColor: [241, 243, 247],
        fontStyle: 'bold',
      },
      alternateRowStyles: {
        fillColor: [248, 249, 251],
      },
      columnStyles: {
        4: { halign: 'right' },
      },
      margin: { left: 36, right: 36, bottom: 36 },
      didDrawPage: (data) => {
        const pageCount = doc.getNumberOfPages();
        doc.setFontSize(8);
        doc.setTextColor(120, 128, 142);
        doc.text(
          `PI TRADE CONNECT Printable Statement · Page ${data.pageNumber} of ${pageCount}`,
          36,
          doc.internal.pageSize.getHeight() - 18
        );
      },
    });

    doc.save(`pi-trade-connect-report-${rangeSuffix}.pdf`);
    setIsExportModalOpen(false);
    setMsg(`Generated printable PDF report for ${exportCandidatePayments.length} transaction${exportCandidatePayments.length === 1 ? '' : 's'}.`);
  };

  const handleConfirmExport = () => {
    if (isInvalidDateRange || exportCandidatePayments.length === 0) return;
    setErr('');
    const dateStamp = new Date().toISOString().slice(0, 10);
    const rangeSuffix =
      exportStartDate || exportEndDate
        ? `${exportStartDate || 'start'}-to-${exportEndDate || dateStamp}`
        : dateStamp;

    if (exportFormat === 'PDF') {
      handleConfirmPdfDownload(rangeSuffix);
    } else {
      handleConfirmCsvDownload(rangeSuffix);
    }
  };

  const applyDatePreset = (preset: 'ALL' | '7D' | '30D' | 'MONTH') => {
    const today = new Date();
    const toIsoDate = (d: Date) => d.toISOString().slice(0, 10);
    if (preset === 'ALL') {
      setExportStartDate('');
      setExportEndDate('');
      return;
    }
    const end = toIsoDate(today);
    if (preset === '7D') {
      const start = new Date(today);
      start.setDate(start.getDate() - 7);
      setExportStartDate(toIsoDate(start));
      setExportEndDate(end);
    } else if (preset === '30D') {
      const start = new Date(today);
      start.setDate(start.getDate() - 30);
      setExportStartDate(toIsoDate(start));
      setExportEndDate(end);
    } else if (preset === 'MONTH') {
      const start = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), 1));
      setExportStartDate(toIsoDate(start));
      setExportEndDate(end);
    }
  };

  const handleRequestRefund = async (orderId: string) => {
    setErr('');
    setMsg('');
    try {
      const r = await apiRequest<{ note: string }>('/api/v1/payments/refunds', {
        method: 'POST',
        body: JSON.stringify({ orderId, reason: 'Buyer requested refund via Order History' }),
      });
      setMsg(r.note);
      loadHistory();
    } catch (e) {
      setErr((e as Error).message);
    }
  };

  const openDisputeModal = (p: Record<string, unknown>) => {
    setErr('');
    setDisputeModalPayment(p);
    setDisputeReason('NON_DELIVERY');
    setDisputeDesc('');
    setDisputeEvidence('');
    setDisputeEvidenceRef('');
  };

  const handleSubmitDispute = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!disputeModalPayment) return;
    setSubmittingDispute(true);
    setErr('');
    setMsg('');
    try {
      const res = await apiRequest<{ disputeId: string; merchantNotified: boolean }>('/api/v1/payments/disputes', {
        method: 'POST',
        body: JSON.stringify({
          orderId: String(disputeModalPayment.order_id),
          reasonCategory: disputeReason,
          description: disputeDesc.trim(),
          evidence: disputeEvidence.trim() || undefined,
          evidenceUrls: disputeEvidenceRef.trim() ? [disputeEvidenceRef.trim()] : undefined,
        }),
      });
      setMsg(
        `Transaction ${String(disputeModalPayment.order_reference)} marked as DISPUTED (Case ${res.disputeId.slice(0, 12)}).${
          res.merchantNotified ? ' Merchant has been notified with your evidence.' : ''
        }`
      );
      setDisputeModalPayment(null);
      setDisputeDesc('');
      setDisputeEvidence('');
      setDisputeEvidenceRef('');
      loadHistory();
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setSubmittingDispute(false);
    }
  };

  const handleToggleFavoriteWallet = async (p: Record<string, unknown>) => {
    const walletAddress = String(p.recipient_address || p.merchant_support_email || '').trim();
    if (!walletAddress) return;
    setTogglingFavoriteAddr(walletAddress.toLowerCase());
    setErr('');
    setMsg('');
    try {
      const res = await apiRequest<{
        favorited: boolean;
        favorite?: Record<string, unknown>;
        walletAddress: string;
      }>('/api/v1/payments/favorites/toggle', {
        method: 'POST',
        body: JSON.stringify({
          walletAddress,
          label: String(p.business_name || ''),
          merchantId: p.merchant_id ? String(p.merchant_id) : undefined,
          businessName: String(p.business_name || ''),
        }),
      });

      if (res.favorited && res.favorite) {
        setFavoriteWallets((prev) => [
          res.favorite!,
          ...prev.filter((f) => String(f.wallet_address || '').toLowerCase() !== walletAddress.toLowerCase()),
        ]);
        setMsg(`Saved "${walletAddress}" to Favorites.`);
      } else {
        setFavoriteWallets((prev) =>
          prev.filter((f) => String(f.wallet_address || '').toLowerCase() !== walletAddress.toLowerCase())
        );
        setMsg(`Removed "${walletAddress}" from Favorites.`);
      }
    } catch (error) {
      setErr((error as Error).message);
    } finally {
      setTogglingFavoriteAddr(null);
    }
  };

  const openNoteEditor = (p: Record<string, unknown>) => {
    setEditingNotePayment(p);
    setNoteLabelInput(String(p.private_label || ''));
    setNoteTextInput(String(p.private_note || ''));
  };

  const handleSavePrivateNote = async (e: React.FormEvent, clearNote = false) => {
    e.preventDefault();
    if (!editingNotePayment) return;
    const paymentId = String(editingNotePayment.id);
    setSavingNote(true);
    setErr('');
    setMsg('');
    try {
      const payload = clearNote
        ? { label: '', note: '' }
        : { label: noteLabelInput.trim(), note: noteTextInput.trim() };
      const res = await apiRequest<{ paymentId: string; privateLabel: string; privateNote: string }>(
        `/api/v1/payments/${encodeURIComponent(paymentId)}/note`,
        {
          method: 'PUT',
          body: JSON.stringify(payload),
        }
      );
      setPayments((prev) =>
        prev.map((row) =>
          String(row.id) === res.paymentId
            ? { ...row, private_label: res.privateLabel, private_note: res.privateNote }
            : row
        )
      );
      setEditingNotePayment(null);
      setMsg(clearNote || (!res.privateLabel && !res.privateNote) ? 'Cleared private transaction note.' : 'Saved private transaction label & note.');
    } catch (error) {
      setErr((error as Error).message);
    } finally {
      setSavingNote(false);
    }
  };

  const hasActiveFilters =
    searchQuery.trim() !== '' || statusFilter !== 'ALL' || networkFilter !== 'ALL' || timeRange !== 'ALL' || favoritesOnly;

  const handleToggleSort = (field: 'DATE' | 'AMOUNT' | 'STATUS') => {
    if (sortField === field) {
      setSortDirection((prev) => (prev === 'asc' ? 'desc' : 'asc'));
    } else {
      setSortField(field);
      setSortDirection(field === 'STATUS' ? 'asc' : 'desc');
    }
  };

  const renderSortIcon = (field: 'DATE' | 'AMOUNT' | 'STATUS') => {
    if (sortField !== field) {
      return <ArrowUpDown className="h-3 w-3 text-[#7E8799]" />;
    }
    return sortDirection === 'asc' ? (
      <ArrowUp className="h-3 w-3 text-[#D4AF37]" />
    ) : (
      <ArrowDown className="h-3 w-3 text-[#D4AF37]" />
    );
  };

  const getAriaSort = (field: 'DATE' | 'AMOUNT' | 'STATUS'): 'ascending' | 'descending' | 'none' => {
    if (sortField !== field) return 'none';
    return sortDirection === 'asc' ? 'ascending' : 'descending';
  };

  const renderTableHead = () => (
    <thead className="border-b border-white/10 text-[#9AA3B5]">
      <tr>
        <th className="px-4 py-3">Transaction ID</th>
        <th className="px-4 py-3">Recipient / Address</th>
        <th className="px-4 py-3">Network</th>
        <th className="px-4 py-3 text-right" aria-sort={getAriaSort('AMOUNT')}>
          <button
            type="button"
            onClick={() => handleToggleSort('AMOUNT')}
            className={`inline-flex items-center justify-end gap-1.5 font-medium hover:text-[#F1F3F7] cursor-pointer whitespace-nowrap ${
              sortField === 'AMOUNT' ? 'text-[#D4AF37]' : ''
            }`}
          >
            <span>Amount</span>
            {renderSortIcon('AMOUNT')}
          </button>
        </th>
        <th className="px-4 py-3" aria-sort={getAriaSort('STATUS')}>
          <button
            type="button"
            onClick={() => handleToggleSort('STATUS')}
            className={`inline-flex items-center gap-1.5 font-medium hover:text-[#F1F3F7] cursor-pointer whitespace-nowrap ${
              sortField === 'STATUS' ? 'text-[#D4AF37]' : ''
            }`}
          >
            <span>Status</span>
            {renderSortIcon('STATUS')}
          </button>
        </th>
        <th className="px-4 py-3" aria-sort={getAriaSort('DATE')}>
          <button
            type="button"
            onClick={() => handleToggleSort('DATE')}
            className={`inline-flex items-center gap-1.5 font-medium hover:text-[#F1F3F7] cursor-pointer whitespace-nowrap ${
              sortField === 'DATE' ? 'text-[#D4AF37]' : ''
            }`}
          >
            <span>Date</span>
            {renderSortIcon('DATE')}
          </button>
        </th>
        <th className="px-4 py-3">Private Label / Note</th>
        <th className="px-4 py-3 text-right">Actions</th>
      </tr>
    </thead>
  );

  const renderTransactionRow = (p: Record<string, unknown>) => {
    const txDisplay = String(p.pi_txid || p.transaction_id || p.pi_payment_id || p.id);
    const recipientAddr = p.recipient_address
      ? String(p.recipient_address)
      : p.merchant_support_email
        ? String(p.merchant_support_email)
        : '';
    const isFav = Boolean(recipientAddr && favoriteAddressSet.has(recipientAddr.toLowerCase()));
    const isTogglingFav = Boolean(recipientAddr && togglingFavoriteAddr === recipientAddr.toLowerCase());
    const privateLabel = String(p.private_label || '').trim();
    const privateNote = String(p.private_note || '').trim();
    return (
      <tr key={String(p.id)} className="hover:bg-white/[0.02]">
        <td className="px-4 py-3">
          <div className="font-mono text-[#F1F3F7] max-w-[180px] truncate" title={txDisplay}>
            <PrivacyMask>{txDisplay}</PrivacyMask>
          </div>
          <div className="font-mono text-[11px] text-[#7E8799] whitespace-nowrap">
            <PrivacyMask>{String(p.order_reference)}</PrivacyMask>
          </div>
        </td>
        <td className="px-4 py-3">
          <div className="text-[#D1D7E3]">{String(p.business_name)}</div>
          {recipientAddr && (
            <div className="mt-0.5 flex items-center gap-2">
              <span className="font-mono text-[11px] text-[#7E8799] max-w-[175px] truncate" title={recipientAddr}>
                <PrivacyMask>{recipientAddr}</PrivacyMask>
              </span>
              <button
                type="button"
                disabled={isTogglingFav}
                onClick={() => handleToggleFavoriteWallet(p)}
                aria-pressed={isFav}
                aria-label={isFav ? `Remove ${recipientAddr} from Favorites` : `Save ${recipientAddr} to Favorites`}
                className={`inline-flex items-center gap-1 rounded border px-1.5 py-0.5 text-[10px] font-medium whitespace-nowrap shrink-0 cursor-pointer transition-colors disabled:opacity-40 ${
                  isFav
                    ? 'border-[#D4AF37]/50 bg-[#D4AF37]/15 text-[#D4AF37]'
                    : 'border-white/15 bg-[#0B0D12] text-[#9AA3B5] hover:border-[#D4AF37]/40 hover:text-[#D4AF37]'
                }`}
              >
                <Star className={`h-2.5 w-2.5 shrink-0 ${isFav ? 'fill-current' : ''}`} />
                <span>{isFav ? 'Favorited' : 'Save to Favorites'}</span>
              </button>
            </div>
          )}
        </td>
        <td className="px-4 py-3 font-mono text-[#9AA3B5] whitespace-nowrap">{String(p.network_environment)}</td>
        <td className="px-4 py-3 text-right font-mono text-[#D4AF37] tabular-nums whitespace-nowrap">
          <PrivacyMask>{String(p.amountPi)} Pi</PrivacyMask>
        </td>
        <td className="px-4 py-3 whitespace-nowrap">
          <span
            className={`inline-flex items-center rounded border px-2 py-0.5 font-mono text-[11px] font-medium tracking-wide whitespace-nowrap ${getTransactionStatusBadgeClass(String(p.status || ''))}`}
          >
            {String(p.status)}
          </span>
        </td>
        <td className="px-4 py-3 font-mono text-[#9AA3B5] tabular-nums whitespace-nowrap">
          {p.created_at ? String(p.created_at).slice(0, 19).replace('T', ' ') : '-'}
        </td>
        <td className="px-4 py-3 max-w-[200px]">
          <div className="flex flex-col gap-1">
            {privateLabel && (
              <span className="inline-flex w-fit items-center gap-1 rounded border border-[#D4AF37]/30 bg-[#D4AF37]/10 px-1.5 py-0.5 text-[10px] font-medium text-[#D4AF37] whitespace-nowrap">
                <Tag className="h-2.5 w-2.5 shrink-0" />
                <span>{privateLabel}</span>
              </span>
            )}
            {privateNote ? (
              <span className="text-[11px] text-[#A3ACBE] truncate" title={privateNote}>
                {privateNote}
              </span>
            ) : (
              !privateLabel && <span className="text-[11px] text-[#5C6475]">—</span>
            )}
          </div>
        </td>
        <td className="px-4 py-3 text-right space-x-2.5 whitespace-nowrap">
          <button
            type="button"
            onClick={() => openNoteEditor(p)}
            className="inline-flex items-center gap-1 text-xs text-[#A3ACBE] hover:text-[#D4AF37] cursor-pointer"
          >
            <StickyNote className="h-3 w-3 shrink-0" />
            <span>{privateLabel || privateNote ? 'Edit Note' : 'Add Note'}</span>
          </button>
          {p.status === 'COMPLETED' && (
            <>
              <button type="button" onClick={() => handleRequestRefund(String(p.order_id))} className="text-xs text-[#D4AF37] hover:underline cursor-pointer">
                Refund
              </button>
              <button
                type="button"
                onClick={() => openDisputeModal(p)}
                className="text-xs text-red-400 hover:underline cursor-pointer"
              >
                Mark as Disputed
              </button>
            </>
          )}
          {p.status === 'DISPUTED' && (
            <button
              type="button"
              onClick={() => setViewingDisputePayment(p)}
              className="text-xs text-red-300 hover:underline cursor-pointer"
            >
              View Dispute
            </button>
          )}
        </td>
      </tr>
    );
  };

  const activeFiltersSummary = [
    `Range: ${timeRange}`,
    `Status: ${statusFilter}`,
    `Network: ${networkFilter}`,
    searchQuery.trim() ? `Query: "${searchQuery.trim()}"` : null,
  ]
    .filter(Boolean)
    .join(' · ');

  return (
    <div className="mx-auto max-w-6xl space-y-6 px-6 py-12">
      <PageHeader
        eyebrow="Ledger & Dispute Resolution"
        title="Buyer Transaction History"
        subtitle={`Verified server-recorded Pi payments for ${user.email}`}
        breadcrumbs={[
          { label: 'Home', page: 'home' },
          { label: 'Transaction History' },
        ]}
        onNavigate={onNavigate}
        actions={
          <>
            <PrivacyModeToggle />
            <button
              type="button"
              onClick={() => openExportModal('CSV')}
              disabled={filteredPayments.length === 0}
              className="inline-flex min-h-[40px] items-center justify-center gap-2 rounded-md border border-[#D4AF37]/40 bg-[#D4AF37]/10 px-4 py-2 text-xs font-semibold text-[#D4AF37] hover:bg-[#D4AF37] hover:text-[#0B0D12] transition-colors whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed disabled:hover:bg-[#D4AF37]/10 disabled:hover:text-[#D4AF37]"
            >
              <Download className="h-3.5 w-3.5 shrink-0" />
              <span>Download CSV</span>
            </button>
            <button
              type="button"
              onClick={() => openExportModal('PDF')}
              disabled={filteredPayments.length === 0}
              className="inline-flex min-h-[40px] items-center justify-center gap-2 rounded-md border border-white/15 bg-[#121620] px-4 py-2 text-xs font-semibold text-[#F1F3F7] hover:border-[#D4AF37] hover:text-[#D4AF37] transition-colors whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
            >
              <Printer className="h-3.5 w-3.5 shrink-0" />
              <span>Download PDF</span>
            </button>
          </>
        }
      />

      {err && <AlertBanner variant="error" message={err} onRetry={loadHistory} />}
      {msg && <AlertBanner variant="success" message={msg} onDismiss={() => setMsg('')} />}

      <ErrorBoundary compact fallbackTitle="Transaction analytics charts unavailable">
        <TransactionSummaryDashboard
          payments={filteredPayments}
          timeRange={timeRange}
          onTimeRangeChange={setTimeRange}
          groupBy={groupBy}
          userEmail={user.email}
          activeFiltersSummary={activeFiltersSummary}
          onReportGenerated={(message) => {
            setErr('');
            setMsg(message);
          }}
        />
      </ErrorBoundary>

      <div className="flex flex-col gap-3 rounded-lg border border-white/10 bg-[#121620] p-4">
        <div className="flex flex-col gap-3 sm:flex-row sm:items-center">
          <div className="flex flex-1 items-center gap-2">
            <div className="relative flex-1">
              <Search className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[#7E8799]" />
              <input
                type="search"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="Search by recipient address, transaction ID, or private note..."
                aria-label="Search by recipient address or transaction ID"
                className="w-full rounded-md border border-white/15 bg-[#0B0D12] py-2 pl-9 pr-3 text-xs text-[#F1F3F7] placeholder:text-[#7E8799] focus:border-[#D4AF37] focus:outline-none"
              />
            </div>
            <button
              type="button"
              onClick={() => setIsQrScannerOpen(true)}
              aria-label="Scan QR code to search transactions"
              className="inline-flex items-center justify-center gap-1.5 rounded-md border border-[#D4AF37]/40 bg-[#D4AF37]/10 px-3 py-2 text-xs font-semibold text-[#D4AF37] hover:bg-[#D4AF37] hover:text-[#0B0D12] transition-colors whitespace-nowrap shrink-0 cursor-pointer"
            >
              <QrCode className="h-3.5 w-3.5 shrink-0" />
              <span>Scan QR</span>
            </button>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <select
              value={statusFilter}
              onChange={(e) => setStatusFilter(e.target.value)}
              aria-label="Filter by payment status"
              className="rounded-md border border-white/15 bg-[#0B0D12] px-3 py-2 text-xs text-[#F1F3F7] focus:border-[#D4AF37] focus:outline-none"
            >
              <option value="ALL">All Statuses</option>
              {availableStatuses.map((status) => (
                <option key={status} value={status}>
                  {status}
                </option>
              ))}
            </select>
            <select
              value={networkFilter}
              onChange={(e) => setNetworkFilter(e.target.value)}
              aria-label="Filter by network"
              className="rounded-md border border-white/15 bg-[#0B0D12] px-3 py-2 text-xs text-[#F1F3F7] focus:border-[#D4AF37] focus:outline-none"
            >
              <option value="ALL">All Networks</option>
              {availableNetworks.map((net) => (
                <option key={net} value={net}>
                  {net}
                </option>
              ))}
            </select>
            <button
              type="button"
              onClick={() => setFavoritesOnly((prev) => !prev)}
              aria-pressed={favoritesOnly}
              className={`inline-flex items-center gap-1.5 rounded-md border px-3 py-2 text-xs font-medium whitespace-nowrap shrink-0 cursor-pointer transition-colors ${
                favoritesOnly
                  ? 'border-[#D4AF37]/60 bg-[#D4AF37]/15 text-[#D4AF37]'
                  : 'border-white/15 bg-[#0B0D12] text-[#A3ACBE] hover:border-white/30 hover:text-[#F1F3F7]'
              }`}
            >
              <Star className={`h-3 w-3 shrink-0 ${favoritesOnly ? 'fill-current' : ''}`} />
              <span>Favorites ({favoriteWallets.length})</span>
            </button>
            {hasActiveFilters && (
              <button
                type="button"
                onClick={() => {
                  setSearchQuery('');
                  setStatusFilter('ALL');
                  setNetworkFilter('ALL');
                  setTimeRange('ALL');
                  setFavoritesOnly(false);
                }}
                className="rounded-md border border-white/15 px-3 py-2 text-xs text-[#A3ACBE] hover:border-white/30 hover:text-[#F1F3F7] whitespace-nowrap shrink-0 cursor-pointer"
              >
                Clear
              </button>
            )}
            <span className="font-mono text-[11px] text-[#9AA3B5] tabular-nums whitespace-nowrap shrink-0 px-1">
              {filteredPayments.length} of {payments.length}
            </span>
          </div>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-3 border-t border-white/10 pt-3">
          <div className="flex items-center gap-2 text-xs text-[#9AA3B5]">
            <Layers className="h-3.5 w-3.5 text-[#D4AF37] shrink-0" />
            <span>Date Grouping:</span>
          </div>
          <div
            role="group"
            aria-label="Group transactions by date"
            className="inline-flex flex-wrap items-center gap-1 rounded-md border border-white/10 bg-[#0B0D12] p-1"
          >
            {(
              [
                { value: 'NONE', label: 'All Rows' },
                { value: 'DAILY', label: 'Daily' },
                { value: 'WEEKLY', label: 'Weekly' },
                { value: 'MONTHLY', label: 'Monthly' },
              ] as const
            ).map((opt) => {
              const active = groupBy === opt.value;
              return (
                <button
                  key={opt.value}
                  type="button"
                  onClick={() => setGroupBy(opt.value)}
                  className={`rounded px-3 py-1 text-xs font-medium whitespace-nowrap shrink-0 cursor-pointer transition-colors ${
                    active
                      ? 'bg-[#D4AF37] text-[#0B0D12] font-semibold'
                      : 'text-[#9AA3B5] hover:text-[#F1F3F7]'
                  }`}
                >
                  {opt.label}
                </button>
              );
            })}
          </div>
        </div>
      </div>

      {openInvoices.length > 0 && (
        <div className="rounded-lg border border-[#D4AF37]/30 bg-[#121620] p-5 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h2 className="font-display text-base font-semibold text-[#F1F3F7]">
                Open Subscription Invoices &amp; Payment Requests
              </h2>
              <p className="text-xs text-[#9AA3B5]">
                Pending merchant-issued recurring invoices and Quick Send requests ready for Pi Checkout.
              </p>
            </div>
            <span className="font-mono text-xs text-[#D4AF37] tabular-nums">{openInvoices.length} awaiting payment</span>
          </div>
          <div className="divide-y divide-white/10">
            {openInvoices.map((inv) => (
              <div key={inv.id} className="flex flex-wrap items-center justify-between gap-3 py-2.5 text-xs">
                <div className="space-y-0.5">
                  <div className="font-medium text-[#F1F3F7]">{inv.itemTitle}</div>
                  <div className="font-mono text-[11px] text-[#9AA3B5]">
                    <PrivacyMask>{inv.orderReference}</PrivacyMask> · {inv.merchant.business_name} · {inv.sourcePlatform || 'INVOICE'}
                  </div>
                </div>
                <div className="flex items-center gap-3">
                  <span className="font-mono font-semibold text-[#D4AF37] tabular-nums"><PrivacyMask>{inv.totalPi} Pi</PrivacyMask></span>
                  {onStartCheckout && (
                    <button
                      type="button"
                      onClick={() => {
                        onStartCheckout(inv);
                        onNavigate('checkout');
                      }}
                      className="rounded-md bg-[#D4AF37] px-3 py-1.5 text-xs font-semibold text-[#0B0D12] hover:bg-[#E5C158] whitespace-nowrap shrink-0 cursor-pointer"
                    >
                      Pay with Pi
                    </button>
                  )}
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {msg && <div className="rounded-md border border-emerald-500/30 bg-emerald-500/10 p-3 text-xs text-emerald-200">{msg}</div>}
      {err && <div className="rounded-md border border-red-500/30 bg-red-500/10 p-3 text-xs text-red-200">{err}</div>}

      {payments.length === 0 ? (
        <div className="rounded-lg border border-white/10 bg-[#121620] p-10 text-center text-sm text-[#9AA3B5]">
          No transactions recorded for this account yet.
        </div>
      ) : filteredPayments.length === 0 ? (
        <div className="rounded-lg border border-white/10 bg-[#121620] p-10 text-center space-y-3">
          <div className="text-sm text-[#9AA3B5]">No transactions match the active filters.</div>
          <button
            type="button"
            onClick={() => {
              setSearchQuery('');
              setStatusFilter('ALL');
              setNetworkFilter('ALL');
              setTimeRange('ALL');
              setFavoritesOnly(false);
            }}
            className="rounded-md border border-white/15 px-4 py-2 text-xs text-[#F1F3F7] hover:border-[#D4AF37] cursor-pointer"
          >
            Reset Filters
          </button>
        </div>
      ) : groupBy === 'NONE' ? (
        <div className="overflow-x-auto rounded-lg border border-white/10 bg-[#121620]">
          <table className="w-full text-left text-xs">
            {renderTableHead()}
            <tbody className="divide-y divide-white/5">
              {sortedPayments.map(renderTransactionRow)}
            </tbody>
          </table>
        </div>
      ) : (
        <div className="space-y-4">
          {groupedPayments.map((group) => (
            <div key={group.key} className="overflow-x-auto rounded-lg border border-white/10 bg-[#121620]">
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-white/10 bg-[#0B0D12] px-4 py-3">
                <div className="flex items-center gap-2">
                  <Calendar className="h-3.5 w-3.5 text-[#D4AF37] shrink-0" />
                  <span className="font-display text-sm font-semibold text-[#F1F3F7]">{group.label}</span>
                </div>
                <div className="flex items-center gap-4 font-mono text-xs tabular-nums">
                  <span className="text-[#9AA3B5]">
                    {group.items.length} transaction{group.items.length === 1 ? '' : 's'}
                  </span>
                  <span className="font-semibold text-[#D4AF37]">
                    Subtotal: <PrivacyMask>{group.totalPi.toFixed(2)} Pi</PrivacyMask>
                  </span>
                </div>
              </div>
              <table className="w-full text-left text-xs">
                {renderTableHead()}
                <tbody className="divide-y divide-white/5">
                  {group.items.map(renderTransactionRow)}
                </tbody>
              </table>
            </div>
          ))}
        </div>
      )}

      {isExportModalOpen && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4 backdrop-blur-sm"
          onClick={() => setIsExportModalOpen(false)}
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-labelledby="export-csv-modal-title"
            className="w-full max-w-lg max-h-[90vh] overflow-y-auto rounded-lg border border-white/15 bg-[#121620] p-6 shadow-2xl space-y-5"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-start justify-between gap-4 border-b border-white/10 pb-4">
              <div className="space-y-1">
                <div className="flex items-center gap-2 text-[#D4AF37]">
                  <Calendar className="h-4 w-4 shrink-0" />
                  <span className="text-[11px] font-mono uppercase tracking-wider">
                    {exportFormat === 'PDF' ? 'PDF Report Confirmation' : 'CSV Export Confirmation'}
                  </span>
                </div>
                <h2 id="export-csv-modal-title" className="font-display text-lg font-semibold text-[#F1F3F7]">
                  {exportFormat === 'PDF' ? 'Generate Printable PDF Report' : 'Select Export Date Range'}
                </h2>
                <p className="text-xs text-[#9AA3B5]">
                  Export respects your active search, status, network, and time-range filters. Leave dates blank to include all filtered transactions.
                </p>
              </div>
              <button
                type="button"
                aria-label="Close export modal"
                onClick={() => setIsExportModalOpen(false)}
                className="rounded-md p-1.5 text-[#9AA3B5] hover:bg-white/5 hover:text-[#F1F3F7] cursor-pointer"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="flex items-center justify-between rounded-md border border-white/10 bg-[#0B0D12] px-3 py-2">
              <span className="text-xs text-[#9AA3B5]">Export format</span>
              <div role="group" aria-label="Export format" className="inline-flex gap-1">
                <button
                  type="button"
                  onClick={() => setExportFormat('CSV')}
                  className={`rounded px-2.5 py-1 text-[11px] font-semibold cursor-pointer ${
                    exportFormat === 'CSV' ? 'bg-[#D4AF37] text-[#0B0D12]' : 'text-[#9AA3B5] hover:text-[#F1F3F7]'
                  }`}
                >
                  CSV
                </button>
                <button
                  type="button"
                  onClick={() => setExportFormat('PDF')}
                  className={`rounded px-2.5 py-1 text-[11px] font-semibold cursor-pointer ${
                    exportFormat === 'PDF' ? 'bg-[#D4AF37] text-[#0B0D12]' : 'text-[#9AA3B5] hover:text-[#F1F3F7]'
                  }`}
                >
                  PDF Report
                </button>
              </div>
            </div>

            <div className="space-y-3">
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-[11px] text-[#9AA3B5] mr-1">Quick range:</span>
                <button
                  type="button"
                  onClick={() => applyDatePreset('ALL')}
                  className={`rounded border px-2.5 py-1 text-[11px] whitespace-nowrap cursor-pointer ${
                    !exportStartDate && !exportEndDate
                      ? 'border-[#D4AF37]/60 bg-[#D4AF37]/15 text-[#D4AF37]'
                      : 'border-white/15 bg-[#0B0D12] text-[#A3ACBE] hover:border-white/30'
                  }`}
                >
                  All Dates
                </button>
                <button
                  type="button"
                  onClick={() => applyDatePreset('7D')}
                  className="rounded border border-white/15 bg-[#0B0D12] px-2.5 py-1 text-[11px] text-[#A3ACBE] hover:border-[#D4AF37]/50 hover:text-[#F1F3F7] whitespace-nowrap cursor-pointer"
                >
                  Last 7 Days
                </button>
                <button
                  type="button"
                  onClick={() => applyDatePreset('30D')}
                  className="rounded border border-white/15 bg-[#0B0D12] px-2.5 py-1 text-[11px] text-[#A3ACBE] hover:border-[#D4AF37]/50 hover:text-[#F1F3F7] whitespace-nowrap cursor-pointer"
                >
                  Last 30 Days
                </button>
                <button
                  type="button"
                  onClick={() => applyDatePreset('MONTH')}
                  className="rounded border border-white/15 bg-[#0B0D12] px-2.5 py-1 text-[11px] text-[#A3ACBE] hover:border-[#D4AF37]/50 hover:text-[#F1F3F7] whitespace-nowrap cursor-pointer"
                >
                  This Month
                </button>
              </div>

              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <label className="block space-y-1.5">
                  <span className="block text-[11px] font-medium text-[#A3ACBE]">Start Date</span>
                  <input
                    type="date"
                    value={exportStartDate}
                    max={exportEndDate || undefined}
                    onChange={(e) => setExportStartDate(e.target.value)}
                    aria-label="Export start date"
                    className="w-full rounded-md border border-white/15 bg-[#0B0D12] px-3 py-2 font-mono text-xs text-[#F1F3F7] focus:border-[#D4AF37] focus:outline-none"
                  />
                </label>
                <label className="block space-y-1.5">
                  <span className="block text-[11px] font-medium text-[#A3ACBE]">End Date</span>
                  <input
                    type="date"
                    value={exportEndDate}
                    min={exportStartDate || undefined}
                    onChange={(e) => setExportEndDate(e.target.value)}
                    aria-label="Export end date"
                    className="w-full rounded-md border border-white/15 bg-[#0B0D12] px-3 py-2 font-mono text-xs text-[#F1F3F7] focus:border-[#D4AF37] focus:outline-none"
                  />
                </label>
              </div>
            </div>

            {isInvalidDateRange ? (
              <div className="rounded-md border border-red-500/35 bg-red-500/10 p-3 text-xs text-red-200">
                Start date must be on or before end date.
              </div>
            ) : (
              <div className="rounded-md border border-white/10 bg-[#0B0D12] p-3.5 text-xs space-y-1.5">
                <div className="flex items-center justify-between">
                  <span className="text-[#9AA3B5]">Transactions to export</span>
                  <span className="font-mono font-semibold text-[#F1F3F7] tabular-nums">
                    {exportCandidatePayments.length} of {filteredPayments.length} filtered
                  </span>
                </div>
                <div className="flex items-center justify-between">
                  <span className="text-[#9AA3B5]">Total export volume</span>
                  <span className="font-mono font-semibold text-[#D4AF37] tabular-nums">{exportTotalPi} Pi</span>
                </div>
                {exportCandidatePayments.length === 0 && (
                  <p className="pt-1 text-[11px] text-amber-300">
                    No filtered transactions fall within the selected date range.
                  </p>
                )}
              </div>
            )}

            <div className="flex items-center justify-end gap-3 border-t border-white/10 pt-4">
              <button
                type="button"
                onClick={() => setIsExportModalOpen(false)}
                className="rounded-md border border-white/15 px-4 py-2 text-xs font-medium text-[#A3ACBE] hover:border-white/30 hover:text-[#F1F3F7] whitespace-nowrap shrink-0 cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={handleConfirmExport}
                disabled={isInvalidDateRange || exportCandidatePayments.length === 0}
                className="inline-flex items-center justify-center gap-2 rounded-md bg-[#D4AF37] px-4 py-2 text-xs font-semibold text-[#0B0D12] hover:bg-[#E5C158] transition-colors whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
              >
                {exportFormat === 'PDF' ? (
                  <Printer className="h-3.5 w-3.5 shrink-0" />
                ) : (
                  <Download className="h-3.5 w-3.5 shrink-0" />
                )}
                <span>{exportFormat === 'PDF' ? 'Confirm & Download PDF' : 'Confirm & Download CSV'}</span>
              </button>
            </div>
          </div>
        </div>
      )}

      {editingNotePayment && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4 backdrop-blur-sm"
          onClick={() => setEditingNotePayment(null)}
        >
          <form
            role="dialog"
            aria-modal="true"
            aria-labelledby="private-note-modal-title"
            onSubmit={(e) => handleSavePrivateNote(e, false)}
            onClick={(e) => e.stopPropagation()}
            className="w-full max-w-md max-h-[90vh] overflow-y-auto rounded-lg border border-white/15 bg-[#121620] p-6 shadow-2xl space-y-4"
          >
            <div className="flex items-start justify-between gap-4 border-b border-white/10 pb-3">
              <div className="space-y-1">
                <div className="flex items-center gap-2 text-[#D4AF37]">
                  <StickyNote className="h-4 w-4 shrink-0" />
                  <span className="font-mono text-[11px] uppercase tracking-wider">Private Bookkeeping</span>
                </div>
                <h2 id="private-note-modal-title" className="font-display text-lg font-semibold text-[#F1F3F7]">
                  Transaction Label &amp; Note
                </h2>
                <p className="font-mono text-[11px] text-[#9AA3B5]">
                  {String(editingNotePayment.order_reference)} · {String(editingNotePayment.amountPi)} Pi
                </p>
              </div>
              <button
                type="button"
                aria-label="Close note editor"
                onClick={() => setEditingNotePayment(null)}
                className="rounded-md p-1.5 text-[#9AA3B5] hover:bg-white/5 hover:text-[#F1F3F7] cursor-pointer"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="space-y-2">
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="text-[11px] text-[#9AA3B5] mr-1">Quick labels:</span>
                {['Business Expense', 'Inventory', 'Client Billing', 'Reimbursable', 'Personal'].map((preset) => (
                  <button
                    key={preset}
                    type="button"
                    onClick={() => setNoteLabelInput(preset)}
                    className={`rounded border px-2 py-0.5 text-[11px] cursor-pointer ${
                      noteLabelInput === preset
                        ? 'border-[#D4AF37]/60 bg-[#D4AF37]/15 text-[#D4AF37]'
                        : 'border-white/15 bg-[#0B0D12] text-[#A3ACBE] hover:text-[#F1F3F7]'
                    }`}
                  >
                    {preset}
                  </button>
                ))}
              </div>
              <label className="block space-y-1.5">
                <span className="block text-[11px] font-medium text-[#A3ACBE]">Private Label (max 60 chars)</span>
                <input
                  type="text"
                  maxLength={60}
                  value={noteLabelInput}
                  onChange={(e) => setNoteLabelInput(e.target.value)}
                  placeholder="e.g., Q4 Hardware Purchase"
                  className="w-full rounded-md border border-white/15 bg-[#0B0D12] px-3 py-2 text-xs text-[#F1F3F7] placeholder:text-[#7E8799] focus:border-[#D4AF37] focus:outline-none"
                />
              </label>
              <label className="block space-y-1.5">
                <span className="block text-[11px] font-medium text-[#A3ACBE]">Private Note (visible only to you)</span>
                <textarea
                  rows={3}
                  maxLength={500}
                  value={noteTextInput}
                  onChange={(e) => setNoteTextInput(e.target.value)}
                  placeholder="Invoice reference, project code, or reconciliation memo..."
                  className="w-full rounded-md border border-white/15 bg-[#0B0D12] px-3 py-2 text-xs text-[#F1F3F7] placeholder:text-[#7E8799] focus:border-[#D4AF37] focus:outline-none"
                />
              </label>
            </div>

            <div className="flex items-center justify-between gap-2 border-t border-white/10 pt-4">
              <button
                type="button"
                disabled={savingNote}
                onClick={(e) => handleSavePrivateNote(e, true)}
                className="rounded-md border border-white/15 px-3 py-2 text-xs text-[#9AA3B5] hover:border-red-400/50 hover:text-red-300 whitespace-nowrap cursor-pointer disabled:opacity-40"
              >
                Clear Note
              </button>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => setEditingNotePayment(null)}
                  className="rounded-md border border-white/15 px-4 py-2 text-xs font-medium text-[#A3ACBE] hover:border-white/30 hover:text-[#F1F3F7] whitespace-nowrap cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={savingNote}
                  className="rounded-md bg-[#D4AF37] px-4 py-2 text-xs font-semibold text-[#0B0D12] hover:bg-[#E5C158] whitespace-nowrap cursor-pointer disabled:opacity-40"
                >
                  {savingNote ? 'Saving...' : 'Save Note'}
                </button>
              </div>
            </div>
          </form>
        </div>
      )}

      {disputeModalPayment && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4 backdrop-blur-sm"
          onClick={() => setDisputeModalPayment(null)}
        >
          <form
            role="dialog"
            aria-modal="true"
            aria-labelledby="dispute-modal-title"
            onSubmit={handleSubmitDispute}
            onClick={(e) => e.stopPropagation()}
            className="w-full max-w-lg max-h-[90vh] overflow-y-auto rounded-lg border border-white/15 bg-[#121620] p-6 shadow-2xl space-y-4"
          >
            <div className="flex items-start justify-between gap-4 border-b border-white/10 pb-3">
              <div className="space-y-1">
                <div className="flex items-center gap-2 text-red-300">
                  <AlertTriangle className="h-4 w-4 shrink-0" />
                  <span className="font-mono text-[11px] tracking-wider">Buyer Dispute Resolution</span>
                </div>
                <h2 id="dispute-modal-title" className="font-display text-lg font-semibold text-[#F1F3F7]">
                  Mark Transaction as Disputed
                </h2>
                <p className="font-mono text-[11px] text-[#9AA3B5]">
                  {String(disputeModalPayment.order_reference)} · {String(disputeModalPayment.business_name)} · {String(disputeModalPayment.amountPi)} Pi
                </p>
              </div>
              <button
                type="button"
                aria-label="Close dispute dialog"
                onClick={() => setDisputeModalPayment(null)}
                className="rounded-md p-1.5 text-[#9AA3B5] hover:bg-white/5 hover:text-[#F1F3F7] cursor-pointer"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="space-y-3">
              <label className="block space-y-1.5">
                <span className="block text-[11px] font-medium text-[#A3ACBE]">Dispute Reason Category</span>
                <select
                  value={disputeReason}
                  onChange={(e) => setDisputeReason(e.target.value)}
                  className="w-full rounded-md border border-white/15 bg-[#0B0D12] px-3 py-2 text-xs text-[#F1F3F7] focus:border-[#D4AF37] focus:outline-none"
                >
                  <option value="NON_DELIVERY">Non-Delivery (Item or Service Not Received)</option>
                  <option value="SIGNIFICANTLY_NOT_AS_DESCRIBED">Significantly Not As Described</option>
                  <option value="SERVICE_INCOMPLETE">Service Incomplete</option>
                  <option value="UNAUTHORIZED_CHARGE">Unauthorized Charge</option>
                </select>
              </label>

              <label className="block space-y-1.5">
                <span className="block text-[11px] font-medium text-[#A3ACBE]">Issue Summary (min 10 characters)</span>
                <textarea
                  required
                  minLength={10}
                  rows={2}
                  value={disputeDesc}
                  onChange={(e) => setDisputeDesc(e.target.value)}
                  placeholder="Summarize what went wrong with this order..."
                  className="w-full rounded-md border border-white/15 bg-[#0B0D12] px-3 py-2 text-xs text-[#F1F3F7] placeholder:text-[#7E8799] focus:border-[#D4AF37] focus:outline-none"
                />
              </label>

              <label className="block space-y-1.5">
                <span className="block text-[11px] font-medium text-[#A3ACBE]">
                  Supporting Evidence (communication logs, tracking numbers, discrepancy details)
                </span>
                <textarea
                  required
                  minLength={5}
                  rows={4}
                  value={disputeEvidence}
                  onChange={(e) => setDisputeEvidence(e.target.value)}
                  placeholder="Provide factual evidence to share with the merchant and dispute review team..."
                  className="w-full rounded-md border border-white/15 bg-[#0B0D12] px-3 py-2 text-xs text-[#F1F3F7] placeholder:text-[#7E8799] focus:border-[#D4AF37] focus:outline-none"
                />
              </label>

              <label className="block space-y-1.5">
                <span className="block text-[11px] font-medium text-[#A3ACBE]">Evidence Reference / Link (Optional)</span>
                <input
                  type="text"
                  maxLength={500}
                  value={disputeEvidenceRef}
                  onChange={(e) => setDisputeEvidenceRef(e.target.value)}
                  placeholder="Invoice # / tracking ID / receipt link"
                  className="w-full rounded-md border border-white/15 bg-[#0B0D12] px-3 py-2 font-mono text-xs text-[#F1F3F7] placeholder:text-[#7E8799] focus:border-[#D4AF37] focus:outline-none"
                />
              </label>
            </div>

            <div className="rounded-md border border-amber-500/25 bg-amber-500/10 p-3 text-[11px] text-amber-200">
              Submitting marks this payment as <span className="font-mono font-semibold">DISPUTED</span>, attaches your evidence, and notifies {String(disputeModalPayment.business_name)} immediately.
            </div>

            <div className="flex items-center justify-end gap-2 border-t border-white/10 pt-3">
              <button
                type="button"
                onClick={() => setDisputeModalPayment(null)}
                className="rounded-md border border-white/15 px-4 py-2 text-xs font-medium text-[#A3ACBE] hover:border-white/30 hover:text-[#F1F3F7] whitespace-nowrap cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={submittingDispute}
                className="rounded-md bg-red-500 px-4 py-2 text-xs font-semibold text-white hover:bg-red-400 whitespace-nowrap cursor-pointer disabled:opacity-50"
              >
                {submittingDispute ? 'Submitting...' : 'Submit Dispute & Notify Merchant'}
              </button>
            </div>
          </form>
        </div>
      )}

      {viewingDisputePayment && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4 backdrop-blur-sm"
          onClick={() => setViewingDisputePayment(null)}
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-labelledby="view-dispute-modal-title"
            onClick={(e) => e.stopPropagation()}
            className="w-full max-w-lg max-h-[90vh] overflow-y-auto rounded-lg border border-white/15 bg-[#121620] p-6 shadow-2xl space-y-4"
          >
            <div className="flex items-start justify-between gap-4 border-b border-white/10 pb-3">
              <div className="space-y-1">
                <div className="font-mono text-[11px] text-red-300">Dispute Record</div>
                <h2 id="view-dispute-modal-title" className="font-display text-lg font-semibold text-[#F1F3F7]">
                  {String(viewingDisputePayment.order_reference)} · {String(viewingDisputePayment.dispute_status || 'OPEN')}
                </h2>
              </div>
              <button
                type="button"
                aria-label="Close dispute details"
                onClick={() => setViewingDisputePayment(null)}
                className="rounded-md p-1.5 text-[#9AA3B5] hover:bg-white/5 hover:text-[#F1F3F7] cursor-pointer"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <div className="space-y-3 text-xs">
              <div>
                <div className="text-[#9AA3B5]">Reason Category</div>
                <div className="font-mono text-[#F1F3F7] mt-0.5">{String(viewingDisputePayment.dispute_reason_category || '-')}</div>
              </div>
              <div>
                <div className="text-[#9AA3B5]">Buyer Issue Summary</div>
                <div className="mt-1 rounded-md border border-white/10 bg-[#0B0D12] p-3 text-[#D1D7E3]">
                  {String(viewingDisputePayment.dispute_description || 'No description recorded.')}
                </div>
              </div>
              {(() => {
                let items: Array<{ type?: string; content?: string }> = [];
                try {
                  items = JSON.parse(String(viewingDisputePayment.dispute_evidence_json || '[]'));
                } catch {
                  items = [];
                }
                if (items.length === 0) return null;
                return (
                  <div>
                    <div className="text-[#9AA3B5]">Submitted Evidence</div>
                    <div className="mt-1 space-y-2">
                      {items.map((ev, idx) => (
                        <div key={idx} className="rounded-md border border-white/10 bg-[#0B0D12] p-3 text-[#D1D7E3]">
                          <div className="font-mono text-[10px] text-[#D4AF37] mb-1">{ev.type || 'EVIDENCE'}</div>
                          <div>{ev.content}</div>
                        </div>
                      ))}
                    </div>
                  </div>
                );
              })()}
              {Boolean(viewingDisputePayment.dispute_merchant_response) && (
                <div>
                  <div className="text-[#9AA3B5]">Merchant Response</div>
                  <div className="mt-1 rounded-md border border-emerald-500/25 bg-emerald-500/10 p-3 text-emerald-200">
                    {String(viewingDisputePayment.dispute_merchant_response)}
                  </div>
                </div>
              )}
            </div>
            <div className="flex justify-end border-t border-white/10 pt-3">
              <button
                type="button"
                onClick={() => setViewingDisputePayment(null)}
                className="rounded-md border border-white/15 px-4 py-2 text-xs text-[#F1F3F7] cursor-pointer"
              >
                Close
              </button>
            </div>
          </div>
        </div>
      )}

      <QrScannerModal
        isOpen={isQrScannerOpen}
        onClose={() => setIsQrScannerOpen(false)}
        onDetected={(searchValue) => {
          setSearchQuery(searchValue);
          setIsQrScannerOpen(false);
          setErr('');
          setMsg(`Applied scanned QR code "${searchValue}" to transaction search.`);
        }}
      />
    </div>
  );
}
