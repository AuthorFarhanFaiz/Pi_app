import { useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  ArrowDown,
  ArrowUp,
  ArrowUpDown,
  Calendar,
  CheckCircle2,
  Download,
  ExternalLink,
  Eye,
  FileText,
  Fingerprint,
  Layers,
  MessageSquarePlus,
  Package,
  Plus,
  Printer,
  QrCode,
  RotateCcw,
  Search,
  Send,
  ShoppingBag,
  Star,
  StickyNote,
  Tag,
  Truck,
  X,
} from 'lucide-react';
import { jsPDF } from 'jspdf';
import autoTable from 'jspdf-autotable';
import { startAuthentication } from '@simplewebauthn/browser';
import { sanitizeHttpsImageUrl } from '../../packages/shared/src/merchant-connector';
import { isOrderEligibleForReturn, STAGE_LABELS } from '../../packages/shared/src/order-lifecycle';
import { OrderLifecycleStage } from '../../packages/shared/src/types';
import {
  buildPiBlockExplorerTxUrl,
  getPiNetworkDisplayLabel,
  PI_BLOCK_EXPLORER_HOME,
} from '../../packages/shared/src/blockchain';
import { ApiError, apiRequest, asArray, type AuthUser, type PageRoute } from '../lib/api';
import { useCart } from '../lib/cart';
import { formatUserError, formatWebAuthnBrowserError } from '../lib/errors';
import { formatDateTime, formatInteger, formatPi, humanizeNetworkMode, humanizeStatus } from '../lib/format';
import { usePublicPiConfig } from '../lib/network';
import {
  buildIncompletePaymentHandler,
  detectWebAuthnCapabilities,
  ensurePiSdkInitialized,
  fetchPublicPiConfig,
  flushPendingIncompletePayments,
  getNetworkCopy,
  getWindowPi,
  isPiBrowserEnvironment,
  waitForWindowPi,
  type WebAuthnCapabilities,
} from '../lib/pi-sdk';
import { PrivacyMask, PrivacyModeToggle } from '../lib/privacy';
import { ErrorBoundary } from '../components/ErrorBoundary';
import { GuidanceBanner } from '../components/GuidanceBanner';
import { QrScannerModal } from '../components/QrScannerModal';
import { merchantElectronicsImg, merchantServicesImg } from '../assets/images';
import {
  AlertBanner,
  Button,
  EmptyState,
  LoadingGrid,
  Modal,
  PageHeader,
  SegmentedTabs,
  StatusText,
} from '../components/ui';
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

interface ListingVariantItem {
  sku: string;
  label: string;
  pricePi?: string;
  stock?: number;
  attributes?: Record<string, string>;
}

interface ListingItem {
  id: string;
  merchant_id?: string;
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
  discount_bps?: number;
  delivery_regions_json?: string;
  reputation_avg_x100?: number;
  image_url?: string | null;
  sku?: string | null;
  variants?: ListingVariantItem[];
  attributes?: Record<string, string>;
  availability_status?: string;
  availabilityStatus?: string;
  source_type?: string;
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
  guestCheckoutToken?: string;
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
  senderAddress?: string | null;
  receiverAddress?: string | null;
  piDirection?: string | null;
  completedAt?: string | null;
}

function parseRegions(jsonStr: unknown): string {
  try {
    const arr = JSON.parse(String(jsonStr || '["GLOBAL"]'));
    if (Array.isArray(arr) && arr.length > 0) return arr.join(', ');
  } catch {
    // ignore
  }
  return 'GLOBAL';
}

function sanitizeImageUrl(rawUrl: unknown, fallback: string): string {
  if (typeof rawUrl !== 'string') return fallback;
  const trimmed = rawUrl.trim();
  if (!trimmed) return fallback;
  if (trimmed.startsWith('/src/assets/') || trimmed.startsWith('/assets/')) return trimmed;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
      return parsed.toString();
    }
  } catch {
    // fallback below
  }
  return fallback;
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
  const [selectedCat, setSelectedCat] = useState(() =>
    initialTab?.startsWith('cat:') ? initialTab.slice(4) : ''
  );
  const [typeFilter, setTypeFilter] = useState<'ALL' | 'PRODUCT' | 'SERVICE'>('ALL');
  const [sortBy, setSortBy] = useState<'DEFAULT' | 'PRICE_ASC' | 'PRICE_DESC'>('DEFAULT');
  const [query, setQuery] = useState('');
  const [products, setProducts] = useState<ListingItem[]>([]);
  const [services, setServices] = useState<ListingItem[]>([]);
  const [requests, setRequests] = useState<PurchaseRequestItem[]>([]);
  const [activeTab, setActiveTab] = useState<'catalog' | 'matching'>(
    initialTab === 'matching' ? 'matching' : 'catalog'
  );
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const { addToCart, mutating: cartMutating } = useCart();
  const [orderingId, setOrderingId] = useState<string | null>(null);
  const [addingToCartId, setAddingToCartId] = useState<string | null>(null);

  // Item Inspection Modal
  const [inspectItem, setInspectItem] = useState<ListingItem | null>(null);
  const [selectedVariantSku, setSelectedVariantSku] = useState<string>('');
  const [orderQty, setOrderQty] = useState(1);

  // Purchase request form
  const [reqCat, setReqCat] = useState('cat_electronics');
  const [reqTitle, setReqTitle] = useState('');
  const [reqSpecs, setReqSpecs] = useState('');
  const [reqMaxPi, setReqMaxPi] = useState('50');
  const [reqQty, setReqQty] = useState(1);
  const [reqRegion, setReqRegion] = useState('GLOBAL');
  const [reqMsg, setReqMsg] = useState('');

  // Merchant Seller Offer Modal (on Purchase Requests)
  const [merchantOwnListings, setMerchantOwnListings] = useState<ListingItem[]>([]);
  const [offerModalReq, setOfferModalReq] = useState<PurchaseRequestItem | null>(null);
  const [offerListingId, setOfferListingId] = useState('');
  const [offerPricePi, setOfferPricePi] = useState('');
  const [offerTerms, setOfferTerms] = useState('Verified delivery within 5-7 business days via Pi Trade Connect');
  const [offerBusy, setOfferBusy] = useState(false);

  const [buyerEmail, setBuyerEmail] = useState(user?.email || '');

  useEffect(() => {
    if (user?.email && !buyerEmail) {
      setBuyerEmail(user.email);
    }
  }, [user?.email]);

  useEffect(() => {
    if (initialTab === 'matching' || initialTab === 'catalog') {
      setActiveTab(initialTab);
    } else if (initialTab?.startsWith('cat:')) {
      setActiveTab('catalog');
      setSelectedCat(initialTab.slice(4));
    }
  }, [initialTab]);

  const loadData = async (overrides?: { categoryId?: string; q?: string }) => {
    const activeCat = overrides?.categoryId !== undefined ? overrides.categoryId : selectedCat;
    const activeQuery = overrides?.q !== undefined ? overrides.q : query;
    setLoading(true);
    setError('');
    try {
      const [catRes, listRes, reqRes] = await Promise.all([
        apiRequest<{ categories?: CategoryItem[] }>('/api/v1/commerce/categories'),
        apiRequest<{ products?: ListingItem[]; services?: ListingItem[] }>(
          `/api/v1/commerce/listings?categoryId=${encodeURIComponent(activeCat)}&q=${encodeURIComponent(activeQuery)}`
        ),
        apiRequest<{ purchaseRequests?: PurchaseRequestItem[] }>('/api/v1/commerce/purchase-requests'),
      ]);
      const loadedCats = asArray<CategoryItem>(catRes.categories);
      setCategories(loadedCats);
      if (loadedCats.length > 0 && !loadedCats.some((c) => c.id === reqCat)) {
        setReqCat(loadedCats[0].id);
      }
      setProducts(asArray<ListingItem>(listRes.products));
      setServices(asArray<ListingItem>(listRes.services));
      setRequests(asArray<PurchaseRequestItem>(reqRes.purchaseRequests));
    } catch (e) {
      setError(formatUserError(e, 'Unable to load catalog data right now.'));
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

  useEffect(() => {
    if (user?.role === 'MERCHANT') {
      Promise.all([
        apiRequest<{ merchant?: { id?: string } }>('/api/v1/merchants/dashboard').catch(() => null),
        apiRequest<{ products?: ListingItem[]; services?: ListingItem[] }>('/api/v1/commerce/listings').catch(() => null),
      ]).then(([dash, all]) => {
        const myId = dash?.merchant?.id;
        if (!myId || !all) return;
        const own = [...asArray<ListingItem>(all.products), ...asArray<ListingItem>(all.services)].filter(
          (l) => l.merchant_id === myId
        );
        setMerchantOwnListings(own);
        if (own.length > 0 && !offerListingId) {
          setOfferListingId(own[0].id);
        }
      });
    } else {
      setMerchantOwnListings([]);
    }
  }, [user?.id, user?.role]);

  const handleSearchSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    void loadData();
  };

  const handleAddToCartListing = async (
    item: ListingItem,
    qty = 1,
    variant?: ListingVariantItem | null
  ) => {
    if (addingToCartId || cartMutating) return;
    setError('');
    setAddingToCartId(item.id);
    try {
      const ok = await addToCart({
        listingType: item.listingType,
        listingId: item.id,
        variantSku: variant?.sku || undefined,
        variantLabel: variant?.label || undefined,
        quantity: Math.max(1, qty),
        openDrawer: true,
      });
      if (ok) setInspectItem(null);
    } finally {
      setAddingToCartId(null);
    }
  };

  const handleOrderListing = async (item: ListingItem, qty = 1) => {
    if (orderingId) return;
    setError('');
    const emailToUse = buyerEmail.trim() || user?.email || '';
    if (!user && (!emailToUse || !emailToUse.includes('@'))) {
      setError('Please enter your email address for order receipts before starting checkout.');
      return;
    }
    setOrderingId(item.id);
    try {
      const res = await apiRequest<{ order: ActiveOrderState }>('/api/v1/commerce/orders', {
        method: 'POST',
        body: JSON.stringify({
          listingType: item.listingType,
          listingId: item.id,
          quantity: Math.max(1, qty),
          ...(emailToUse ? { buyerEmail: emailToUse } : {}),
          sourcePlatform: 'DIRECT_WEB',
        }),
      });
      setInspectItem(null);
      onStartCheckout(res.order);
      onNavigate('checkout');
    } catch (e) {
      setError(formatUserError(e));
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
      setReqMsg(`Request published. Found ${res.matchesFound} matching merchant listing(s).`);
      setReqTitle('');
      setReqSpecs('');
      await loadData();
    } catch (e) {
      setError(formatUserError(e));
    }
  };

  const handleSubmitSellerOffer = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!offerModalReq) return;
    const selectedListing = merchantOwnListings.find((l) => l.id === offerListingId);
    if (!selectedListing) {
      setError('Select one of your active products or services to attach to this quote.');
      return;
    }
    setOfferBusy(true);
    setError('');
    setReqMsg('');
    try {
      await apiRequest('/api/v1/commerce/seller-offers', {
        method: 'POST',
        body: JSON.stringify({
          purchaseRequestId: offerModalReq.id,
          listingType: selectedListing.listingType,
          listingId: selectedListing.id,
          offeredPricePi: offerPricePi,
          deliveryTerms: offerTerms.trim(),
        }),
      });
      setReqMsg(`Offer of ${formatPi(offerPricePi)} submitted for "${offerModalReq.title}".`);
      setOfferModalReq(null);
      await loadData();
    } catch (e) {
      setError(formatUserError(e));
    } finally {
      setOfferBusy(false);
    }
  };

  const displayedListings = useMemo(() => {
    const merged = [
      ...(typeFilter === 'SERVICE' ? [] : products),
      ...(typeFilter === 'PRODUCT' ? [] : services),
    ];
    if (sortBy === 'PRICE_ASC') {
      return [...merged].sort((a, b) => Number(a.pricePi) - Number(b.pricePi));
    }
    if (sortBy === 'PRICE_DESC') {
      return [...merged].sort((a, b) => Number(b.pricePi) - Number(a.pricePi));
    }
    return merged;
  }, [products, services, typeFilter, sortBy]);

  return (
    <div className="mx-auto max-w-7xl space-y-6 px-4 sm:px-6 py-8 sm:py-12">
      <PageHeader
        eyebrow="Global Pi Marketplace"
        title="Shop Products, Services & Custom Quotes"
        subtitle="Every item below is published by a registered seller on TRADE CONNECT PI. View item details, verify seller credentials, and pay directly through Pi Checkout."
        breadcrumbs={[
          { label: 'Home', page: 'home' },
          { label: 'Marketplace' },
        ]}
        onNavigate={onNavigate}
        actions={
          <SegmentedTabs
            ariaLabel="Marketplace views"
            activeId={activeTab}
            onChange={(id) => setActiveTab(id as 'catalog' | 'matching')}
            tabs={[
              { id: 'catalog', label: 'Listings', count: products.length + services.length },
              { id: 'matching', label: 'Request Quotes', count: requests.length },
            ]}
          />
        }
      />

      <GuidanceBanner
        storageKey="buyer_marketplace"
        title="Buying safely with Pi"
        description="Three simple steps from discovery to verified receipt."
        onNavigate={onNavigate}
        steps={[
          {
            title: 'Inspect seller details',
            detail: 'Check verification status, delivery regions, and stock availability before creating an order.',
          },
          {
            title: 'Authorize in Pi Wallet',
            detail: 'Totals are locked on the server and confirmed directly against the Pi blockchain.',
          },
          {
            title: 'Track orders & receipts',
            detail: 'Download CSV or PDF statements, leave verified reviews, or raise a dispute anytime.',
            page: 'transactions',
            actionLabel: 'Open My Orders',
          },
        ]}
      />

      {error && (
        <AlertBanner
          variant="error"
          message={error}
          onRetry={() => void loadData()}
          onDismiss={() => setError('')}
        />
      )}

      {reqMsg && (
        <AlertBanner
          variant="success"
          message={reqMsg}
          onDismiss={() => setReqMsg('')}
        />
      )}

      {activeTab === 'catalog' ? (
        <div className="space-y-6">
          <div className="flex flex-col gap-3 rounded-lg border border-subtle bg-surface p-4 shadow-xs">
            <div className="flex flex-col gap-3 lg:flex-row lg:items-center">
              <form onSubmit={handleSearchSubmit} className="flex flex-1 gap-2">
                <div className="relative flex-1">
                  <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-ink-muted" />
                  <input
                    type="search"
                    value={query}
                    onChange={(e) => setQuery(e.target.value)}
                    placeholder="Search products, services, or keywords..."
                    className="w-full min-h-[44px] rounded-md border border-strong bg-surface-alt pl-9 pr-3 py-2 text-sm text-ink placeholder:text-ink-muted focus:border-accent focus:outline-none"
                  />
                </div>
                <Button type="submit" variant="secondary">
                  Search
                </Button>
              </form>

              <div className="grid grid-cols-2 gap-2 sm:flex sm:flex-wrap sm:items-center">
                <select
                  value={selectedCat}
                  onChange={(e) => setSelectedCat(e.target.value)}
                  aria-label="Filter by category"
                  className="min-h-[44px] rounded-md border border-strong bg-surface-alt px-3 py-2 text-xs text-ink focus:border-accent focus:outline-none"
                >
                  <option value="">All Categories</option>
                  {categories.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.name}
                    </option>
                  ))}
                </select>

                <select
                  value={typeFilter}
                  onChange={(e) => setTypeFilter(e.target.value as 'ALL' | 'PRODUCT' | 'SERVICE')}
                  aria-label="Filter by listing type"
                  className="min-h-[44px] rounded-md border border-strong bg-surface-alt px-3 py-2 text-xs text-ink focus:border-accent focus:outline-none"
                >
                  <option value="ALL">All Types</option>
                  <option value="PRODUCT">Products Only</option>
                  <option value="SERVICE">Services Only</option>
                </select>

                <select
                  value={sortBy}
                  onChange={(e) => setSortBy(e.target.value as 'DEFAULT' | 'PRICE_ASC' | 'PRICE_DESC')}
                  aria-label="Sort listings"
                  className="col-span-2 sm:col-span-1 min-h-[44px] rounded-md border border-strong bg-surface-alt px-3 py-2 text-xs text-ink focus:border-accent focus:outline-none"
                >
                  <option value="DEFAULT">Newest First</option>
                  <option value="PRICE_ASC">Price: Low to High</option>
                  <option value="PRICE_DESC">Price: High to Low</option>
                </select>
              </div>
            </div>

            <div className="flex flex-col gap-2 border-t border-subtle pt-3 sm:flex-row sm:items-center sm:justify-between">
              <div className="text-xs text-ink-muted">
                Showing{' '}
                <span className="font-mono font-semibold text-ink tabular-nums">
                  {formatInteger(displayedListings.length)}
                </span>{' '}
                verified item{displayedListings.length === 1 ? '' : 's'}
                {selectedCat ? ` in ${categories.find((c) => c.id === selectedCat)?.name || 'selected category'}` : ''}.
              </div>
              <div className="flex items-center gap-2">
                <label htmlFor="buyer-receipt-email" className="text-xs text-ink-muted shrink-0">
                  Receipt Email:
                </label>
                <input
                  id="buyer-receipt-email"
                  type="email"
                  value={buyerEmail}
                  onChange={(e) => setBuyerEmail(e.target.value)}
                  placeholder="you@example.com"
                  className="min-h-[38px] w-full sm:w-60 rounded-md border border-strong bg-surface-alt px-3 py-1.5 text-xs text-ink placeholder:text-ink-muted focus:border-accent focus:outline-none"
                />
              </div>
            </div>
          </div>

          {loading ? (
            <LoadingGrid rows={6} />
          ) : displayedListings.length === 0 ? (
            <EmptyState
              icon={<Package className="h-9 w-9" />}
              title={
                selectedCat || query
                  ? 'No matching listings found'
                  : 'No seller listings published yet'
              }
              description={
                selectedCat || query
                  ? 'Try clearing your category filter or searching with broader keywords.'
                  : 'Every product and service on TRADE CONNECT PI comes from real seller accounts—never synthetic inventory. Open a Merchant account to publish the first listing, or connect WooCommerce.'
              }
              actionLabel={selectedCat || query ? 'Reset Search & Filters' : 'Start Selling'}
              onAction={() => {
                if (selectedCat || query) {
                  setSelectedCat('');
                  setQuery('');
                  setTypeFilter('ALL');
                  void loadData({ categoryId: '', q: '' });
                } else {
                  onNavigate('register', 'register');
                }
              }}
              secondaryLabel="Connect WooCommerce"
              onSecondaryAction={() => onNavigate('woocommerce')}
            />
          ) : (
            <div className="grid grid-cols-1 gap-6 md:grid-cols-2 lg:grid-cols-3">
              {displayedListings.map((item) => {
                const fallbackImg =
                  item.listingType === 'SERVICE' ? merchantServicesImg : merchantElectronicsImg;
                const ratingDisplay =
                  item.reputation_avg_x100 && Number(item.reputation_avg_x100) > 0
                    ? `${(Number(item.reputation_avg_x100) / 100).toFixed(1)}/5`
                    : null;
                const availability = item.availabilityStatus || item.availability_status;
                const isOutOfStock =
                  item.listingType === 'PRODUCT' &&
                  ((item.quantity_available ?? 0) < 1 || availability === 'OUT_OF_STOCK');
                return (
                  <article
                    key={item.id}
                    className="flex flex-col justify-between overflow-hidden rounded-lg border border-subtle bg-surface transition-colors hover:border-strong shadow-xs"
                  >
                    <div>
                      <div className="aspect-[4/3] w-full overflow-hidden bg-surface-alt">
                        <img
                          src={sanitizeImageUrl(item.image_url, fallbackImg)}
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
                        <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-ink-muted">
                          <span>
                            {item.listingType === 'SERVICE' ? 'Service' : 'Product'} · {item.category_name} · {item.country}
                          </span>
                          {item.sku && <span className="font-mono text-[10px]">SKU: {item.sku}</span>}
                        </div>
                        <h3 className="font-display text-lg font-semibold text-ink leading-snug">
                          {item.title}
                        </h3>
                        <p className="text-xs leading-relaxed text-ink-2 line-clamp-3">{item.description}</p>
                        <div className="pt-1 flex flex-wrap items-center justify-between gap-2 text-xs text-ink-muted">
                          <span>
                            Seller: <span className="text-ink font-medium">{item.business_name}</span> ·{' '}
                            <StatusText tone={item.verification_status === 'VERIFIED' ? 'good' : 'neutral'}>
                              {humanizeStatus(item.verification_status)}
                            </StatusText>
                          </span>
                          {ratingDisplay && (
                            <span className="inline-flex items-center gap-1 font-mono font-semibold text-accent">
                              <Star className="h-3 w-3 fill-current" />
                              {ratingDisplay}
                            </span>
                          )}
                        </div>
                      </div>
                    </div>

                    <div className="space-y-3 border-t border-subtle px-5 py-4">
                      <div className="flex items-center justify-between gap-3">
                        <div>
                          <div className="font-mono text-lg font-semibold text-accent tabular-nums">
                            {formatPi(item.pricePi)}
                          </div>
                          <div className="text-xs text-ink-muted tabular-nums">
                            {item.listingType === 'PRODUCT'
                              ? `${formatInteger(item.quantity_available ?? 0)} available`
                              : `${item.billing_unit || 'Fixed'} · ${item.delivery_days ?? 7}d delivery`}
                          </div>
                        </div>
                        {availability && (
                          <StatusText
                            tone={
                              availability === 'OUT_OF_STOCK' || availability === 'DISCONTINUED'
                                ? 'bad'
                                : availability === 'LOW_STOCK'
                                  ? 'warn'
                                  : 'good'
                            }
                          >
                            {humanizeStatus(availability)}
                          </StatusText>
                        )}
                      </div>
                      <div className="flex flex-wrap items-center gap-2">
                        <Button
                          type="button"
                          variant="secondary"
                          size="sm"
                          onClick={() => {
                            setInspectItem(item);
                            setSelectedVariantSku(item.variants?.[0]?.sku || '');
                            setOrderQty(1);
                          }}
                          aria-label={`Inspect details for ${item.title}`}
                        >
                          <Eye className="h-3.5 w-3.5" />
                          <span>Details</span>
                        </Button>
                        <Button
                          type="button"
                          variant="secondary"
                          size="sm"
                          disabled={isOutOfStock || cartMutating || addingToCartId === item.id}
                          onClick={() => void handleAddToCartListing(item, 1, item.variants?.[0] ?? null)}
                        >
                          <Plus className="h-3.5 w-3.5" />
                          <span>{addingToCartId === item.id ? 'Adding...' : 'Add to Cart'}</span>
                        </Button>
                        <Button
                          type="button"
                          size="sm"
                          className="ml-auto"
                          disabled={orderingId === item.id || isOutOfStock}
                          onClick={() => handleOrderListing(item, 1)}
                        >
                          <ShoppingBag className="h-3.5 w-3.5" />
                          <span>{orderingId === item.id ? 'Starting...' : 'Buy Now'}</span>
                        </Button>
                      </div>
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
            <form onSubmit={handleCreatePurchaseRequest} className="rounded-lg border border-subtle bg-surface p-6 space-y-4 shadow-xs">
              <h2 className="font-display text-lg font-semibold text-ink">Request a Custom Quote</h2>
              <p className="text-xs leading-relaxed text-ink-2">
                Describe what you need, your maximum budget in Pi, and delivery region. Eligible sellers are matched automatically and can submit competing quotes.
              </p>
              {!user && (
                <AlertBanner
                  variant="warning"
                  message="Sign in or create a free account to publish purchase requests."
                />
              )}
              <label className="block space-y-1.5 text-xs font-medium text-ink-2">
                <span>Category</span>
                <select
                  value={reqCat}
                  onChange={(e) => setReqCat(e.target.value)}
                  className="w-full min-h-[44px] rounded-md border border-strong bg-surface-alt px-3 py-2 text-sm text-ink focus:border-accent focus:outline-none"
                >
                  {categories.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.name}
                    </option>
                  ))}
                </select>
              </label>
              <label className="block space-y-1.5 text-xs font-medium text-ink-2">
                <span>What are you looking for?</span>
                <input
                  required
                  minLength={4}
                  value={reqTitle}
                  onChange={(e) => setReqTitle(e.target.value)}
                  placeholder="e.g. Custom Storefront Design or 25 Hardware Wallets"
                  className="w-full min-h-[44px] rounded-md border border-strong bg-surface-alt px-3 py-2 text-sm text-ink placeholder:text-ink-muted focus:border-accent focus:outline-none"
                />
              </label>
              <label className="block space-y-1.5 text-xs font-medium text-ink-2">
                <span>Specifications &amp; Requirements</span>
                <textarea
                  required
                  minLength={10}
                  rows={3}
                  value={reqSpecs}
                  onChange={(e) => setReqSpecs(e.target.value)}
                  placeholder="Include delivery deadline, technical specifications, or quality requirements..."
                  className="w-full rounded-md border border-strong bg-surface-alt px-3 py-2 text-sm text-ink placeholder:text-ink-muted focus:border-accent focus:outline-none"
                />
              </label>
              <div className="grid grid-cols-3 gap-3">
                <label className="space-y-1.5 text-xs font-medium text-ink-2">
                  <span>Max Budget (Pi)</span>
                  <input
                    required
                    type="number"
                    step="0.01"
                    min="0.01"
                    value={reqMaxPi}
                    onChange={(e) => setReqMaxPi(e.target.value)}
                    className="w-full min-h-[44px] rounded-md border border-strong bg-surface-alt px-3 py-2 font-mono text-sm text-ink focus:border-accent focus:outline-none"
                  />
                </label>
                <label className="space-y-1.5 text-xs font-medium text-ink-2">
                  <span>Qty</span>
                  <input
                    required
                    type="number"
                    min="1"
                    value={reqQty}
                    onChange={(e) => setReqQty(Number(e.target.value))}
                    className="w-full min-h-[44px] rounded-md border border-strong bg-surface-alt px-3 py-2 font-mono text-sm text-ink focus:border-accent focus:outline-none"
                  />
                </label>
                <label className="space-y-1.5 text-xs font-medium text-ink-2">
                  <span>Region</span>
                  <input
                    required
                    value={reqRegion}
                    onChange={(e) => setReqRegion(e.target.value)}
                    className="w-full min-h-[44px] rounded-md border border-strong bg-surface-alt px-3 py-2 text-sm text-ink focus:border-accent focus:outline-none"
                  />
                </label>
              </div>
              <Button type="submit" disabled={!user} className="w-full">
                Publish Request &amp; Match Sellers
              </Button>
            </form>
          </div>

          <div className="lg:col-span-7 space-y-4">
            {requests.length === 0 ? (
              <EmptyState
                icon={<Layers className="h-8 w-8" />}
                title="No buyer requests posted yet"
                description="Use the form on the left to describe an item or service you need, and eligible verified merchants will be matched automatically."
              />
            ) : (
              requests.map((r) => (
                <div key={r.id} className="rounded-lg border border-subtle bg-surface p-5 space-y-3 shadow-xs">
                  <div className="flex flex-wrap items-start justify-between gap-4">
                    <div>
                      <div className="text-xs text-ink-muted">
                        {r.category_name} · Region: {r.delivery_region} · {humanizeStatus(r.status)}
                      </div>
                      <h3 className="font-display text-base font-semibold text-ink">{r.title}</h3>
                    </div>
                    <div className="font-mono text-sm font-semibold text-accent tabular-nums shrink-0">
                      Up to {formatPi(r.maxPricePi)} × {formatInteger(r.quantity)}
                    </div>
                  </div>
                  <p className="text-xs leading-relaxed text-ink-2">{r.specifications}</p>

                  {r.matches.length > 0 && (
                    <div className="border-t border-subtle pt-3 space-y-1.5">
                      <div className="text-xs font-medium text-ink">Matched Seller Listings</div>
                      {r.matches.map((m) => (
                        <div key={m.id} className="flex items-center justify-between text-xs text-ink-2">
                          <span>
                            {m.business_name} ({humanizeStatus(m.verification_status)}) ·{' '}
                            {m.listing_type === 'SERVICE' ? 'Service' : 'Product'}
                          </span>
                          <span className="font-mono font-semibold text-accent tabular-nums">Match {m.match_score}%</span>
                        </div>
                      ))}
                    </div>
                  )}

                  {r.offers.length > 0 && (
                    <div className="border-t border-subtle pt-3 space-y-2">
                      <div className="text-xs font-medium text-ink">Seller Quotes Received ({r.offers.length})</div>
                      {r.offers.map((o) => (
                        <div
                          key={o.id}
                          className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-subtle bg-surface-alt p-2.5 text-xs"
                        >
                          <div className="space-y-0.5">
                            <div className="font-medium text-ink">{o.business_name}</div>
                            <div className="text-ink-muted">{o.delivery_terms}</div>
                          </div>
                          <div className="font-mono font-semibold text-accent tabular-nums">
                            {formatPi(o.offeredPricePi)}
                          </div>
                        </div>
                      ))}
                    </div>
                  )}

                  {user?.role === 'MERCHANT' && (
                    <div className="border-t border-subtle pt-3 flex items-center justify-between gap-2">
                      <span className="text-[11px] text-ink-muted">
                        {merchantOwnListings.length > 0
                          ? 'Submit an official quote linked to one of your active listings.'
                          : 'Publish an active product or service in Merchant Portal to send quotes.'}
                      </span>
                      {merchantOwnListings.length > 0 && (
                        <Button
                          type="button"
                          size="sm"
                          variant="secondary"
                          onClick={() => {
                            setOfferModalReq(r);
                            setOfferListingId(merchantOwnListings[0].id);
                            setOfferPricePi(r.maxPricePi);
                          }}
                        >
                          <Send className="h-3 w-3" />
                          <span>Send Seller Quote</span>
                        </Button>
                      )}
                    </div>
                  )}
                </div>
              ))
            )}
          </div>
        </div>
      )}

      {/* Inspect Listing Details Modal */}
      <Modal
        open={Boolean(inspectItem)}
        title={inspectItem?.title || 'Item Details'}
        eyebrow={
          inspectItem
            ? `${inspectItem.listingType === 'SERVICE' ? 'Service' : 'Product'} · ${inspectItem.category_name}`
            : undefined
        }
        onClose={() => setInspectItem(null)}
        maxWidth="max-w-xl"
      >
        {inspectItem && (() => {
          const activeVariant =
            inspectItem.variants?.find((v) => v.sku === selectedVariantSku) ||
            inspectItem.variants?.[0] ||
            null;
          const effectiveUnitPricePi = activeVariant?.pricePi || inspectItem.pricePi;
          const effectiveStock =
            typeof activeVariant?.stock === 'number'
              ? activeVariant.stock
              : (inspectItem.quantity_available ?? 0);
          const attrEntries = inspectItem.attributes
            ? Object.entries(inspectItem.attributes)
            : [];
          return (
          <div className="space-y-4">
            <div className="aspect-[16/9] w-full overflow-hidden rounded-md bg-surface-alt">
              <img
                src={sanitizeImageUrl(
                  inspectItem.image_url,
                  inspectItem.listingType === 'SERVICE' ? merchantServicesImg : merchantElectronicsImg
                )}
                alt={inspectItem.title}
                referrerPolicy="no-referrer"
                className="h-full w-full object-cover"
              />
            </div>

            <p className="text-xs leading-relaxed text-ink-2">{inspectItem.description}</p>

            {inspectItem.variants && inspectItem.variants.length > 0 && (
              <div className="space-y-2 rounded-md border border-subtle bg-surface-alt p-3.5 text-xs">
                <div className="font-medium text-ink">Select Variant / Option</div>
                <div className="flex flex-wrap gap-2">
                  {inspectItem.variants.map((v) => {
                    const selected = (activeVariant?.sku || '') === v.sku;
                    return (
                      <button
                        key={v.sku}
                        type="button"
                        onClick={() => setSelectedVariantSku(v.sku)}
                        className={`rounded-md border px-3 py-1.5 text-xs font-medium cursor-pointer transition-colors ${
                          selected
                            ? 'border-accent bg-accent-soft text-accent font-semibold'
                            : 'border-strong bg-surface text-ink-2 hover:border-accent'
                        }`}
                      >
                        {v.label} {v.pricePi ? `(${formatPi(v.pricePi)})` : ''}
                      </button>
                    );
                  })}
                </div>
              </div>
            )}

            <div className="grid grid-cols-2 gap-3 rounded-md border border-subtle bg-surface-alt p-3.5 text-xs">
              <div>
                <div className="text-ink-muted">Seller</div>
                <div className="mt-0.5 font-medium text-ink">{inspectItem.business_name}</div>
              </div>
              <div>
                <div className="text-ink-muted">Business Status</div>
                <div className="mt-0.5">
                  <StatusText tone={inspectItem.verification_status === 'VERIFIED' ? 'good' : 'gold'}>
                    {humanizeStatus(inspectItem.verification_status)}
                  </StatusText>
                </div>
              </div>
              <div>
                <div className="text-ink-muted">Delivery Regions</div>
                <div className="mt-0.5 font-mono text-ink-2">{parseRegions(inspectItem.delivery_regions_json)}</div>
              </div>
              <div>
                <div className="text-ink-muted">Availability</div>
                <div className="mt-0.5 font-mono text-ink-2">
                  {inspectItem.listingType === 'PRODUCT'
                    ? `${formatInteger(effectiveStock)} in stock`
                    : `${inspectItem.billing_unit || 'Fixed'} · ${inspectItem.delivery_days ?? 7} days`}
                </div>
              </div>
              {(inspectItem.sku || activeVariant?.sku) && (
                <div>
                  <div className="text-ink-muted">SKU</div>
                  <div className="mt-0.5 font-mono text-ink-2">{activeVariant?.sku || inspectItem.sku}</div>
                </div>
              )}
              {attrEntries.map(([k, v]) => (
                <div key={k}>
                  <div className="text-ink-muted">{k}</div>
                  <div className="mt-0.5 font-medium text-ink">{String(v)}</div>
                </div>
              ))}
            </div>

            {inspectItem.listingType === 'PRODUCT' && effectiveStock > 1 && (
              <div className="flex items-center justify-between rounded-md border border-subtle bg-surface-alt px-3.5 py-2.5 text-xs">
                <span className="text-ink-2">Quantity</span>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() => setOrderQty((q) => Math.max(1, q - 1))}
                    className="h-8 w-8 rounded border border-strong bg-surface text-ink hover:border-accent cursor-pointer"
                  >
                    -
                  </button>
                  <span className="w-8 text-center font-mono font-semibold text-ink tabular-nums">
                    {orderQty}
                  </span>
                  <button
                    type="button"
                    onClick={() =>
                      setOrderQty((q) => Math.min(effectiveStock || 1, q + 1))
                    }
                    className="h-8 w-8 rounded border border-strong bg-surface text-ink hover:border-accent cursor-pointer"
                  >
                    +
                  </button>
                </div>
              </div>
            )}

            <label className="block space-y-1.5 text-xs font-medium text-ink-2">
              <span>Buyer Receipt Email {user ? '(optional if signed in with Pi)' : ''}</span>
              <input
                type="email"
                required={!user}
                value={buyerEmail}
                onChange={(e) => setBuyerEmail(e.target.value)}
                placeholder={user && !user.email ? 'Optional for Pi OAuth orders' : 'you@example.com'}
                className="w-full min-h-[44px] rounded-md border border-strong bg-surface-alt px-3 py-2 text-sm text-ink placeholder:text-ink-muted focus:border-accent focus:outline-none"
              />
            </label>

            <div className="flex flex-wrap items-center justify-between gap-3 border-t border-subtle pt-4">
              <div>
                <div className="text-[11px] text-ink-muted">Estimated Total</div>
                <div className="font-mono text-xl font-bold text-accent tabular-nums">
                  {formatPi(Number(effectiveUnitPricePi) * (inspectItem.listingType === 'PRODUCT' ? orderQty : 1))}
                </div>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <Button type="button" variant="secondary" onClick={() => setInspectItem(null)}>
                  Close
                </Button>
                <Button
                  type="button"
                  variant="secondary"
                  disabled={
                    cartMutating ||
                    addingToCartId === inspectItem.id ||
                    (inspectItem.listingType === 'PRODUCT' && effectiveStock < 1)
                  }
                  onClick={() =>
                    void handleAddToCartListing(
                      inspectItem,
                      inspectItem.listingType === 'PRODUCT' ? orderQty : 1,
                      activeVariant
                    )
                  }
                >
                  <Plus className="h-4 w-4" />
                  <span>{addingToCartId === inspectItem.id ? 'Adding...' : 'Add to Cart'}</span>
                </Button>
                <Button
                  type="button"
                  disabled={
                    orderingId === inspectItem.id ||
                    (inspectItem.listingType === 'PRODUCT' && effectiveStock < 1)
                  }
                  onClick={() =>
                    handleOrderListing(inspectItem, inspectItem.listingType === 'PRODUCT' ? orderQty : 1)
                  }
                >
                  <ShoppingBag className="h-4 w-4" />
                  <span>{orderingId === inspectItem.id ? 'Creating Order...' : 'Order & Pay with Pi'}</span>
                </Button>
              </div>
            </div>
          </div>
          );
        })()}
      </Modal>

      {/* Merchant Seller Offer Modal */}
      <Modal
        open={Boolean(offerModalReq)}
        title="Send Quote for Buyer Request"
        eyebrow={offerModalReq?.title}
        onClose={() => setOfferModalReq(null)}
        maxWidth="max-w-lg"
      >
        {offerModalReq && (
          <form onSubmit={handleSubmitSellerOffer} className="space-y-4">
            <label className="block space-y-1.5 text-xs font-medium text-ink-2">
              <span>Your Active Listing</span>
              <select
                required
                value={offerListingId}
                onChange={(e) => setOfferListingId(e.target.value)}
                className="w-full min-h-[44px] rounded-md border border-strong bg-surface-alt px-3 py-2 text-sm text-ink focus:border-accent focus:outline-none"
              >
                {merchantOwnListings.map((l) => (
                  <option key={l.id} value={l.id}>
                    [{l.listingType}] {l.title} ({formatPi(l.pricePi)})
                  </option>
                ))}
              </select>
            </label>

            <label className="block space-y-1.5 text-xs font-medium text-ink-2">
              <span>Offered Total Price (Pi)</span>
              <input
                required
                type="number"
                step="0.01"
                min="0.01"
                value={offerPricePi}
                onChange={(e) => setOfferPricePi(e.target.value)}
                className="w-full min-h-[44px] rounded-md border border-strong bg-surface-alt px-3 py-2 font-mono text-sm text-ink focus:border-accent focus:outline-none"
              />
            </label>

            <label className="block space-y-1.5 text-xs font-medium text-ink-2">
              <span>Delivery Terms &amp; Timeline</span>
              <textarea
                required
                minLength={5}
                maxLength={500}
                rows={3}
                value={offerTerms}
                onChange={(e) => setOfferTerms(e.target.value)}
                className="w-full rounded-md border border-strong bg-surface-alt px-3 py-2 text-sm text-ink focus:border-accent focus:outline-none"
              />
            </label>

            <div className="flex justify-end gap-2 border-t border-subtle pt-3">
              <Button type="button" variant="secondary" onClick={() => setOfferModalReq(null)}>
                Cancel
              </Button>
              <Button type="submit" disabled={offerBusy}>
                {offerBusy ? 'Sending...' : 'Submit Offer'}
              </Button>
            </div>
          </form>
        )}
      </Modal>
    </div>
  );
}

export function CheckoutPage({
  order,
  onNavigate,
  onReceiptReady,
  onOrderCancelled,
}: {
  order: ActiveOrderState | null;
  onNavigate: (p: PageRoute) => void;
  onReceiptReady: (receipt: ReceiptState) => void;
  onOrderCancelled?: () => void;
}) {
  const [statusLog, setStatusLog] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [needsStepUp, setNeedsStepUp] = useState(false);
  const [stepUpActive, setStepUpActive] = useState(false);
  const [stepUpBusy, setStepUpBusy] = useState(false);
  const [hasWebAuthnCreds, setHasWebAuthnCreds] = useState(false);
  const [webAuthnCaps, setWebAuthnCaps] = useState<WebAuthnCapabilities | null>(null);
  const { publicConfig } = usePublicPiConfig();
  const [hasPiBrowser, setHasPiBrowser] = useState(false);

  useEffect(() => {
    void detectWebAuthnCapabilities().then(setWebAuthnCaps);
    setHasPiBrowser(isPiBrowserEnvironment());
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
      <div className="mx-auto max-w-2xl px-4 sm:px-6 py-20">
        <EmptyState
          icon={<ShoppingBag className="h-9 w-9" />}
          title="No active checkout order"
          description="Choose a product, service, or open invoice from the marketplace to start a server-verified Pi checkout."
          actionLabel="Browse Marketplace"
          onAction={() => onNavigate('listings')}
          secondaryLabel="View My Orders"
          onSecondaryAction={() => onNavigate('transactions')}
        />
      </div>
    );
  }

  const pushLog = (msg: string) => setStatusLog((prev) => [...prev, msg]);
  const checkoutHeaders: Record<string, string> = order.guestCheckoutToken
    ? { 'X-Guest-Checkout-Token': order.guestCheckoutToken }
    : {};

  const executeThreePhasePayment = async (useSandboxHarness: boolean) => {
    setError('');
    setBusy(true);
    setStatusLog([]);
    try {
      const cfg = publicConfig ?? (await fetchPublicPiConfig());
      if (useSandboxHarness && !cfg.sandboxHarnessActive) {
        throw new Error(
          `Testnet Sandbox testing is disabled because the server is running in "${cfg.piNetworkMode}" mode.`
        );
      }

      const piPaymentId = useSandboxHarness
        ? `pi_sandbox_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`
        : '';

      if (!useSandboxHarness) {
        if (isPiBrowserEnvironment()) {
          await waitForWindowPi(6000);
        }
        const pi = ensurePiSdkInitialized(cfg);
        pushLog(
          `Connecting to Pi SDK v2.0 (${humanizeNetworkMode(cfg.piNetworkMode)})...`
        );
        let activePiPaymentId = '';
        const authResult = await pi.authenticate(
          ['username', 'payments'],
          (incompletePayment) => {
            if (!incompletePayment?.identifier) return;
            pushLog(`Found incomplete payment (${incompletePayment.identifier}); checking server status...`);
            void apiRequest(`/api/v1/payments/${encodeURIComponent(incompletePayment.identifier)}/reconcile`, {
              method: 'POST',
              headers: { ...checkoutHeaders, 'X-Session-Passive': '1' },
              body: JSON.stringify({ txid: incompletePayment.transaction?.txid || undefined }),
            }).catch(() => {});
          }
        );
        if (!authResult?.user?.uid) {
          throw new Error('Pi Network did not return a verified payer identity. Reopen Pi Browser and sign in before paying.');
        }
void flushPendingIncompletePayments({ headers: checkoutHeaders, onLog: pushLog });
        if (authResult?.accessToken) {
          pushLog(`Pi account verified as @${authResult.user?.username || 'pioneer'}.`);
          await apiRequest('/api/v1/auth/pi-verify', {
            method: 'POST',
            headers: { 'X-Session-Passive': '1' },
            body: JSON.stringify({ accessToken: authResult.accessToken }),
          }).catch(() => {
            // Guest buyers without a platform session still proceed to payment approval/completion
          });
        }

        await pi.createPayment(
          {
            amount: Number(order.totalPi),
            memo: `TRADE CONNECT PI ${order.orderReference}`,
            metadata: {
              orderId: order.id,
              orderReference: order.orderReference,
              piAppId: cfg.piAppId || undefined,
            },
          },
          {
            onReadyForServerApproval: async (paymentId: string) => {
              activePiPaymentId = paymentId;
              pushLog(`1. Registering payment ${paymentId} on server...`);
              await apiRequest('/api/v1/payments/create', {
                method: 'POST',
                headers: checkoutHeaders,
                body: JSON.stringify({
                  orderId: order.id,
                  piPaymentId: paymentId,
                  payerPiUid: authResult?.user?.uid,
                }),
              });
              pushLog('2. Approving payment amount with Pi Platform...');
              await apiRequest('/api/v1/payments/approve', {
                method: 'POST',
                headers: checkoutHeaders,
                body: JSON.stringify({ piPaymentId: paymentId }),
              });
            },
            onReadyForServerCompletion: async (paymentId: string, txid: string) => {
              pushLog(`3. Confirming blockchain transaction ${txid.slice(0, 18)}...`);
              const comp = await apiRequest<{
                paymentId: string;
                piPaymentId: string;
                txid: string;
                orderId: string;
                orderReference: string;
                receipt: {
                  grossPi: string;
                  feePi: string;
                  netSellerPi: string;
                  network: string;
                  verifiedByPiApi: boolean;
                  senderAddress?: string | null;
                  receiverAddress?: string | null;
                  piDirection?: string | null;
                };
              }>('/api/v1/payments/complete', {
                method: 'POST',
                headers: checkoutHeaders,
                body: JSON.stringify({ piPaymentId: paymentId, txid }),
              });
              onReceiptReady({
                orderId: comp.orderId,
                orderReference: comp.orderReference,
                paymentId: comp.paymentId,
                piPaymentId: comp.piPaymentId,
                txid: comp.txid,
                completedAt: new Date().toISOString(),
                ...comp.receipt,
              });
              onNavigate('confirmation');
            },
            onCancel: (cancelledPaymentId?: string) => {
              const targetId = cancelledPaymentId || activePiPaymentId;
              if (targetId) {
                pushLog(`Cancelling payment ${targetId} on server...`);
                void apiRequest('/api/v1/payments/cancel', {
                  method: 'POST',
                  headers: checkoutHeaders,
                  body: JSON.stringify({
                    piPaymentId: targetId,
                    reason: 'Buyer cancelled in Pi Wallet',
                  }),
                }).catch(() => {});
              }
              setError('Payment cancelled in Pi Wallet. Your order has not been charged.');
            },
            onError: (err: Error) => setError(err?.message || 'Pi Wallet error occurred.'),
          }
        );
        return;
      }

      // Deterministic Testnet Sandbox 3-phase backend lifecycle verification
      pushLog(`1. Locking order total on server (${piPaymentId})...`);
      await apiRequest('/api/v1/payments/create', {
        method: 'POST',
        headers: checkoutHeaders,
        body: JSON.stringify({
          orderId: order.id,
          piPaymentId,
          payerPiUid: 'testnet_sandbox_pioneer',
        }),
      });

      pushLog('2. Approving server payment intent...');
      await apiRequest('/api/v1/payments/approve', {
        method: 'POST',
        headers: checkoutHeaders,
        body: JSON.stringify({ piPaymentId }),
      });

      const simulatedTxid = `testnet_tx_${crypto.randomUUID ? crypto.randomUUID().replace(/-/g, '') : Date.now().toString(16)}`;
      pushLog(`3. Recording Testnet verification (${simulatedTxid.slice(0, 20)}...)...`);
      const comp = await apiRequest<{
        paymentId: string;
        piPaymentId: string;
        txid: string;
        orderId: string;
        orderReference: string;
        receipt: {
          grossPi: string;
          feePi: string;
          netSellerPi: string;
          network: string;
          verifiedByPiApi: boolean;
          senderAddress?: string | null;
          receiverAddress?: string | null;
          piDirection?: string | null;
        };
      }>('/api/v1/payments/complete', {
        method: 'POST',
        headers: checkoutHeaders,
        body: JSON.stringify({ piPaymentId, txid: simulatedTxid }),
      });

      onReceiptReady({
        orderId: comp.orderId,
        orderReference: comp.orderReference,
        paymentId: comp.paymentId,
        piPaymentId: comp.piPaymentId,
        txid: comp.txid,
        completedAt: new Date().toISOString(),
        ...comp.receipt,
      });
      onNavigate('confirmation');
    } catch (e) {
      if (e instanceof ApiError && e.code === 'WEBAUTHN_STEP_UP_REQUIRED') {
        setNeedsStepUp(true);
        setStepUpActive(false);
      }
      setError(formatUserError(e));
    } finally {
      setBusy(false);
    }
  };

  const handleBiometricStepUp = async () => {
    setError('');
    if (webAuthnCaps && !webAuthnCaps.supported) {
      setError(webAuthnCaps.userGuidance);
      return;
    }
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
      pushLog('Biometric hardware check passed (15-minute high-value approval window active).');
    } catch (e) {
      setError(formatWebAuthnBrowserError(e));
    } finally {
      setStepUpBusy(false);
    }
  };

  return (
    <div className="mx-auto max-w-4xl space-y-6 px-4 sm:px-6 py-8 sm:py-12">
      <PageHeader
        eyebrow="Verified Pi Checkout"
        title={`Order ${order.orderReference}`}
        subtitle="Review itemized pricing and seller disclosures before authorizing your Pi payment."
        breadcrumbs={[
          { label: 'Home', page: 'home' },
          { label: 'Marketplace', page: 'listings' },
          { label: 'Checkout' },
        ]}
        onNavigate={onNavigate}
      />

      {/* 3-Step Visual Progress */}
      <ol className="grid grid-cols-3 gap-2 rounded-lg border border-subtle bg-surface p-3 text-xs shadow-xs">
        <li className="flex items-center gap-2 font-medium text-good">
          <CheckCircle2 className="h-4 w-4 shrink-0" />
          <span>1. Order Locked</span>
        </li>
        <li className="flex items-center gap-2 font-semibold text-accent">
          <span className="font-mono">02.</span>
          <span>2. Authorize Pi</span>
        </li>
        <li className="flex items-center gap-2 text-ink-muted">
          <span className="font-mono">03.</span>
          <span>3. Verified Receipt</span>
        </li>
      </ol>

      <div className="grid grid-cols-1 gap-6 md:grid-cols-12">
        <div className="md:col-span-7 rounded-lg border border-subtle bg-surface p-6 space-y-5 shadow-xs">
          <div className="space-y-1">
            <div className="text-xs text-ink-muted">Item / Service Ordered</div>
            <div className="text-base font-semibold text-ink">
              {order.itemTitle} (×{formatInteger(order.quantity)})
            </div>
          </div>

          <div className="border-t border-subtle pt-4 space-y-2.5 text-sm">
            <div className="flex justify-between text-ink-2">
              <span>Subtotal</span>
              <span className="font-mono tabular-nums">
                <PrivacyMask>{formatPi(order.subtotalPi)}</PrivacyMask>
              </span>
            </div>
            <div className="flex justify-between text-ink-2">
              <span>Merchant Discount</span>
              <span className="font-mono tabular-nums">
                -<PrivacyMask>{formatPi(order.discountPi)}</PrivacyMask>
              </span>
            </div>
            <div className="flex justify-between text-ink-2">
              <span>Platform Service Fee ({(order.effectiveRateBps / 100).toFixed(2)}%)</span>
              <span className="font-mono tabular-nums">
                <PrivacyMask>{formatPi(order.serviceFeePi)}</PrivacyMask>
              </span>
            </div>
            <div className="flex justify-between border-t border-subtle pt-3 text-base font-semibold text-ink">
              <span>Total Pi Payable</span>
              <span className="font-mono text-accent tabular-nums">
                <PrivacyMask>{formatPi(order.totalPi)}</PrivacyMask>
              </span>
            </div>
          </div>

          <div className="rounded-md border border-subtle bg-surface-alt p-4 text-xs text-ink-2 space-y-1.5">
            <div className="font-semibold text-ink">Seller Details</div>
            <div>Business: {order.merchant.business_name}</div>
            <div>
              Verification:{' '}
              <StatusText tone={order.merchant.verification_status === 'VERIFIED' ? 'good' : 'gold'}>
                {humanizeStatus(order.merchant.verification_status)}
              </StatusText>{' '}
              · Country: {order.merchant.country}
            </div>
            <div>Support Email: {order.merchant.support_email}</div>
          </div>
        </div>

        <div className="md:col-span-5 rounded-lg border border-subtle bg-surface p-6 space-y-4 shadow-xs">
          <h2 className="font-display text-lg font-semibold text-ink">Pay with Pi</h2>
          <p className="text-xs leading-relaxed text-ink-2">
            Amounts are locked server-side before wallet approval. Your order is marked paid only after server-verified blockchain completion.
          </p>

          {(needsStepUp || (Number(order.totalPi) >= 100 && hasWebAuthnCreds && !stepUpActive)) && (
            <div className="rounded-md border border-accent bg-accent-soft p-3.5 space-y-2.5 text-xs">
              <div className="flex items-start gap-2 text-ink">
                <Fingerprint className="h-4 w-4 text-accent shrink-0 mt-0.5" />
                <div>
                  <div className="font-semibold">Biometric Security Check Required</div>
                  <div className="text-ink-2 mt-0.5">
                    Orders of 100 Pi or more require TouchID, FaceID, or Passkey confirmation on your session.
                  </div>
                  {webAuthnCaps && !webAuthnCaps.supported && (
                    <div className="mt-1.5 text-warn font-medium">{webAuthnCaps.userGuidance}</div>
                  )}
                </div>
              </div>
              <Button
                type="button"
                disabled={stepUpBusy || Boolean(webAuthnCaps && !webAuthnCaps.supported)}
                onClick={handleBiometricStepUp}
                className="w-full"
              >
                <Fingerprint className="h-3.5 w-3.5" />
                <span>
                  {stepUpBusy
                    ? 'Waiting for Device...'
                    : webAuthnCaps && !webAuthnCaps.supported
                      ? 'Passkey Unavailable Here'
                      : 'Confirm with Passkey'}
                </span>
              </Button>
            </div>
          )}

          {stepUpActive && Number(order.totalPi) >= 100 && (
            <AlertBanner variant="success" message="Hardware biometric confirmation active for this order." />
          )}

          {error && <AlertBanner variant="error" message={error} onDismiss={() => setError('')} />}

          <div className="rounded-md border border-subtle bg-surface-alt p-3 text-[11px] space-y-1.5 text-ink-muted">
            <div className="flex items-center justify-between gap-2">
              <span>Network Mode</span>
              <span className="font-mono font-semibold text-accent text-right">
                {humanizeNetworkMode(publicConfig?.piNetworkMode)}
              </span>
            </div>
            <div className="flex items-center justify-between gap-2">
              <span>Pi App ID</span>
              <span className="font-mono text-ink truncate">
                {publicConfig?.piAppId || 'Sandbox Mode'}
              </span>
            </div>
            <div className="flex items-center justify-between gap-2">
              <span>Pi Browser</span>
              <span className={`font-mono font-semibold ${hasPiBrowser ? 'text-good' : 'text-warn'}`}>
                {hasPiBrowser ? 'Connected' : 'Standard Browser'}
              </span>
            </div>
          </div>

          {!hasPiBrowser && !(publicConfig?.sandboxHarnessActive ?? false) && (
            <AlertBanner
              variant="info"
              title={
                publicConfig?.piNetworkMode === 'mainnet'
                  ? 'Open inside Pi Browser to Sign Pi Mainnet Payments'
                  : 'Open inside Pi Browser to Sign Test-Pi Payments'
              }
              message={
                publicConfig?.piNetworkMode === 'mainnet'
                  ? 'Your order is locked server-side. Live Mainnet Pi payment authorization requires opening this site inside the official Pi Browser app so Pi Wallet can sign the transaction.'
                  : 'Your order is locked server-side. Live Test-Pi payment authorization requires opening this site inside the official Pi Browser app so Pi Wallet can sign the transaction.'
              }
            />
          )}

          <div className="space-y-3">
            <Button
              type="button"
              disabled={busy}
              onClick={() => executeThreePhasePayment(false)}
              className="w-full"
              size="lg"
            >
              {busy ? 'Processing Payment...' : 'Pay with Pi Browser Wallet'}
            </Button>
            {(publicConfig?.sandboxHarnessActive ?? false) && (
              <Button
                type="button"
                variant="secondary"
                disabled={busy}
                onClick={() => executeThreePhasePayment(true)}
                className="w-full"
                size="lg"
              >
                Complete Testnet Sandbox Payment
              </Button>
            )}
            {onOrderCancelled && (
              <Button
                type="button"
                variant="ghost"
                disabled={busy}
                onClick={() => {
                  onOrderCancelled();
                  onNavigate('listings');
                }}
                className="w-full"
              >
                Cancel Checkout &amp; Return to Marketplace
              </Button>
            )}
          </div>

          {statusLog.length > 0 && (
            <div className="rounded-md border border-subtle bg-surface-alt p-3 font-mono text-[11px] text-ink-2 space-y-1">
              {statusLog.map((line) => (
                <div key={line}>{line}</div>
              ))}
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
      <div className="mx-auto max-w-2xl px-4 sm:px-6 py-20">
        <EmptyState
          icon={<CheckCircle2 className="h-9 w-9" />}
          title="No receipt loaded"
          description="Your recent payment receipts are saved in your order history."
          actionLabel="View Order History"
          onAction={() => onNavigate('transactions')}
        />
      </div>
    );
  }

  const explorerUrl = buildPiBlockExplorerTxUrl(receipt.txid, receipt.network);
  const networkLabel = getPiNetworkDisplayLabel(receipt.network);

  return (
    <div className="mx-auto max-w-2xl px-4 sm:px-6 py-12 sm:py-16">
      <div className="rounded-lg border border-subtle bg-surface p-6 sm:p-8 space-y-6 shadow-xs">
        <div className="flex items-center gap-3">
          <CheckCircle2 className="h-8 w-8 text-good shrink-0" />
          <div>
            <div className="text-xs text-good font-semibold">
              {receipt.verifiedByPiApi ? 'Verified on Pi Platform API' : 'Testnet Sandbox Payment Confirmed'}
            </div>
            <h1 className="font-display text-2xl font-bold text-ink">
              Receipt · {receipt.orderReference}
            </h1>
          </div>
        </div>

        <p className="text-xs leading-relaxed text-ink-2">
          Your buyer payment has been recorded and verified by the backend ledger. You can inspect the on-chain transaction on the official Pi Block Explorer or download statements anytime in My Orders.
        </p>

        <div className="divide-y divide-subtle text-xs">
          <div className="flex justify-between py-2.5 gap-4">
            <span className="text-ink-muted">Verified Network</span>
            <span className="font-mono font-semibold text-accent">{networkLabel}</span>
          </div>
          <div className="flex justify-between py-2.5 gap-4">
            <span className="text-ink-muted">Verification Status</span>
            <span className="font-mono text-good">
              {receipt.verifiedByPiApi ? 'Verified by Pi Platform API' : 'Local Sandbox Verification'}
            </span>
          </div>
          <div className="flex justify-between py-2.5 gap-4">
            <span className="text-ink-muted">Pi Payment ID</span>
            <span className="font-mono text-ink truncate max-w-[260px]" title={receipt.piPaymentId}>
              <PrivacyMask>{receipt.piPaymentId}</PrivacyMask>
            </span>
          </div>
          <div className="flex flex-wrap items-center justify-between py-2.5 gap-2">
            <span className="text-ink-muted">Buyer Payment TXID</span>
            <div className="flex items-center gap-2 min-w-0">
              <span className="font-mono text-ink truncate max-w-[240px]" title={receipt.txid}>
                <PrivacyMask>{receipt.txid}</PrivacyMask>
              </span>
              {explorerUrl && (
                <a
                  href={explorerUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center gap-1 rounded border border-accent/50 bg-accent-soft px-2 py-0.5 text-[11px] font-medium text-accent hover:underline shrink-0"
                >
                  <span>Verify on Pi Explorer</span>
                  <ExternalLink className="h-3 w-3" />
                </a>
              )}
            </div>
          </div>
          {receipt.senderAddress && (
            <div className="flex justify-between py-2.5 gap-4">
              <span className="text-ink-muted">Sender Public Address</span>
              <span className="font-mono text-ink truncate max-w-[260px]" title={receipt.senderAddress}>
                <PrivacyMask>{receipt.senderAddress}</PrivacyMask>
              </span>
            </div>
          )}
          {receipt.receiverAddress && (
            <div className="flex justify-between py-2.5 gap-4">
              <span className="text-ink-muted">Receiver App Wallet</span>
              <span className="font-mono text-ink truncate max-w-[260px]" title={receipt.receiverAddress}>
                <PrivacyMask>{receipt.receiverAddress}</PrivacyMask>
              </span>
            </div>
          )}
          {receipt.completedAt && (
            <div className="flex justify-between py-2.5 gap-4">
              <span className="text-ink-muted">Confirmation Time</span>
              <span className="font-mono text-ink tabular-nums">{formatDateTime(receipt.completedAt)}</span>
            </div>
          )}
          <div className="flex justify-between py-2.5 gap-4">
            <span className="text-ink-muted">Total Buyer Payment</span>
            <span className="font-mono font-semibold text-accent tabular-nums">
              <PrivacyMask>{formatPi(receipt.grossPi)}</PrivacyMask>
            </span>
          </div>
          <div className="flex justify-between py-2.5 gap-4">
            <span className="text-ink-muted">Platform Service Fee</span>
            <span className="font-mono text-ink tabular-nums">
              <PrivacyMask>{formatPi(receipt.feePi)}</PrivacyMask>
            </span>
          </div>
          <div className="flex justify-between py-2.5 gap-4">
            <span className="text-ink-muted">Seller Net Accrued (Ledger)</span>
            <span className="font-mono text-ink tabular-nums">
              <PrivacyMask>{formatPi(receipt.netSellerPi)}</PrivacyMask>
            </span>
          </div>
        </div>

        <div className="flex flex-wrap gap-3 pt-2">
          {explorerUrl && (
            <a
              href={explorerUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex min-h-[40px] items-center gap-2 rounded-md border border-accent bg-accent-soft px-4 py-2 text-xs font-semibold text-accent hover:bg-accent/20 transition-colors"
            >
              <ExternalLink className="h-3.5 w-3.5" />
              <span>Verify on Pi Block Explorer</span>
            </a>
          )}
          <Button type="button" onClick={() => onNavigate('transactions')}>
            View My Orders &amp; Receipts
          </Button>
          <Button type="button" variant="secondary" onClick={() => onNavigate('listings')}>
            Continue Shopping
          </Button>
          <Button type="button" variant="ghost" onClick={() => window.print()}>
            <Printer className="h-3.5 w-3.5" />
            <span>Print Receipt</span>
          </Button>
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

function getStatusTone(status: string): 'good' | 'gold' | 'warn' | 'bad' | 'neutral' {
  switch (status.toUpperCase()) {
    case 'COMPLETED':
    case 'PAID':
    case 'FULFILLED':
      return 'good';
    case 'PENDING':
    case 'CREATED':
    case 'APPROVED':
    case 'REFUND_PENDING':
      return 'warn';
    case 'FAILED':
    case 'CANCELLED':
    case 'EXPIRED':
    case 'DISPUTED':
      return 'bad';
    case 'REFUNDED':
      return 'gold';
    default:
      return 'neutral';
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
  const { publicConfig } = usePublicPiConfig();
  const networkCopy = getNetworkCopy(publicConfig?.piNetworkMode);
  const activeView: 'all' | 'disputes' | 'invoices' | 'favorites' =
    initialSubTab === 'disputes'
      ? 'disputes'
      : initialSubTab === 'invoices'
        ? 'invoices'
        : initialSubTab === 'favorites'
          ? 'favorites'
          : 'all';

  const [payments, setPayments] = useState<Array<Record<string, unknown>>>([]);
  const [favoriteWallets, setFavoriteWallets] = useState<Array<Record<string, unknown>>>([]);
  const [openInvoices, setOpenInvoices] = useState<Array<ActiveOrderState & { sourcePlatform?: string; createdAt?: string }>>([]);
  const [searchQuery, setSearchQuery] = useState('');
  const [statusFilter, setStatusFilter] = useState(
    initialSubTab === 'disputes' ? 'DISPUTES_AND_REFUNDS' : 'ALL'
  );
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
  const [reconcilingPaymentId, setReconcilingPaymentId] = useState('');

  // Verified Buyer Review Modal
  const [reviewModalPayment, setReviewModalPayment] = useState<Record<string, unknown> | null>(null);
  const [reviewRating, setReviewRating] = useState(5);
  const [reviewComment, setReviewComment] = useState('');
  const [submittingReview, setSubmittingReview] = useState(false);
  const [reviewedOrderIds, setReviewedOrderIds] = useState<Record<string, boolean>>({});
  const [detailsModalPayment, setDetailsModalPayment] = useState<Record<string, unknown> | null>(null);

  // Full Order Lifecycle Tracking & Buyer Returns
  const [trackingOrder, setTrackingOrder] = useState<Record<string, unknown> | null>(null);
  const [trackingLoading, setTrackingLoading] = useState(false);
  const [orderDisputeReason, setOrderDisputeReason] = useState<'ITEM_NOT_RECEIVED' | 'WRONG_ITEM' | 'DAMAGED_ITEM' | 'NOT_AS_DESCRIBED' | 'DIGITAL_NOT_RECEIVED' | 'SERVICE_NOT_DELIVERED' | 'SERVICE_INCOMPLETE' | 'OTHER'>('ITEM_NOT_RECEIVED');
  const [orderDisputeDescription, setOrderDisputeDescription] = useState('');
  const [orderDisputeEvidenceRef, setOrderDisputeEvidenceRef] = useState('');
  const [submittingOrderDispute, setSubmittingOrderDispute] = useState(false);
  const [returnModalPayment, setReturnModalPayment] = useState<Record<string, unknown> | null>(null);
  const [returnReasonCategory, setReturnReasonCategory] = useState<
    'DAMAGED' | 'NOT_AS_DESCRIBED' | 'MISSING_ITEMS' | 'WRONG_ITEM' | 'CHANGED_MIND' | 'OTHER'
  >('DAMAGED');
  const [returnDescription, setReturnDescription] = useState('');
  const [returnEvidenceRef, setReturnEvidenceRef] = useState('');
  const [submittingReturn, setSubmittingReturn] = useState(false);

  useEffect(() => {
    if (activeView === 'disputes') {
      setStatusFilter('DISPUTES_AND_REFUNDS');
      setFavoritesOnly(false);
    } else if (activeView === 'favorites') {
      setFavoritesOnly(true);
      setStatusFilter('ALL');
    } else {
      setStatusFilter('ALL');
      setFavoritesOnly(false);
    }
  }, [activeView]);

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
        setErr(formatUserError(e, 'Unable to load payment history.'));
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
    if (
      !isExportModalOpen &&
      !editingNotePayment &&
      !disputeModalPayment &&
      !viewingDisputePayment &&
      !reviewModalPayment &&
      !detailsModalPayment &&
      !trackingOrder &&
      !returnModalPayment
    ) {
      return;
    }
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setIsExportModalOpen(false);
        setEditingNotePayment(null);
        setDisputeModalPayment(null);
        setViewingDisputePayment(null);
        setReviewModalPayment(null);
        setDetailsModalPayment(null);
        setTrackingOrder(null);
        setReturnModalPayment(null);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [
    isExportModalOpen,
    editingNotePayment,
    disputeModalPayment,
    viewingDisputePayment,
    reviewModalPayment,
    detailsModalPayment,
    trackingOrder,
    returnModalPayment,
  ]);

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

  const disputeStats = useMemo(() => {
    let disputed = 0;
    let refundPending = 0;
    let refunded = 0;
    for (const p of payments) {
      const st = String(p.status || '').toUpperCase();
      if (st === 'DISPUTED') disputed += 1;
      else if (st === 'REFUND_PENDING') refundPending += 1;
      else if (st === 'REFUNDED') refunded += 1;
    }
    return {
      disputed,
      refundPending,
      refunded,
      total: disputed + refundPending + refunded,
    };
  }, [payments]);

  const filteredPayments = useMemo(() => {
    const needle = searchQuery.trim().toLowerCase();
    const byAttributes = payments.filter((p) => {
      const rowStatus = String(p.status || '').toUpperCase();
      if (statusFilter === 'DISPUTES_AND_REFUNDS') {
        if (!['DISPUTED', 'REFUND_PENDING', 'REFUNDED'].includes(rowStatus)) return false;
      } else if (statusFilter !== 'ALL' && rowStatus !== statusFilter) {
        return false;
      }
      if (networkFilter !== 'ALL' && String(p.network_environment || '') !== networkFilter) return false;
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
    const signedOutCopy =
      activeView === 'disputes'
        ? {
            title: 'Sign in to view disputes & refunds',
            description:
              'Track open buyer disputes, merchant evidence responses, pending refunds, and on-chain verified Pi refund settlements.',
          }
        : activeView === 'invoices'
          ? {
              title: 'Sign in to view open invoices',
              description:
                'Review pending Pi invoices and subscription payment requests from verified merchants.',
            }
          : activeView === 'favorites'
            ? {
                title: 'Sign in to view saved sellers',
                description:
                  'Access your bookmarked Pi merchants and filter previous receipts by saved seller addresses.',
              }
            : {
                title: 'Sign in to view your orders & receipts',
                description:
                  'Access verified Pi payment receipts, pay pending invoices, review completed orders, or manage disputes.',
              };

    return (
      <div className="mx-auto max-w-2xl px-4 sm:px-6 py-20">
        <EmptyState
          icon={<FileText className="h-9 w-9" />}
          title={signedOutCopy.title}
          description={signedOutCopy.description}
          actionLabel="Sign In / Register"
          onAction={() => onNavigate('register')}
        />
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
    setMsg(`Exported ${exportCandidatePayments.length} transaction${exportCandidatePayments.length === 1 ? '' : 's'} to CSV.`);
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
    doc.text('TRADE CONNECT PI — TRANSACTION REPORT', 36, 30);
    doc.setTextColor(225, 229, 238);
    doc.setFontSize(9.5);
    const accountLabel = user.email || (user.piUsername ? `@${user.piUsername}` : user.fullName || user.id);
    doc.text(`Account: ${accountLabel}   |   Generated: ${generatedAt}`, 36, 48);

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
          `TRADE CONNECT PI Printable Statement · Page ${data.pageNumber} of ${pageCount}`,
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
      setErr(formatUserError(e));
    }
  };

  const openOrderTracking = async (orderId: string) => {
    setTrackingLoading(true);
    setErr('');
    try {
      const detail = await apiRequest<Record<string, unknown>>(
        `/api/v1/commerce/orders/${encodeURIComponent(orderId)}`
      );
      const [evidenceResult, disputeResult] = await Promise.all([
        apiRequest<{ evidence?: Array<Record<string, unknown>> }>(
          `/api/v1/trust/orders/${encodeURIComponent(orderId)}/evidence`
        ).catch(() => ({ evidence: [] })),
        apiRequest<{ disputes?: Array<Record<string, unknown>> }>(
          `/api/v1/trust/orders/${encodeURIComponent(orderId)}/disputes`
        ).catch(() => ({ disputes: [] })),
      ]);
      setTrackingOrder({
        ...detail,
        fulfillmentEvidence: evidenceResult.evidence || [],
        orderDisputes: disputeResult.disputes || [],
      });
    } catch (e) {
      setErr(formatUserError(e, 'Unable to load order tracking details.'));
    } finally {
      setTrackingLoading(false);
    }
  };

  const handleSubmitOrderDispute = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!trackingOrder) return;
    const order = (trackingOrder.order || {}) as Record<string, unknown>;
    setSubmittingOrderDispute(true);
    setErr('');
    setMsg('');
    try {
      const result = await apiRequest<{ disputeId: string }> (
        `/api/v1/trust/orders/${encodeURIComponent(String(order.id))}/disputes`,
        {
          method: 'POST',
          body: JSON.stringify({
            reasonCategory: orderDisputeReason,
            description: orderDisputeDescription.trim(),
            evidenceRefs: orderDisputeEvidenceRef.trim() ? [orderDisputeEvidenceRef.trim()] : [],
          }),
        }
      );
      setMsg(`Buyer protection case ${result.disputeId} opened for order ${String(order.order_reference)}.`);
      setOrderDisputeDescription('');
      setOrderDisputeEvidenceRef('');
      await openOrderTracking(String(order.id));
    } catch (e) {
      setErr(formatUserError(e, 'Unable to open buyer protection case.'));
    } finally {
      setSubmittingOrderDispute(false);
    }
  };

  const handleSubmitReturn = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!returnModalPayment) return;
    setSubmittingReturn(true);
    setErr('');
    setMsg('');
    try {
      const orderId = String(returnModalPayment.order_id);
      await apiRequest(`/api/v1/commerce/orders/${encodeURIComponent(orderId)}/returns`, {
        method: 'POST',
        body: JSON.stringify({
          reasonCategory: returnReasonCategory,
          description: returnDescription.trim(),
          evidenceRef: returnEvidenceRef.trim() || undefined,
        }),
      });
      setMsg(
        `Return request submitted for order ${String(returnModalPayment.order_reference)}. Awaiting merchant review.`
      );
      setReturnModalPayment(null);
      setReturnDescription('');
      setReturnEvidenceRef('');
      loadHistory();
    } catch (e) {
      setErr(formatUserError(e));
    } finally {
      setSubmittingReturn(false);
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
          res.merchantNotified ? ' Seller has been notified with your evidence.' : ''
        }`
      );
      setDisputeModalPayment(null);
      setDisputeDesc('');
      setDisputeEvidence('');
      setDisputeEvidenceRef('');
      loadHistory();
    } catch (e) {
      setErr(formatUserError(e));
    } finally {
      setSubmittingDispute(false);
    }
  };

  const handleSubmitReview = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!reviewModalPayment) return;
    const orderId = String(reviewModalPayment.order_id);
    setSubmittingReview(true);
    setErr('');
    setMsg('');
    try {
      await apiRequest('/api/v1/payments/reviews', {
        method: 'POST',
        body: JSON.stringify({
          orderId,
          rating: reviewRating,
          comment: reviewComment.trim(),
        }),
      });
      setReviewedOrderIds((prev) => ({ ...prev, [orderId]: true }));
      setMsg(`Thank you! Your ${reviewRating}/5 verified review for ${String(reviewModalPayment.business_name)} is published.`);
      setReviewModalPayment(null);
      setReviewComment('');
    } catch (e) {
      if (e instanceof ApiError && e.code === 'REVIEW_ALREADY_SUBMITTED') {
        setReviewedOrderIds((prev) => ({ ...prev, [orderId]: true }));
        setReviewModalPayment(null);
      }
      setErr(formatUserError(e));
    } finally {
      setSubmittingReview(false);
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
        setMsg(`Saved "${walletAddress}" to favorite sellers.`);
      } else {
        setFavoriteWallets((prev) =>
          prev.filter((f) => String(f.wallet_address || '').toLowerCase() !== walletAddress.toLowerCase())
        );
        setMsg(`Removed "${walletAddress}" from favorite sellers.`);
      }
    } catch (error) {
      setErr(formatUserError(error));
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
      setMsg(clearNote || (!res.privateLabel && !res.privateNote) ? 'Cleared private note.' : 'Saved private label and note.');
    } catch (error) {
      setErr(formatUserError(error));
    } finally {
      setSavingNote(false);
    }
  };

  const handleReconcilePayment = async (p: Record<string, unknown>) => {
    const piPaymentId = String(p.pi_payment_id || '').trim();
    if (!piPaymentId) return;
    setReconcilingPaymentId(piPaymentId);
    setErr('');
    setMsg('');
    try {
      const res = await apiRequest<{ localStatus?: string; txid?: string }>(
        `/api/v1/payments/${encodeURIComponent(piPaymentId)}/reconcile`,
        {
          method: 'POST',
          body: JSON.stringify({}),
        }
      );
      const statusLabel = humanizeStatus(res.localStatus || 'SYNCED');
      setMsg(
        res.txid
          ? `Payment reconciled with Pi Network (${statusLabel} · TXID: ${res.txid.slice(0, 12)}...).`
          : `Payment status synced with Pi Network (${statusLabel}).`
      );
      loadHistory();
    } catch (error) {
      setErr(formatUserError(error));
    } finally {
      setReconcilingPaymentId('');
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
      return <ArrowUpDown className="h-3 w-3 text-ink-muted" />;
    }
    return sortDirection === 'asc' ? (
      <ArrowUp className="h-3 w-3 text-accent" />
    ) : (
      <ArrowDown className="h-3 w-3 text-accent" />
    );
  };

  const getAriaSort = (field: 'DATE' | 'AMOUNT' | 'STATUS'): 'ascending' | 'descending' | 'none' => {
    if (sortField !== field) return 'none';
    return sortDirection === 'asc' ? 'ascending' : 'descending';
  };

  const renderTableHead = () => (
    <thead className="border-b border-subtle text-ink-muted">
      <tr>
        <th className="px-4 py-3">Transaction &amp; Order</th>
        <th className="px-4 py-3">Seller / Address</th>
        <th className="px-4 py-3">Network</th>
        <th className="px-4 py-3 text-right" aria-sort={getAriaSort('AMOUNT')}>
          <button
            type="button"
            onClick={() => handleToggleSort('AMOUNT')}
            className={`inline-flex items-center justify-end gap-1.5 font-medium hover:text-ink cursor-pointer whitespace-nowrap ${
              sortField === 'AMOUNT' ? 'text-accent' : ''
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
            className={`inline-flex items-center gap-1.5 font-medium hover:text-ink cursor-pointer whitespace-nowrap ${
              sortField === 'STATUS' ? 'text-accent' : ''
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
            className={`inline-flex items-center gap-1.5 font-medium hover:text-ink cursor-pointer whitespace-nowrap ${
              sortField === 'DATE' ? 'text-accent' : ''
            }`}
          >
            <span>Date</span>
            {renderSortIcon('DATE')}
          </button>
        </th>
        <th className="px-4 py-3">Notes</th>
        <th className="px-4 py-3 text-right">Actions</th>
      </tr>
    </thead>
  );

  const renderMobileCard = (p: Record<string, unknown>) => {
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
    const orderIdStr = String(p.order_id);
    const lifecycleStage = String(p.order_lifecycle_stage || p.order_status || 'PAID') as OrderLifecycleStage;
    const lifecycleLabel = STAGE_LABELS[lifecycleStage] || humanizeStatus(lifecycleStage);
    const canRequestReturn =
      p.status === 'COMPLETED' &&
      isOrderEligibleForReturn({
        lifecycleStage,
        paymentStatus: String(p.status || ''),
        completedAt: p.completed_at ? String(p.completed_at) : null,
      }).eligible;
    const canReview = p.status === 'COMPLETED' && (p.order_status === 'PAID' || p.order_status === 'FULFILLED') && !reviewedOrderIds[orderIdStr];

    return (
      <article key={String(p.id)} className="rounded-lg border border-subtle bg-surface p-4 space-y-3 shadow-xs">
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0 space-y-0.5">
            <div className="font-medium text-sm text-ink truncate">{String(p.business_name)}</div>
            <div className="font-mono text-[11px] text-ink-muted truncate">
              <PrivacyMask>{String(p.order_reference)}</PrivacyMask>
            </div>
            <div className="text-[11px] text-ink-2">
              Order: <span className="font-medium text-ink">{lifecycleLabel}</span>
              {Boolean(p.tracking_number) && (
                <span className="ml-2 font-mono text-ink-muted">
                  · Track: {String(p.tracking_number)}
                </span>
              )}
            </div>
          </div>
          <div className="text-right shrink-0 space-y-0.5">
            <div className="font-mono text-sm font-semibold text-accent tabular-nums">
              <PrivacyMask>{formatPi(String(p.amountPi || '0'))}</PrivacyMask>
            </div>
            <div>
              <StatusText tone={getStatusTone(String(p.status || ''))}>
                {humanizeStatus(p.status)}
              </StatusText>
            </div>
          </div>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-ink-muted border-t border-subtle pt-2.5">
          <div className="flex items-center gap-2 min-w-0">
            <span className="font-mono truncate max-w-[165px]" title={txDisplay}>
              <PrivacyMask>{txDisplay}</PrivacyMask>
            </span>
            {(() => {
              const explorerHref = buildPiBlockExplorerTxUrl(
                p.pi_txid ? String(p.pi_txid) : null,
                String(p.network_environment || '')
              );
              return explorerHref ? (
                <a
                  href={explorerHref}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center gap-1 font-medium text-accent hover:underline shrink-0"
                >
                  <span>Explorer</span>
                  <ExternalLink className="h-3 w-3" />
                </a>
              ) : null;
            })()}
          </div>
          <span className="tabular-nums">{formatDateTime(p.created_at)}</span>
        </div>

        {(privateLabel || privateNote) && (
          <div className="rounded bg-surface-alt p-2 text-[11px] text-ink-2">
            {privateLabel && <span className="font-semibold text-accent mr-2">[{privateLabel}]</span>}
            {privateNote}
          </div>
        )}

        <div className="flex flex-wrap items-center gap-2 border-t border-subtle pt-2.5">
          <button
            type="button"
            disabled={trackingLoading}
            onClick={() => void openOrderTracking(orderIdStr)}
            className="inline-flex min-h-[36px] items-center gap-1 rounded border border-accent/50 bg-accent-soft px-2.5 py-1 text-xs font-medium text-accent cursor-pointer"
          >
            <Truck className="h-3 w-3" />
            <span>Track Order</span>
          </button>
          <button
            type="button"
            onClick={() => setDetailsModalPayment(p)}
            className="inline-flex min-h-[36px] items-center gap-1 rounded border border-strong bg-surface-alt px-2.5 py-1 text-xs text-ink-2 hover:text-ink cursor-pointer"
          >
            <Eye className="h-3 w-3" />
            <span>Receipt Details</span>
          </button>
          {recipientAddr && (
            <button
              type="button"
              disabled={isTogglingFav}
              onClick={() => handleToggleFavoriteWallet(p)}
              className={`inline-flex min-h-[36px] items-center gap-1 rounded border px-2.5 py-1 text-xs cursor-pointer ${
                isFav
                  ? 'border-accent bg-accent-soft text-accent font-semibold'
                  : 'border-strong bg-surface-alt text-ink-2 hover:text-ink'
              }`}
            >
              <Star className={`h-3 w-3 ${isFav ? 'fill-current' : ''}`} />
              <span>{isFav ? 'Saved' : 'Save Seller'}</span>
            </button>
          )}
          <button
            type="button"
            onClick={() => openNoteEditor(p)}
            className="inline-flex min-h-[36px] items-center gap-1 rounded border border-strong bg-surface-alt px-2.5 py-1 text-xs text-ink-2 hover:text-ink cursor-pointer"
          >
            <StickyNote className="h-3 w-3" />
            <span>{privateLabel || privateNote ? 'Edit Note' : 'Add Note'}</span>
          </button>
          {canReview && (
            <button
              type="button"
              onClick={() => {
                setReviewModalPayment(p);
                setReviewRating(5);
                setReviewComment('');
              }}
              className="inline-flex min-h-[36px] items-center gap-1 rounded border border-accent bg-accent-soft px-2.5 py-1 text-xs text-accent font-medium cursor-pointer"
            >
              <MessageSquarePlus className="h-3 w-3" />
              <span>Rate Order</span>
            </button>
          )}
          {Boolean(p.pi_payment_id) &&
            (p.status === 'PENDING' ||
              p.status === 'APPROVED' ||
              p.local_settlement_status === 'PI_COMPLETE_CONFIRMED' ||
              p.local_settlement_status === 'RECOVERY_REQUIRED') && (
            <button
              type="button"
              disabled={reconcilingPaymentId === String(p.pi_payment_id)}
              onClick={() => void handleReconcilePayment(p)}
              className="inline-flex min-h-[36px] items-center rounded border border-accent bg-accent-soft px-2.5 py-1 text-xs text-accent font-medium cursor-pointer disabled:opacity-50"
            >
              {reconcilingPaymentId === String(p.pi_payment_id) ? 'Reconciling...' : 'Reconcile'}
            </button>
          )}
          {canRequestReturn && (
            <button
              type="button"
              onClick={() => {
                setReturnModalPayment(p);
                setReturnReasonCategory('DAMAGED');
                setReturnDescription('');
                setReturnEvidenceRef('');
              }}
              className="inline-flex min-h-[36px] items-center gap-1 rounded border border-strong bg-surface-alt px-2.5 py-1 text-xs text-ink font-medium cursor-pointer"
            >
              <RotateCcw className="h-3 w-3" />
              <span>Return</span>
            </button>
          )}
          {p.status === 'COMPLETED' && (
            <>
              <button
                type="button"
                onClick={() => handleRequestRefund(orderIdStr)}
                className="inline-flex min-h-[36px] items-center rounded border border-strong bg-surface-alt px-2.5 py-1 text-xs text-accent font-medium cursor-pointer"
              >
                Refund
              </button>
              <button
                type="button"
                onClick={() => openDisputeModal(p)}
                className="inline-flex min-h-[36px] items-center rounded border border-bad-border bg-bad-soft px-2.5 py-1 text-xs text-bad font-medium cursor-pointer"
              >
                Dispute
              </button>
            </>
          )}
          {p.status === 'DISPUTED' && (
            <button
              type="button"
              onClick={() => setViewingDisputePayment(p)}
              className="inline-flex min-h-[36px] items-center rounded border border-bad-border bg-bad-soft px-2.5 py-1 text-xs text-bad font-medium cursor-pointer"
            >
              View Dispute
            </button>
          )}
        </div>
      </article>
    );
  };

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
    const orderIdStr = String(p.order_id);
    const lifecycleStage = String(p.order_lifecycle_stage || p.order_status || 'PAID') as OrderLifecycleStage;
    const lifecycleLabel = STAGE_LABELS[lifecycleStage] || humanizeStatus(lifecycleStage);
    const canRequestReturn =
      p.status === 'COMPLETED' &&
      isOrderEligibleForReturn({
        lifecycleStage,
        paymentStatus: String(p.status || ''),
        completedAt: p.completed_at ? String(p.completed_at) : null,
      }).eligible;
    const canReview = p.status === 'COMPLETED' && (p.order_status === 'PAID' || p.order_status === 'FULFILLED') && !reviewedOrderIds[orderIdStr];

    return (
      <tr key={String(p.id)} className="hover:bg-surface-hover/50">
        <td className="px-4 py-3">
          <div className="flex items-center gap-1.5">
            <span className="font-mono text-ink max-w-[165px] truncate" title={txDisplay}>
              <PrivacyMask>{txDisplay}</PrivacyMask>
            </span>
            {(() => {
              const explorerHref = buildPiBlockExplorerTxUrl(
                p.pi_txid ? String(p.pi_txid) : null,
                String(p.network_environment || '')
              );
              return explorerHref ? (
                <a
                  href={explorerHref}
                  target="_blank"
                  rel="noopener noreferrer"
                  title="Verify on Pi Block Explorer"
                  className="inline-flex items-center gap-0.5 text-[10px] font-medium text-accent hover:underline shrink-0"
                >
                  <span>Explorer</span>
                  <ExternalLink className="h-2.5 w-2.5" />
                </a>
              ) : null;
            })()}
          </div>
          <div className="font-mono text-[11px] text-ink-muted whitespace-nowrap">
            <PrivacyMask>{String(p.order_reference)}</PrivacyMask>
          </div>
        </td>
        <td className="px-4 py-3">
          <div className="text-ink font-medium">{String(p.business_name)}</div>
          {recipientAddr && (
            <div className="mt-0.5 flex items-center gap-2">
              <span className="font-mono text-[11px] text-ink-muted max-w-[175px] truncate" title={recipientAddr}>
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
                    ? 'border-accent bg-accent-soft text-accent'
                    : 'border-strong bg-surface-alt text-ink-muted hover:border-accent hover:text-accent'
                }`}
              >
                <Star className={`h-2.5 w-2.5 shrink-0 ${isFav ? 'fill-current' : ''}`} />
                <span>{isFav ? 'Saved' : 'Save'}</span>
              </button>
            </div>
          )}
        </td>
        <td className="px-4 py-3 font-mono text-ink-muted whitespace-nowrap">{String(p.network_environment)}</td>
        <td className="px-4 py-3 text-right font-mono font-semibold text-accent tabular-nums whitespace-nowrap">
          <PrivacyMask>{formatPi(String(p.amountPi || '0'))}</PrivacyMask>
        </td>
        <td className="px-4 py-3 whitespace-nowrap">
          <div>
            <StatusText tone={getStatusTone(String(p.status || ''))}>
              {humanizeStatus(p.status)}
            </StatusText>
          </div>
          <div className="text-[11px] text-ink-muted mt-0.5">{lifecycleLabel}</div>
        </td>
        <td className="px-4 py-3 text-ink-muted tabular-nums whitespace-nowrap">
          {formatDateTime(p.created_at)}
        </td>
        <td className="px-4 py-3 max-w-[200px]">
          <div className="flex flex-col gap-1">
            {privateLabel && (
              <span className="inline-flex w-fit items-center gap-1 rounded border border-accent/40 bg-accent-soft px-1.5 py-0.5 text-[10px] font-medium text-accent whitespace-nowrap">
                <Tag className="h-2.5 w-2.5 shrink-0" />
                <span>{privateLabel}</span>
              </span>
            )}
            {privateNote ? (
              <span className="text-[11px] text-ink-2 truncate" title={privateNote}>
                {privateNote}
              </span>
            ) : (
              !privateLabel && <span className="text-[11px] text-ink-muted">—</span>
            )}
          </div>
        </td>
        <td className="px-4 py-3 text-right space-x-2.5 whitespace-nowrap">
          <button
            type="button"
            disabled={trackingLoading}
            onClick={() => void openOrderTracking(orderIdStr)}
            className="inline-flex items-center gap-1 text-xs font-medium text-accent hover:underline cursor-pointer"
          >
            <Truck className="h-3 w-3 shrink-0" />
            <span>Track</span>
          </button>
          <button
            type="button"
            onClick={() => setDetailsModalPayment(p)}
            className="inline-flex items-center gap-1 text-xs text-ink-2 hover:text-accent cursor-pointer"
          >
            <Eye className="h-3 w-3 shrink-0" />
            <span>Details</span>
          </button>
          <button
            type="button"
            onClick={() => openNoteEditor(p)}
            className="inline-flex items-center gap-1 text-xs text-ink-2 hover:text-accent cursor-pointer"
          >
            <StickyNote className="h-3 w-3 shrink-0" />
            <span>{privateLabel || privateNote ? 'Edit Note' : 'Note'}</span>
          </button>
          {canReview && (
            <button
              type="button"
              onClick={() => {
                setReviewModalPayment(p);
                setReviewRating(5);
                setReviewComment('');
              }}
              className="text-xs font-medium text-accent hover:underline cursor-pointer"
            >
              Rate
            </button>
          )}
          {Boolean(p.pi_payment_id) &&
            (p.status === 'PENDING' ||
              p.status === 'APPROVED' ||
              p.local_settlement_status === 'PI_COMPLETE_CONFIRMED' ||
              p.local_settlement_status === 'RECOVERY_REQUIRED') && (
            <button
              type="button"
              disabled={reconcilingPaymentId === String(p.pi_payment_id)}
              onClick={() => void handleReconcilePayment(p)}
              className="text-xs font-medium text-accent hover:underline cursor-pointer disabled:opacity-50"
            >
              {reconcilingPaymentId === String(p.pi_payment_id) ? 'Reconciling...' : 'Reconcile'}
            </button>
          )}
          {canRequestReturn && (
            <button
              type="button"
              onClick={() => {
                setReturnModalPayment(p);
                setReturnReasonCategory('DAMAGED');
                setReturnDescription('');
                setReturnEvidenceRef('');
              }}
              className="text-xs font-medium text-ink hover:text-accent hover:underline cursor-pointer"
            >
              Return
            </button>
          )}
          {p.status === 'COMPLETED' && (
            <>
              <button type="button" onClick={() => handleRequestRefund(orderIdStr)} className="text-xs text-ink-2 hover:text-accent hover:underline cursor-pointer">
                Refund
              </button>
              <button
                type="button"
                onClick={() => openDisputeModal(p)}
                className="text-xs font-medium text-bad hover:underline cursor-pointer"
              >
                Dispute
              </button>
            </>
          )}
          {p.status === 'DISPUTED' && (
            <button
              type="button"
              onClick={() => setViewingDisputePayment(p)}
              className="text-xs font-medium text-bad hover:underline cursor-pointer"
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

  const accountDisplay = user.email || (user.piUsername ? `@${user.piUsername}` : user.fullName);
  const headerConfig =
    activeView === 'disputes'
      ? {
          eyebrow: 'Buyer Protection & Refund Resolution',
          title: 'Disputes & Refunds',
          subtitle: `Open disputes, pending refunds, and on-chain verified Pi refund settlements for ${accountDisplay}`,
          breadcrumbs: [
            { label: 'Home', page: 'home' as PageRoute },
            { label: 'Orders & Receipts', page: 'transactions' as PageRoute },
            { label: 'Disputes & Refunds' },
          ],
        }
      : activeView === 'invoices'
        ? {
            eyebrow: 'Merchant Billing & Subscriptions',
            title: 'Open Invoices & Payment Requests',
            subtitle: `Unpaid merchant invoices and recurring Pi checkout requests for ${accountDisplay}`,
            breadcrumbs: [
              { label: 'Home', page: 'home' as PageRoute },
              { label: 'Orders & Receipts', page: 'transactions' as PageRoute },
              { label: 'Open Invoices' },
            ],
          }
        : activeView === 'favorites'
          ? {
              eyebrow: 'Trusted Merchants & Saved Addresses',
              title: 'Saved Pi Sellers',
              subtitle: `Orders with your saved sellers and favorite merchant addresses for ${accountDisplay}`,
              breadcrumbs: [
                { label: 'Home', page: 'home' as PageRoute },
                { label: 'Orders & Receipts', page: 'transactions' as PageRoute },
                { label: 'Saved Sellers' },
              ],
            }
          : {
              eyebrow: 'Orders, Receipts & Disputes',
              title: 'My Orders & Payment History',
              subtitle: `Verified receipts, open invoices, and transaction exports for ${accountDisplay}`,
              breadcrumbs: [
                { label: 'Home', page: 'home' as PageRoute },
                { label: 'Orders & Receipts' },
              ],
            };

  return (
    <div className="mx-auto max-w-6xl space-y-6 px-4 sm:px-6 py-8 sm:py-12">
      <PageHeader
        eyebrow={headerConfig.eyebrow}
        title={headerConfig.title}
        subtitle={headerConfig.subtitle}
        breadcrumbs={headerConfig.breadcrumbs}
        onNavigate={onNavigate}
        actions={
          <>
            <PrivacyModeToggle />
            <Button
              type="button"
              variant="secondary"
              size="sm"
              onClick={() => openExportModal('CSV')}
              disabled={filteredPayments.length === 0}
            >
              <Download className="h-3.5 w-3.5" />
              <span>Export CSV</span>
            </Button>
            <Button
              type="button"
              variant="secondary"
              size="sm"
              onClick={() => openExportModal('PDF')}
              disabled={filteredPayments.length === 0}
            >
              <Printer className="h-3.5 w-3.5" />
              <span>PDF Report</span>
            </Button>
          </>
        }
      />

      <nav
        aria-label="Order history sections"
        className="flex flex-wrap items-center gap-1.5 rounded-lg border border-subtle bg-surface p-1.5 shadow-xs"
      >
        {(
          [
            { id: 'all', label: 'All Orders', count: payments.length, subTab: undefined },
            { id: 'disputes', label: 'Disputes & Refunds', count: disputeStats.total, subTab: 'disputes' },
            { id: 'invoices', label: 'Open Invoices', count: openInvoices.length, subTab: 'invoices' },
            { id: 'favorites', label: 'Saved Sellers', count: favoriteWallets.length, subTab: 'favorites' },
          ] as const
        ).map((tab) => {
          const isCurrent = activeView === tab.id;
          return (
            <button
              key={tab.id}
              type="button"
              aria-current={isCurrent ? 'page' : undefined}
              onClick={() => onNavigate('transactions', tab.subTab)}
              className={`inline-flex min-h-[38px] items-center gap-2 rounded-md px-3.5 py-1.5 text-xs font-medium whitespace-nowrap cursor-pointer transition-colors ${
                isCurrent
                  ? 'bg-accent-fill text-[#0B0D12] font-semibold'
                  : 'text-ink-2 hover:bg-surface-hover hover:text-ink'
              }`}
            >
              <span>{tab.label}</span>
              <span
                className={`rounded px-1.5 py-0.5 font-mono text-[10px] tabular-nums ${
                  isCurrent ? 'bg-black/15 text-[#0B0D12]' : 'bg-surface-alt text-ink-muted'
                }`}
              >
                {tab.count}
              </span>
            </button>
          );
        })}
      </nav>

      {activeView === 'disputes' && (
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
          <div className="rounded-lg border border-subtle bg-surface p-4 shadow-xs">
            <div className="text-[11px] font-mono uppercase tracking-wider text-ink-muted">Active Disputes</div>
            <div className="mt-1 font-display text-2xl font-semibold text-bad tabular-nums">{disputeStats.disputed}</div>
            <div className="mt-1 text-[11px] text-ink-muted">Awaiting merchant response or review</div>
          </div>
          <div className="rounded-lg border border-subtle bg-surface p-4 shadow-xs">
            <div className="text-[11px] font-mono uppercase tracking-wider text-ink-muted">Pending Refunds</div>
            <div className="mt-1 font-display text-2xl font-semibold text-warn tabular-nums">{disputeStats.refundPending}</div>
            <div className="mt-1 text-[11px] text-ink-muted">Awaiting merchant Pi wallet refund TXID</div>
          </div>
          <div className="rounded-lg border border-subtle bg-surface p-4 shadow-xs">
            <div className="text-[11px] font-mono uppercase tracking-wider text-ink-muted">Settled Refunds</div>
            <div className="mt-1 font-display text-2xl font-semibold text-accent tabular-nums">{disputeStats.refunded}</div>
            <div className="mt-1 text-[11px] text-ink-muted">Verified on Pi blockchain ledger</div>
          </div>
        </div>
      )}

      {err && <AlertBanner variant="error" message={err} onRetry={loadHistory} onDismiss={() => setErr('')} />}
      {msg && <AlertBanner variant="success" message={msg} onDismiss={() => setMsg('')} />}

      <ErrorBoundary compact fallbackTitle="Transaction analytics charts unavailable">
        <TransactionSummaryDashboard
          payments={filteredPayments}
          timeRange={timeRange}
          onTimeRangeChange={setTimeRange}
          groupBy={groupBy}
          userEmail={user.email || (user.piUsername ? `@${user.piUsername}` : user.fullName)}
          activeFiltersSummary={activeFiltersSummary}
          onReportGenerated={(message) => {
            setErr('');
            setMsg(message);
          }}
        />
      </ErrorBoundary>

      <div className="flex flex-col gap-3 rounded-lg border border-subtle bg-surface p-4 shadow-xs">
        <div className="flex flex-col gap-3 sm:flex-row sm:items-center">
          <div className="flex flex-1 items-center gap-2">
            <div className="relative flex-1">
              <Search className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-ink-muted" />
              <input
                type="search"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="Search by seller, order reference, transaction ID, or note..."
                aria-label="Search by recipient address or transaction ID"
                className="w-full min-h-[42px] rounded-md border border-strong bg-surface-alt py-2 pl-9 pr-3 text-xs text-ink placeholder:text-ink-muted focus:border-accent focus:outline-none"
              />
            </div>
            <Button
              type="button"
              variant="secondary"
              size="sm"
              onClick={() => setIsQrScannerOpen(true)}
              aria-label="Scan QR code to search transactions"
            >
              <QrCode className="h-3.5 w-3.5" />
              <span>Scan QR</span>
            </Button>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <select
              value={statusFilter}
              onChange={(e) => setStatusFilter(e.target.value)}
              aria-label="Filter by payment status"
              className="min-h-[40px] rounded-md border border-strong bg-surface-alt px-3 py-2 text-xs text-ink focus:border-accent focus:outline-none"
            >
              <option value="ALL">All Statuses</option>
              <option value="DISPUTES_AND_REFUNDS">Disputes &amp; Refunds</option>
              {availableStatuses.map((status) => (
                <option key={status} value={status}>
                  {humanizeStatus(status)}
                </option>
              ))}
            </select>
            <select
              value={networkFilter}
              onChange={(e) => setNetworkFilter(e.target.value)}
              aria-label="Filter by network"
              className="min-h-[40px] rounded-md border border-strong bg-surface-alt px-3 py-2 text-xs text-ink focus:border-accent focus:outline-none"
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
              className={`inline-flex min-h-[40px] items-center gap-1.5 rounded-md border px-3 py-2 text-xs font-medium whitespace-nowrap shrink-0 cursor-pointer transition-colors ${
                favoritesOnly
                  ? 'border-accent bg-accent-soft text-accent font-semibold'
                  : 'border-strong bg-surface-alt text-ink-2 hover:border-accent hover:text-ink'
              }`}
            >
              <Star className={`h-3 w-3 shrink-0 ${favoritesOnly ? 'fill-current' : ''}`} />
              <span>Saved ({favoriteWallets.length})</span>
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
                className="min-h-[40px] rounded-md border border-strong px-3 py-2 text-xs text-ink-2 hover:border-accent hover:text-ink whitespace-nowrap shrink-0 cursor-pointer"
              >
                Clear
              </button>
            )}
            <span className="font-mono text-[11px] text-ink-muted tabular-nums whitespace-nowrap shrink-0 px-1">
              {filteredPayments.length} / {payments.length}
            </span>
          </div>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-3 border-t border-subtle pt-3">
          <div className="flex items-center gap-2 text-xs text-ink-muted">
            <Layers className="h-3.5 w-3.5 text-accent shrink-0" />
            <span>Date Grouping:</span>
          </div>
          <div
            role="group"
            aria-label="Group transactions by date"
            className="inline-flex flex-wrap items-center gap-1 rounded-md border border-subtle bg-surface-alt p-1"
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
                  className={`rounded px-3 py-1.5 text-xs font-medium whitespace-nowrap shrink-0 cursor-pointer transition-colors ${
                    active
                      ? 'bg-accent-fill text-[#0B0D12] font-semibold'
                      : 'text-ink-muted hover:text-ink'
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
        <div className="rounded-lg border border-accent bg-surface p-5 space-y-3 shadow-xs">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h2 className="font-display text-base font-semibold text-ink">
                Open Subscription Invoices &amp; Payment Requests
              </h2>
              <p className="text-xs text-ink-muted">
                Pending seller invoices ready for Pi Checkout.
              </p>
            </div>
            <span className="font-mono text-xs font-semibold text-accent tabular-nums">{openInvoices.length} awaiting payment</span>
          </div>
          <div className="divide-y divide-subtle">
            {openInvoices.map((inv) => (
              <div key={inv.id} className="flex flex-wrap items-center justify-between gap-3 py-2.5 text-xs">
                <div className="space-y-0.5">
                  <div className="font-medium text-ink">{inv.itemTitle}</div>
                  <div className="font-mono text-[11px] text-ink-muted">
                    <PrivacyMask>{inv.orderReference}</PrivacyMask> · {inv.merchant.business_name}
                  </div>
                </div>
                <div className="flex items-center gap-3">
                  <span className="font-mono font-semibold text-accent tabular-nums">
                    <PrivacyMask>{formatPi(inv.totalPi)}</PrivacyMask>
                  </span>
                  {onStartCheckout && (
                    <Button
                      type="button"
                      size="sm"
                      onClick={() => {
                        onStartCheckout(inv);
                        onNavigate('checkout');
                      }}
                    >
                      Pay with Pi
                    </Button>
                  )}
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {initialSubTab === 'invoices' && openInvoices.length === 0 && (
        <AlertBanner
          variant="info"
          title="No open seller invoices awaiting payment"
          message="You have no unpaid invoices right now. When a merchant sends you a Quick Send or recurring Pi invoice, it will appear here with a Pay with Pi button."
        />
      )}

      {payments.length === 0 ? (
        <EmptyState
          icon={<FileText className="h-8 w-8" />}
          title={
            activeView === 'disputes'
              ? 'No disputes or refunds recorded'
              : activeView === 'invoices'
                ? 'No invoice payments recorded yet'
                : 'No orders recorded yet'
          }
          description={
            activeView === 'disputes'
              ? 'You have no open disputes, pending refunds, or settled refunds. Completed orders can be disputed or refunded directly from your All Orders history.'
              : 'Once you complete a purchase or pay a seller invoice using Pi, your verified receipts will appear here.'
          }
          actionLabel={activeView === 'disputes' ? 'Explore Marketplace' : 'Explore Marketplace'}
          onAction={() => onNavigate('listings')}
        />
      ) : filteredPayments.length === 0 ? (
        activeView === 'disputes' && statusFilter === 'DISPUTES_AND_REFUNDS' && !searchQuery.trim() && networkFilter === 'ALL' && timeRange === 'ALL' ? (
          <EmptyState
            icon={<FileText className="h-8 w-8" />}
            title="No active disputes or refunds"
            description="All of your recorded orders are currently in good standing. To request a refund or file a dispute with evidence, open All Orders and select a completed payment."
            actionLabel="View All Orders"
            onAction={() => onNavigate('transactions')}
          />
        ) : (
          <EmptyState
            title="No transactions match these filters"
            description="Try resetting your active search, status, network, or saved seller filters."
            actionLabel="Reset Filters"
            onAction={() => {
              setSearchQuery('');
              setStatusFilter(activeView === 'disputes' ? 'DISPUTES_AND_REFUNDS' : 'ALL');
              setNetworkFilter('ALL');
              setTimeRange('ALL');
              setFavoritesOnly(activeView === 'favorites');
            }}
          />
        )
      ) : groupBy === 'NONE' ? (
        <>
          <div className="md:hidden space-y-3">
            {sortedPayments.map(renderMobileCard)}
          </div>
          <div className="hidden md:block overflow-x-auto rounded-lg border border-subtle bg-surface shadow-xs">
            <table className="w-full text-left text-xs">
              {renderTableHead()}
              <tbody className="divide-y divide-subtle">
                {sortedPayments.map(renderTransactionRow)}
              </tbody>
            </table>
          </div>
        </>
      ) : (
        <div className="space-y-4">
          {groupedPayments.map((group) => (
            <div key={group.key} className="overflow-hidden rounded-lg border border-subtle bg-surface shadow-xs">
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-subtle bg-surface-alt px-4 py-3">
                <div className="flex items-center gap-2">
                  <Calendar className="h-3.5 w-3.5 text-accent shrink-0" />
                  <span className="font-display text-sm font-semibold text-ink">{group.label}</span>
                </div>
                <div className="flex items-center gap-4 font-mono text-xs tabular-nums">
                  <span className="text-ink-muted">
                    {group.items.length} transaction{group.items.length === 1 ? '' : 's'}
                  </span>
                  <span className="font-semibold text-accent">
                    Subtotal: <PrivacyMask>{formatPi(group.totalPi.toFixed(2))}</PrivacyMask>
                  </span>
                </div>
              </div>
              <div className="md:hidden space-y-3 p-3">
                {group.items.map(renderMobileCard)}
              </div>
              <div className="hidden md:block overflow-x-auto">
                <table className="w-full text-left text-xs">
                  {renderTableHead()}
                  <tbody className="divide-y divide-subtle">
                    {group.items.map(renderTransactionRow)}
                  </tbody>
                </table>
              </div>
            </div>
          ))}
        </div>
      )}

      {/* CSV / PDF Export Modal */}
      {isExportModalOpen && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4 backdrop-blur-sm"
          onClick={() => setIsExportModalOpen(false)}
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-labelledby="export-csv-modal-title"
            className="w-full max-w-lg max-h-[90vh] overflow-y-auto rounded-lg border border-strong bg-surface p-6 shadow-2xl space-y-5"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-start justify-between gap-4 border-b border-subtle pb-4">
              <div className="space-y-1">
                <div className="flex items-center gap-2 text-accent">
                  <Calendar className="h-4 w-4 shrink-0" />
                  <span className="text-[11px] font-mono font-semibold uppercase tracking-wider">
                    {exportFormat === 'PDF' ? 'PDF Statement' : 'CSV Spreadsheet Export'}
                  </span>
                </div>
                <h2 id="export-csv-modal-title" className="font-display text-lg font-semibold text-ink">
                  {exportFormat === 'PDF' ? 'Download Printable PDF Statement' : 'Select Export Date Range'}
                </h2>
                <p className="text-xs text-ink-muted">
                  Export uses your active search, status, network, and time-range filters. Leave dates blank to include all filtered records.
                </p>
              </div>
              <button
                type="button"
                aria-label="Close export modal"
                onClick={() => setIsExportModalOpen(false)}
                className="rounded-md p-1.5 text-ink-muted hover:bg-surface-hover hover:text-ink cursor-pointer"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="flex items-center justify-between rounded-md border border-subtle bg-surface-alt px-3 py-2">
              <span className="text-xs text-ink-muted">Export format</span>
              <div role="group" aria-label="Export format" className="inline-flex gap-1">
                <button
                  type="button"
                  onClick={() => setExportFormat('CSV')}
                  className={`rounded px-2.5 py-1 text-[11px] font-semibold cursor-pointer ${
                    exportFormat === 'CSV' ? 'bg-accent-fill text-[#0B0D12]' : 'text-ink-muted hover:text-ink'
                  }`}
                >
                  CSV
                </button>
                <button
                  type="button"
                  onClick={() => setExportFormat('PDF')}
                  className={`rounded px-2.5 py-1 text-[11px] font-semibold cursor-pointer ${
                    exportFormat === 'PDF' ? 'bg-accent-fill text-[#0B0D12]' : 'text-ink-muted hover:text-ink'
                  }`}
                >
                  PDF Report
                </button>
              </div>
            </div>

            <div className="space-y-3">
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-[11px] text-ink-muted mr-1">Quick range:</span>
                <button
                  type="button"
                  onClick={() => applyDatePreset('ALL')}
                  className={`rounded border px-2.5 py-1 text-[11px] whitespace-nowrap cursor-pointer ${
                    !exportStartDate && !exportEndDate
                      ? 'border-accent bg-accent-soft text-accent font-semibold'
                      : 'border-strong bg-surface-alt text-ink-2 hover:border-accent'
                  }`}
                >
                  All Dates
                </button>
                <button
                  type="button"
                  onClick={() => applyDatePreset('7D')}
                  className="rounded border border-strong bg-surface-alt px-2.5 py-1 text-[11px] text-ink-2 hover:border-accent hover:text-ink whitespace-nowrap cursor-pointer"
                >
                  Last 7 Days
                </button>
                <button
                  type="button"
                  onClick={() => applyDatePreset('30D')}
                  className="rounded border border-strong bg-surface-alt px-2.5 py-1 text-[11px] text-ink-2 hover:border-accent hover:text-ink whitespace-nowrap cursor-pointer"
                >
                  Last 30 Days
                </button>
                <button
                  type="button"
                  onClick={() => applyDatePreset('MONTH')}
                  className="rounded border border-strong bg-surface-alt px-2.5 py-1 text-[11px] text-ink-2 hover:border-accent hover:text-ink whitespace-nowrap cursor-pointer"
                >
                  This Month
                </button>
              </div>

              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <label className="block space-y-1.5">
                  <span className="block text-[11px] font-medium text-ink-2">Start Date</span>
                  <input
                    type="date"
                    value={exportStartDate}
                    max={exportEndDate || undefined}
                    onChange={(e) => setExportStartDate(e.target.value)}
                    aria-label="Export start date"
                    className="w-full rounded-md border border-strong bg-surface-alt px-3 py-2 font-mono text-xs text-ink focus:border-accent focus:outline-none"
                  />
                </label>
                <label className="block space-y-1.5">
                  <span className="block text-[11px] font-medium text-ink-2">End Date</span>
                  <input
                    type="date"
                    value={exportEndDate}
                    min={exportStartDate || undefined}
                    onChange={(e) => setExportEndDate(e.target.value)}
                    aria-label="Export end date"
                    className="w-full rounded-md border border-strong bg-surface-alt px-3 py-2 font-mono text-xs text-ink focus:border-accent focus:outline-none"
                  />
                </label>
              </div>
            </div>

            {isInvalidDateRange ? (
              <AlertBanner variant="error" message="Start date must be on or before end date." />
            ) : (
              <div className="rounded-md border border-subtle bg-surface-alt p-3.5 text-xs space-y-1.5">
                <div className="flex items-center justify-between">
                  <span className="text-ink-muted">Transactions to export</span>
                  <span className="font-mono font-semibold text-ink tabular-nums">
                    {exportCandidatePayments.length} of {filteredPayments.length} filtered
                  </span>
                </div>
                <div className="flex items-center justify-between">
                  <span className="text-ink-muted">Total export volume</span>
                  <span className="font-mono font-semibold text-accent tabular-nums">
                    {formatPi(exportTotalPi)}
                  </span>
                </div>
                {exportCandidatePayments.length === 0 && (
                  <p className="pt-1 text-[11px] text-warn">
                    No filtered transactions fall within this date range.
                  </p>
                )}
              </div>
            )}

            <div className="flex items-center justify-end gap-3 border-t border-subtle pt-4">
              <Button type="button" variant="secondary" onClick={() => setIsExportModalOpen(false)}>
                Cancel
              </Button>
              <Button
                type="button"
                onClick={handleConfirmExport}
                disabled={isInvalidDateRange || exportCandidatePayments.length === 0}
              >
                {exportFormat === 'PDF' ? <Printer className="h-3.5 w-3.5" /> : <Download className="h-3.5 w-3.5" />}
                <span>{exportFormat === 'PDF' ? 'Confirm & Download PDF' : 'Confirm & Download CSV'}</span>
              </Button>
            </div>
          </div>
        </div>
      )}

      {/* Private Note Editor Modal */}
      {editingNotePayment && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4 backdrop-blur-sm"
          onClick={() => setEditingNotePayment(null)}
        >
          <form
            role="dialog"
            aria-modal="true"
            aria-labelledby="private-note-modal-title"
            onSubmit={(e) => handleSavePrivateNote(e, false)}
            onClick={(e) => e.stopPropagation()}
            className="w-full max-w-md max-h-[90vh] overflow-y-auto rounded-lg border border-strong bg-surface p-6 shadow-2xl space-y-4"
          >
            <div className="flex items-start justify-between gap-4 border-b border-subtle pb-3">
              <div className="space-y-1">
                <div className="flex items-center gap-2 text-accent">
                  <StickyNote className="h-4 w-4 shrink-0" />
                  <span className="font-mono text-[11px] font-semibold uppercase tracking-wider">Private Bookkeeping</span>
                </div>
                <h2 id="private-note-modal-title" className="font-display text-lg font-semibold text-ink">
                  Transaction Label &amp; Note
                </h2>
                <p className="font-mono text-[11px] text-ink-muted">
                  {String(editingNotePayment.order_reference)} · {formatPi(String(editingNotePayment.amountPi))}
                </p>
              </div>
              <button
                type="button"
                aria-label="Close note editor"
                onClick={() => setEditingNotePayment(null)}
                className="rounded-md p-1.5 text-ink-muted hover:bg-surface-hover hover:text-ink cursor-pointer"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="space-y-2">
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="text-[11px] text-ink-muted mr-1">Quick labels:</span>
                {['Business Expense', 'Inventory', 'Client Billing', 'Reimbursable', 'Personal'].map((preset) => (
                  <button
                    key={preset}
                    type="button"
                    onClick={() => setNoteLabelInput(preset)}
                    className={`rounded border px-2 py-0.5 text-[11px] cursor-pointer ${
                      noteLabelInput === preset
                        ? 'border-accent bg-accent-soft text-accent font-semibold'
                        : 'border-strong bg-surface-alt text-ink-2 hover:text-ink'
                    }`}
                  >
                    {preset}
                  </button>
                ))}
              </div>
              <label className="block space-y-1.5">
                <span className="block text-[11px] font-medium text-ink-2">Private Label (max 60 chars)</span>
                <input
                  type="text"
                  maxLength={60}
                  value={noteLabelInput}
                  onChange={(e) => setNoteLabelInput(e.target.value)}
                  placeholder="e.g., Q4 Hardware Purchase"
                  className="w-full rounded-md border border-strong bg-surface-alt px-3 py-2 text-xs text-ink placeholder:text-ink-muted focus:border-accent focus:outline-none"
                />
              </label>
              <label className="block space-y-1.5">
                <span className="block text-[11px] font-medium text-ink-2">Private Note (visible only to you)</span>
                <textarea
                  rows={3}
                  maxLength={500}
                  value={noteTextInput}
                  onChange={(e) => setNoteTextInput(e.target.value)}
                  placeholder="Invoice reference, project code, or reconciliation memo..."
                  className="w-full rounded-md border border-strong bg-surface-alt px-3 py-2 text-xs text-ink placeholder:text-ink-muted focus:border-accent focus:outline-none"
                />
              </label>
            </div>

            <div className="flex items-center justify-between gap-2 border-t border-subtle pt-4">
              <Button
                type="button"
                variant="ghost"
                size="sm"
                disabled={savingNote}
                onClick={(e) => handleSavePrivateNote(e, true)}
              >
                Clear Note
              </Button>
              <div className="flex items-center gap-2">
                <Button type="button" variant="secondary" size="sm" onClick={() => setEditingNotePayment(null)}>
                  Cancel
                </Button>
                <Button type="submit" size="sm" disabled={savingNote}>
                  {savingNote ? 'Saving...' : 'Save Note'}
                </Button>
              </div>
            </div>
          </form>
        </div>
      )}

      {/* Open Dispute Modal */}
      {disputeModalPayment && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4 backdrop-blur-sm"
          onClick={() => setDisputeModalPayment(null)}
        >
          <form
            role="dialog"
            aria-modal="true"
            aria-labelledby="dispute-modal-title"
            onSubmit={handleSubmitDispute}
            onClick={(e) => e.stopPropagation()}
            className="w-full max-w-lg max-h-[90vh] overflow-y-auto rounded-lg border border-strong bg-surface p-6 shadow-2xl space-y-4"
          >
            <div className="flex items-start justify-between gap-4 border-b border-subtle pb-3">
              <div className="space-y-1">
                <div className="flex items-center gap-2 text-bad">
                  <AlertTriangle className="h-4 w-4 shrink-0" />
                  <span className="font-mono text-[11px] font-semibold tracking-wider">Buyer Dispute Resolution</span>
                </div>
                <h2 id="dispute-modal-title" className="font-display text-lg font-semibold text-ink">
                  Open Order Dispute
                </h2>
                <p className="font-mono text-[11px] text-ink-muted">
                  {String(disputeModalPayment.order_reference)} · {String(disputeModalPayment.business_name)} ·{' '}
                  {formatPi(String(disputeModalPayment.amountPi))}
                </p>
              </div>
              <button
                type="button"
                aria-label="Close dispute dialog"
                onClick={() => setDisputeModalPayment(null)}
                className="rounded-md p-1.5 text-ink-muted hover:bg-surface-hover hover:text-ink cursor-pointer"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="space-y-3">
              <label className="block space-y-1.5">
                <span className="block text-[11px] font-medium text-ink-2">Reason</span>
                <select
                  value={disputeReason}
                  onChange={(e) => setDisputeReason(e.target.value)}
                  className="w-full rounded-md border border-strong bg-surface-alt px-3 py-2 text-xs text-ink focus:border-accent focus:outline-none"
                >
                  <option value="NON_DELIVERY">Item or Service Not Received</option>
                  <option value="SIGNIFICANTLY_NOT_AS_DESCRIBED">Not As Described</option>
                  <option value="SERVICE_INCOMPLETE">Service Incomplete</option>
                  <option value="UNAUTHORIZED_CHARGE">Unauthorized Charge</option>
                </select>
              </label>

              <label className="block space-y-1.5">
                <span className="block text-[11px] font-medium text-ink-2">Issue Summary (min 10 chars)</span>
                <textarea
                  required
                  minLength={10}
                  rows={2}
                  value={disputeDesc}
                  onChange={(e) => setDisputeDesc(e.target.value)}
                  placeholder="Summarize what went wrong with this order..."
                  className="w-full rounded-md border border-strong bg-surface-alt px-3 py-2 text-xs text-ink placeholder:text-ink-muted focus:border-accent focus:outline-none"
                />
              </label>

              <label className="block space-y-1.5">
                <span className="block text-[11px] font-medium text-ink-2">
                  Supporting Evidence (communication logs, tracking numbers, discrepancy details)
                </span>
                <textarea
                  required
                  minLength={5}
                  rows={4}
                  value={disputeEvidence}
                  onChange={(e) => setDisputeEvidence(e.target.value)}
                  placeholder="Share factual evidence with the seller and dispute review team..."
                  className="w-full rounded-md border border-strong bg-surface-alt px-3 py-2 text-xs text-ink placeholder:text-ink-muted focus:border-accent focus:outline-none"
                />
              </label>

              <label className="block space-y-1.5">
                <span className="block text-[11px] font-medium text-ink-2">Reference / Tracking Link (Optional)</span>
                <input
                  type="text"
                  maxLength={500}
                  value={disputeEvidenceRef}
                  onChange={(e) => setDisputeEvidenceRef(e.target.value)}
                  placeholder="Invoice # / tracking ID / receipt link"
                  className="w-full rounded-md border border-strong bg-surface-alt px-3 py-2 font-mono text-xs text-ink placeholder:text-ink-muted focus:border-accent focus:outline-none"
                />
              </label>
            </div>

            <div className="rounded-md border border-warn-border bg-warn-soft p-3 text-[11px] text-warn">
              Submitting places the order under dispute, attaches your evidence, and notifies {String(disputeModalPayment.business_name)} right away.
            </div>

            <div className="flex items-center justify-end gap-2 border-t border-subtle pt-3">
              <Button type="button" variant="secondary" size="sm" onClick={() => setDisputeModalPayment(null)}>
                Cancel
              </Button>
              <Button type="submit" variant="danger" size="sm" disabled={submittingDispute}>
                {submittingDispute ? 'Submitting...' : 'Submit Dispute & Notify Seller'}
              </Button>
            </div>
          </form>
        </div>
      )}

      {/* View Dispute Modal */}
      <Modal
        open={Boolean(viewingDisputePayment)}
        title={
          viewingDisputePayment
            ? `${String(viewingDisputePayment.order_reference)} · ${humanizeStatus(viewingDisputePayment.dispute_status || 'OPEN')}`
            : 'Dispute Details'
        }
        eyebrow="Dispute Record"
        onClose={() => setViewingDisputePayment(null)}
      >
        {viewingDisputePayment && (
          <div className="space-y-3 text-xs">
            <div>
              <div className="text-ink-muted">Reason Category</div>
              <div className="font-mono text-ink mt-0.5">
                {String(viewingDisputePayment.dispute_reason_category || '-')}
              </div>
            </div>
            <div>
              <div className="text-ink-muted">Issue Summary</div>
              <div className="mt-1 rounded-md border border-subtle bg-surface-alt p-3 text-ink-2">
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
                  <div className="text-ink-muted">Submitted Evidence</div>
                  <div className="mt-1 space-y-2">
                    {items.map((ev, idx) => (
                      <div key={idx} className="rounded-md border border-subtle bg-surface-alt p-3 text-ink-2">
                        <div className="font-mono text-[10px] font-semibold text-accent mb-1">{ev.type || 'EVIDENCE'}</div>
                        <div>{ev.content}</div>
                      </div>
                    ))}
                  </div>
                </div>
              );
            })()}
            {Boolean(viewingDisputePayment.dispute_merchant_response) && (
              <div>
                <div className="text-ink-muted">Seller Response</div>
                <div className="mt-1 rounded-md border border-good-border bg-good-soft p-3 text-good">
                  {String(viewingDisputePayment.dispute_merchant_response)}
                </div>
              </div>
            )}
            <div className="flex justify-end border-t border-subtle pt-3">
              <Button type="button" variant="secondary" size="sm" onClick={() => setViewingDisputePayment(null)}>
                Close
              </Button>
            </div>
          </div>
        )}
      </Modal>

      {/* Verified Purchase Review Modal */}
      <Modal
        open={Boolean(reviewModalPayment)}
        title={reviewModalPayment ? `Review ${String(reviewModalPayment.business_name)}` : 'Leave Verified Review'}
        eyebrow={reviewModalPayment ? `Order ${String(reviewModalPayment.order_reference)}` : undefined}
        onClose={() => setReviewModalPayment(null)}
      >
        {reviewModalPayment && (
          <form onSubmit={handleSubmitReview} className="space-y-4">
            <div className="space-y-2">
              <div className="text-xs font-medium text-ink-2">Rating (1–5 Stars)</div>
              <div className="flex items-center gap-2">
                {[1, 2, 3, 4, 5].map((star) => (
                  <button
                    key={star}
                    type="button"
                    onClick={() => setReviewRating(star)}
                    aria-label={`${star} star${star === 1 ? '' : 's'}`}
                    className={`min-h-[40px] min-w-[40px] flex items-center justify-center rounded-md border cursor-pointer transition-colors ${
                      reviewRating >= star
                        ? 'border-accent bg-accent-soft text-accent'
                        : 'border-strong bg-surface-alt text-ink-muted'
                    }`}
                  >
                    <Star className={`h-4 w-4 ${reviewRating >= star ? 'fill-current' : ''}`} />
                  </button>
                ))}
              </div>
            </div>

            <label className="block space-y-1.5">
              <span className="block text-xs font-medium text-ink-2">Your Verified Review (min 5 chars)</span>
              <textarea
                required
                minLength={5}
                maxLength={1000}
                rows={4}
                value={reviewComment}
                onChange={(e) => setReviewComment(e.target.value)}
                placeholder="Share how fast delivery was, item quality, and communication..."
                className="w-full rounded-md border border-strong bg-surface-alt px-3 py-2 text-xs text-ink placeholder:text-ink-muted focus:border-accent focus:outline-none"
              />
            </label>

            <div className="flex justify-end gap-2 border-t border-subtle pt-3">
              <Button type="button" variant="secondary" size="sm" onClick={() => setReviewModalPayment(null)}>
                Cancel
              </Button>
              <Button type="submit" size="sm" disabled={submittingReview}>
                {submittingReview ? 'Submitting...' : 'Publish Verified Review'}
              </Button>
            </div>
          </form>
        )}
      </Modal>

      {/* Blockchain Receipt & Verification Modal */}
      <Modal
        open={Boolean(detailsModalPayment)}
        title={
          detailsModalPayment
            ? `Receipt · ${String(detailsModalPayment.order_reference || detailsModalPayment.id)}`
            : 'Transaction Details'
        }
        eyebrow="Blockchain & Payment Verification"
        onClose={() => setDetailsModalPayment(null)}
      >
        {detailsModalPayment && (() => {
          const p = detailsModalPayment;
          const buyerTxid = p.pi_txid ? String(p.pi_txid) : '';
          const networkEnv = String(p.network_environment || networkCopy.storeEnvironment);
          const buyerExplorerUrl = buildPiBlockExplorerTxUrl(buyerTxid || null, networkEnv);
          const sellerPayoutTxid = p.seller_payout_txid ? String(p.seller_payout_txid) : '';
          const sellerPayoutExplorerUrl = buildPiBlockExplorerTxUrl(sellerPayoutTxid || null, networkEnv);
          const verifiedByPi = Boolean(Number(p.verified_by_pi_api || 0));
          const confirmationTs = p.pi_completed_at || p.completed_at;
          return (
            <div className="space-y-4 text-xs">
              <div className="divide-y divide-subtle rounded-md border border-subtle bg-surface-alt px-3.5">
                <div className="flex justify-between gap-4 py-2.5">
                  <span className="text-ink-muted">Seller</span>
                  <span className="font-medium text-ink text-right">{String(p.business_name || 'Merchant')}</span>
                </div>
                <div className="flex justify-between gap-4 py-2.5">
                  <span className="text-ink-muted">Amount Paid</span>
                  <span className="font-mono font-semibold text-accent tabular-nums">
                    <PrivacyMask>{formatPi(String(p.amountPi || '0'))}</PrivacyMask>
                  </span>
                </div>
                <div className="flex justify-between gap-4 py-2.5">
                  <span className="text-ink-muted">Verified Network</span>
                  <span className="font-mono font-semibold text-ink">{getPiNetworkDisplayLabel(networkEnv)}</span>
                </div>
                <div className="flex justify-between gap-4 py-2.5">
                  <span className="text-ink-muted">Verification Status</span>
                  <StatusText tone={verifiedByPi ? 'good' : 'warn'}>
                    {verifiedByPi ? 'Verified by Pi Platform API' : 'Pending / Local Record'}
                  </StatusText>
                </div>
                <div className="flex justify-between gap-4 py-2.5">
                  <span className="text-ink-muted">Pi Payment ID</span>
                  <span className="font-mono text-ink break-all text-right max-w-[260px]">
                    <PrivacyMask>{String(p.pi_payment_id || p.id)}</PrivacyMask>
                  </span>
                </div>
                <div className="flex flex-col gap-1.5 py-2.5">
                  <span className="text-ink-muted">Buyer Payment TXID (User-to-App)</span>
                  <span className="font-mono text-ink break-all">
                    {buyerTxid ? <PrivacyMask>{buyerTxid}</PrivacyMask> : 'Not yet confirmed on-chain'}
                  </span>
                  {buyerExplorerUrl ? (
                    <a
                      href={buyerExplorerUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="inline-flex w-fit items-center gap-1.5 rounded border border-accent bg-accent-soft px-2.5 py-1 text-[11px] font-semibold text-accent hover:underline"
                    >
                      <ExternalLink className="h-3 w-3" />
                      <span>Verify Buyer TX on Pi Block Explorer</span>
                    </a>
                  ) : (
                    <a
                      href={PI_BLOCK_EXPLORER_HOME}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="inline-flex w-fit items-center gap-1 text-[11px] text-ink-muted hover:text-accent hover:underline"
                    >
                      <ExternalLink className="h-3 w-3" />
                      <span>Open Official Pi Block Explorer</span>
                    </a>
                  )}
                </div>
                <div className="flex justify-between gap-4 py-2.5">
                  <span className="text-ink-muted">Sender Public Address</span>
                  <span className="font-mono text-ink break-all text-right max-w-[260px]">
                    {p.sender_address ? <PrivacyMask>{String(p.sender_address)}</PrivacyMask> : 'Visible on Pi Block Explorer'}
                  </span>
                </div>
                <div className="flex justify-between gap-4 py-2.5">
                  <span className="text-ink-muted">Receiver Public Address</span>
                  <span className="font-mono text-ink break-all text-right max-w-[260px]">
                    {p.receiver_address
                      ? <PrivacyMask>{String(p.receiver_address)}</PrivacyMask>
                      : p.recipient_address
                        ? <PrivacyMask>{String(p.recipient_address)}</PrivacyMask>
                        : 'TRADE CONNECT PI App Wallet'}
                  </span>
                </div>
                <div className="flex justify-between gap-4 py-2.5">
                  <span className="text-ink-muted">Confirmation Timestamp</span>
                  <span className="font-mono text-ink tabular-nums">
                    {confirmationTs ? formatDateTime(confirmationTs) : 'Pending'}
                  </span>
                </div>
                <div className="flex flex-col gap-1 py-2.5">
                  <div className="flex justify-between gap-4">
                    <span className="text-ink-muted">Seller Payout Settlement (Separate)</span>
                    <span className="font-mono text-ink">
                      {p.seller_payout_status ? humanizeStatus(p.seller_payout_status) : 'Accrued in Seller Ledger'}
                    </span>
                  </div>
                  {sellerPayoutTxid && (
                    <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                      <span className="font-mono text-[11px] text-good break-all">
                        Payout TXID: <PrivacyMask>{sellerPayoutTxid}</PrivacyMask>
                      </span>
                      {sellerPayoutExplorerUrl && (
                        <a
                          href={sellerPayoutExplorerUrl}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="inline-flex items-center gap-1 text-[11px] font-medium text-accent hover:underline"
                        >
                          <span>Verify Payout TX</span>
                          <ExternalLink className="h-3 w-3" />
                        </a>
                      )}
                    </div>
                  )}
                </div>
              </div>
              <div className="flex justify-end">
                <Button type="button" variant="secondary" size="sm" onClick={() => setDetailsModalPayment(null)}>
                  Close
                </Button>
              </div>
            </div>
          );
        })()}
      </Modal>

      {/* Order Lifecycle Tracking & Fulfillment Modal */}
      <Modal
        open={Boolean(trackingOrder)}
        title={
          trackingOrder
            ? `Order ${String((trackingOrder.order as Record<string, unknown>)?.order_reference || '')}`
            : 'Order Tracking'
        }
        eyebrow={
          trackingOrder
            ? String(
                (trackingOrder.order as Record<string, unknown>)?.lifecycleLabel ||
                  humanizeStatus((trackingOrder.order as Record<string, unknown>)?.lifecycleStage || 'PAID')
              )
            : undefined
        }
        onClose={() => setTrackingOrder(null)}
        maxWidth="max-w-2xl"
      >
        {trackingOrder && (() => {
          const ord = (trackingOrder.order || {}) as Record<string, unknown>;
          const items = asArray<Record<string, unknown>>(trackingOrder.items);
          const shipment = (trackingOrder.shipment || null) as Record<string, unknown> | null;
          const timeline = asArray<Record<string, unknown>>(trackingOrder.timeline);
          const returns = asArray<Record<string, unknown>>(trackingOrder.returns);
          const fulfillmentEvidence = asArray<Record<string, unknown>>(trackingOrder.fulfillmentEvidence);
          const orderDisputes = asArray<Record<string, unknown>>(trackingOrder.orderDisputes);
          const hasActiveOrderDispute = orderDisputes.some((d) => ['OPEN', 'UNDER_REVIEW'].includes(String(d.status)));
          const safeTrackingUrl = shipment?.tracking_url
            ? sanitizeHttpsImageUrl(String(shipment.tracking_url))
            : null;
          return (
            <div className="space-y-4 text-xs">
              <div className="grid grid-cols-2 gap-3 rounded-md border border-subtle bg-surface-alt p-3.5 sm:grid-cols-3">
                <div>
                  <div className="text-ink-muted">Lifecycle Stage</div>
                  <div className="mt-0.5 font-semibold text-accent">
                    {String(ord.lifecycleLabel || humanizeStatus(ord.lifecycleStage || ord.status))}
                  </div>
                </div>
                <div>
                  <div className="text-ink-muted">Order Total</div>
                  <div className="mt-0.5 font-mono font-semibold text-ink">
                    {formatPi(String(ord.totalPi || '0'))}
                  </div>
                </div>
                <div>
                  <div className="text-ink-muted">Created</div>
                  <div className="mt-0.5 font-mono text-ink-2">{formatDateTime(ord.created_at)}</div>
                </div>
              </div>

              {items.length > 0 && (
                <div className="space-y-2">
                  <div className="font-semibold text-ink">Line Items ({items.length})</div>
                  <div className="divide-y divide-subtle rounded-md border border-subtle bg-surface-alt px-3.5">
                    {items.map((item, idx) => (
                      <div key={String(item.id || idx)} className="flex items-center justify-between gap-3 py-2">
                        <div className="min-w-0">
                          <div className="font-medium text-ink truncate">{String(item.title)}</div>
                          <div className="text-[11px] text-ink-muted">
                            {String(item.item_type)} × {String(item.quantity)}
                          </div>
                        </div>
                        <span className="font-mono font-semibold text-ink shrink-0">
                          {formatPi(String(item.lineTotalPi || '0'))}
                        </span>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {shipment && (
                <div className="rounded-md border border-accent/40 bg-accent-soft p-3.5 space-y-1.5">
                  <div className="flex items-center gap-2 font-semibold text-ink">
                    <Truck className="h-4 w-4 text-accent" />
                    <span>Carrier &amp; Shipment Tracking</span>
                  </div>
                  <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 text-ink-2">
                    <div>
                      Carrier: <span className="font-medium text-ink">{String(shipment.carrier || 'Pending')}</span>
                    </div>
                    <div>
                      Tracking #: <span className="font-mono text-ink">{String(shipment.tracking_number || 'Not assigned')}</span>
                    </div>
                    {Boolean(shipment.estimated_delivery_at) && (
                      <div>
                        Est. Delivery:{' '}
                        <span className="font-mono text-ink">{formatDateTime(shipment.estimated_delivery_at)}</span>
                      </div>
                    )}
                    {safeTrackingUrl && (
                      <div>
                        <a
                          href={safeTrackingUrl}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="inline-flex items-center gap-1 font-semibold text-accent hover:underline"
                        >
                          <span>Track Package on Carrier Site</span>
                          <ExternalLink className="h-3 w-3" />
                        </a>
                      </div>
                    )}
                  </div>
                  {Boolean(shipment.notes) && (
                    <div className="text-[11px] text-ink-2 pt-1">Notes: {String(shipment.notes)}</div>
                  )}
                </div>
              )}

              {fulfillmentEvidence.length > 0 && (
                <div className="space-y-2">
                  <div className="font-semibold text-ink">Seller Fulfillment Evidence</div>
                  {fulfillmentEvidence.map((ev) => (
                    <div key={String(ev.id)} className="rounded-md border border-subtle bg-surface-alt p-3 space-y-1">
                      <div className="font-semibold text-ink">{humanizeStatus(ev.evidence_type)}</div>
                      <p className="text-ink-2">{String(ev.description || 'Seller submitted evidence')}</p>
                      <a href={String(ev.evidence_ref)} target="_blank" rel="noopener noreferrer" className="text-accent hover:underline break-all">Open evidence reference</a>
                      <div className="text-[10px] text-ink-muted">Seller-submitted · {formatDateTime(ev.created_at)}</div>
                    </div>
                  ))}
                </div>
              )}

              {orderDisputes.length > 0 && (
                <div className="space-y-2">
                  <div className="font-semibold text-ink">Buyer Protection Cases</div>
                  {orderDisputes.map((d) => (
                    <div key={String(d.id)} className="rounded-md border border-subtle bg-surface-alt p-3 space-y-1">
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-medium text-ink">{humanizeStatus(d.reason_category)}</span>
                        <StatusText tone={['RESOLVED_BUYER', 'RESOLVED_SELLER', 'CLOSED'].includes(String(d.status)) ? 'good' : 'gold'}>
                          {humanizeStatus(d.status)}
                        </StatusText>
                      </div>
                      <p className="text-ink-2">{String(d.description)}</p>
                      {asArray<Record<string, unknown>>(d.events).map((event) => (
                        <div key={String(event.id)} className="rounded border border-subtle bg-surface p-2 text-[11px]">
                          <div className="font-semibold text-ink">{humanizeStatus(event.event_type)}</div>
                          <p className="text-ink-2">{String(event.notes || '')}</p>
                          <div className="text-[10px] text-ink-muted">{formatDateTime(event.created_at)} · {humanizeStatus(event.actor_type)}</div>
                        </div>
                      ))}
                      {Boolean(d.resolution_notes) && <p className="text-[11px] text-ink-muted">Resolution: {String(d.resolution_notes)}</p>}
                    </div>
                  ))}
                </div>
              )}

              {returns.length > 0 && (
                <div className="space-y-2">
                  <div className="font-semibold text-ink">Return Requests ({returns.length})</div>
                  {returns.map((ret) => (
                    <div key={String(ret.id)} className="rounded-md border border-subtle bg-surface-alt p-3 space-y-1">
                      <div className="flex items-center justify-between">
                        <span className="font-medium text-ink">{humanizeStatus(ret.reason_category)}</span>
                        <StatusText tone={ret.status === 'REJECTED' ? 'bad' : 'gold'}>
                          {humanizeStatus(ret.status)}
                        </StatusText>
                      </div>
                      <p className="text-ink-2">{String(ret.description)}</p>
                      {Boolean(ret.merchant_notes) && (
                        <p className="text-[11px] text-ink-muted">Merchant note: {String(ret.merchant_notes)}</p>
                      )}
                    </div>
                  ))}
                </div>
              )}

              <div className="space-y-2">
                <div className="font-semibold text-ink">Order Timeline</div>
                {timeline.length === 0 ? (
                  <p className="text-ink-muted">No timeline events recorded yet.</p>
                ) : (
                  <ol className="space-y-2 border-l-2 border-accent/40 pl-3.5">
                    {timeline.map((ev) => (
                      <li key={String(ev.id)} className="space-y-0.5">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <span className="font-semibold text-ink">{String(ev.title)}</span>
                          <span className="font-mono text-[10px] text-ink-muted">
                            {formatDateTime(ev.created_at)}
                          </span>
                        </div>
                        {Boolean(ev.description) && (
                          <p className="text-ink-2">{String(ev.description)}</p>
                        )}
                      </li>
                    ))}
                  </ol>
                )}
              </div>

              <div className="rounded-md border border-subtle bg-surface-alt p-3.5 space-y-3">
                <div className="font-semibold text-ink">Buyer Protection</div>
                {hasActiveOrderDispute ? (
                  <AlertBanner variant="info" message="An active buyer protection case already exists for this order. Check the case status above." />
                ) : (
                  <form onSubmit={handleSubmitOrderDispute} className="space-y-2.5">
                    <label className="block space-y-1">
                      <span className="font-medium text-ink-2">Problem</span>
                      <select value={orderDisputeReason} onChange={(e) => setOrderDisputeReason(e.target.value as typeof orderDisputeReason)} className="w-full min-h-[40px] rounded-md border border-strong bg-surface px-3 py-2 text-xs text-ink">
                        <option value="ITEM_NOT_RECEIVED">Product not received</option>
                        <option value="WRONG_ITEM">Wrong product received</option>
                        <option value="DAMAGED_ITEM">Product arrived damaged</option>
                        <option value="NOT_AS_DESCRIBED">Not as described</option>
                        <option value="DIGITAL_NOT_RECEIVED">Digital product not received</option>
                        <option value="SERVICE_NOT_DELIVERED">Service not delivered</option>
                        <option value="SERVICE_INCOMPLETE">Service incomplete</option>
                        <option value="OTHER">Other</option>
                      </select>
                    </label>
                    <textarea required minLength={15} maxLength={3000} rows={3} value={orderDisputeDescription} onChange={(e) => setOrderDisputeDescription(e.target.value)} placeholder="Explain what happened (at least 15 characters)..." className="w-full rounded-md border border-strong bg-surface px-3 py-2 text-xs text-ink placeholder:text-ink-muted" />
                    <input type="url" maxLength={500} value={orderDisputeEvidenceRef} onChange={(e) => setOrderDisputeEvidenceRef(e.target.value)} placeholder="Optional evidence HTTPS URL" className="w-full min-h-[40px] rounded-md border border-strong bg-surface px-3 py-2 text-xs text-ink placeholder:text-ink-muted" />
                    <Button type="submit" size="sm" disabled={submittingOrderDispute || !['PAID', 'PROCESSING', 'FULFILLED', 'DISPUTED'].includes(String(ord.status))}>
                      {submittingOrderDispute ? 'Opening Case...' : 'Open Buyer Protection Case'}
                    </Button>
                    <p className="text-[10px] text-ink-muted">Submitting a case starts a review; it does not automatically reverse a Pi payment.</p>
                  </form>
                )}
              </div>

              <div className="flex justify-end border-t border-subtle pt-3">
                <Button type="button" variant="secondary" size="sm" onClick={() => setTrackingOrder(null)}>
                  Close
                </Button>
              </div>
            </div>
          );
        })()}
      </Modal>

      {/* Buyer Return Request Modal */}
      <Modal
        open={Boolean(returnModalPayment)}
        title="Submit Order Return Request"
        eyebrow={
          returnModalPayment
            ? `${String(returnModalPayment.order_reference)} · ${String(returnModalPayment.business_name)}`
            : undefined
        }
        onClose={() => setReturnModalPayment(null)}
      >
        {returnModalPayment && (
          <form onSubmit={handleSubmitReturn} className="space-y-4 text-xs">
            <AlertBanner
              variant="info"
              message="Submitting a return opens a tracked RMA request with the merchant. Approved returns enter REFUND_PENDING until the merchant records an on-chain verified Pi refund transaction."
            />

            <label className="block space-y-1.5">
              <span className="block font-medium text-ink-2">Return Reason</span>
              <select
                value={returnReasonCategory}
                onChange={(e) =>
                  setReturnReasonCategory(
                    e.target.value as
                      | 'DAMAGED'
                      | 'NOT_AS_DESCRIBED'
                      | 'MISSING_ITEMS'
                      | 'WRONG_ITEM'
                      | 'CHANGED_MIND'
                      | 'OTHER'
                  )
                }
                className="w-full min-h-[42px] rounded-md border border-strong bg-surface-alt px-3 py-2 text-xs text-ink focus:border-accent focus:outline-none"
              >
                <option value="DAMAGED">Item Arrived Damaged</option>
                <option value="NOT_AS_DESCRIBED">Not As Described</option>
                <option value="MISSING_ITEMS">Missing Items / Parts</option>
                <option value="WRONG_ITEM">Wrong Item Sent</option>
                <option value="CHANGED_MIND">Changed Mind / Unopened Return</option>
                <option value="OTHER">Other Issue</option>
              </select>
            </label>

            <label className="block space-y-1.5">
              <span className="block font-medium text-ink-2">Details (min 10 chars)</span>
              <textarea
                required
                minLength={10}
                maxLength={2000}
                rows={4}
                value={returnDescription}
                onChange={(e) => setReturnDescription(e.target.value)}
                placeholder="Describe item condition, packaging state, and why you are requesting a return..."
                className="w-full rounded-md border border-strong bg-surface-alt px-3 py-2 text-xs text-ink placeholder:text-ink-muted focus:border-accent focus:outline-none"
              />
            </label>

            <label className="block space-y-1.5">
              <span className="block font-medium text-ink-2">Photo / Reference Link (Optional)</span>
              <input
                type="text"
                maxLength={500}
                value={returnEvidenceRef}
                onChange={(e) => setReturnEvidenceRef(e.target.value)}
                placeholder="Optional HTTPS image or courier reference"
                className="w-full min-h-[42px] rounded-md border border-strong bg-surface-alt px-3 py-2 font-mono text-xs text-ink placeholder:text-ink-muted focus:border-accent focus:outline-none"
              />
            </label>

            <div className="flex justify-end gap-2 border-t border-subtle pt-3">
              <Button type="button" variant="secondary" size="sm" onClick={() => setReturnModalPayment(null)}>
                Cancel
              </Button>
              <Button type="submit" size="sm" disabled={submittingReturn}>
                {submittingReturn ? 'Submitting...' : 'Submit Return Request'}
              </Button>
            </div>
          </form>
        )}
      </Modal>

      <QrScannerModal
        isOpen={isQrScannerOpen}
        onClose={() => setIsQrScannerOpen(false)}
        onDetected={(searchValue) => {
          setSearchQuery(searchValue);
          setIsQrScannerOpen(false);
          setErr('');
          setMsg(`Applied scanned QR code "${searchValue}" to search.`);
        }}
      />
    </div>
  );
}
