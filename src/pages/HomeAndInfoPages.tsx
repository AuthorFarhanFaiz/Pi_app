import { useCallback, useEffect, useState } from 'react';
import {
  ArrowRight,
  Check,
  Compass,
  Copy,
  Download,
  ExternalLink,
  Layers,
  Lock,
  ShieldCheck,
  ShoppingBag,
  Store,
} from 'lucide-react';
import { calculateCommission } from '../../packages/payment-core/src/commission-engine';
import { piToStroops } from '../../packages/payment-core/src/decimal-money';
import { PlanTier } from '../../packages/shared/src/types';
import { apiRequest, asArray, triggerVerifiedDownload, type PageRoute } from '../lib/api';
import { formatUserError } from '../lib/errors';
import { formatInteger, formatPi, humanizeNetworkMode } from '../lib/format';
import { usePublicPiConfig } from '../lib/network';
import { getNetworkCopy, type PiNetworkMode } from '../lib/pi-sdk';
import { AlertBanner, Button, PageHeader, StatusText } from '../components/ui';
import { heroCommerceNetworkImg, woocommerceIntegrationImg } from '../assets/images';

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

interface PlanItem {
  planTier: string;
  name: string;
  audience: string;
  feePercentageBps: number;
  minFeeStroops: number;
  maxFeeStroops: number;
  monthlyFeeUsdCents: number;
  monthlyLimitPi: number | null;
  features: string[];
}

export function HomePage({ onNavigate }: { onNavigate: (p: PageRoute, subTab?: string) => void }) {
  const { publicConfig } = usePublicPiConfig();
  const [metrics, setMetrics] = useState<PublicMetrics | null>(null);
  const [categories, setCategories] = useState<CategoryItem[]>([]);
  const [health, setHealth] = useState<{ piNetworkMode: string; highValuePaymentsEnabled: boolean } | null>(null);
  const [apiNotice, setApiNotice] = useState('');
  const [loading, setLoading] = useState(true);
  const [heroImgFailed, setHeroImgFailed] = useState(false);

  const loadHomeData = useCallback(async () => {
    setLoading(true);
    setApiNotice('');
    try {
      const [mRes, cRes, hRes] = await Promise.allSettled([
        apiRequest<PublicMetrics>('/api/v1/commerce/public-metrics'),
        apiRequest<{ categories?: CategoryItem[] }>('/api/v1/commerce/categories'),
        apiRequest<{ piNetworkMode: string; highValuePaymentsEnabled: boolean }>('/api/v1/health'),
      ]);

      if (mRes.status === 'fulfilled') {
        setMetrics(mRes.value);
      }
      if (cRes.status === 'fulfilled') {
        setCategories(asArray<CategoryItem>(cRes.value.categories));
      }
      if (hRes.status === 'fulfilled') {
        setHealth(hRes.value);
      }
      if (mRes.status === 'rejected' || cRes.status === 'rejected') {
        const reason = mRes.status === 'rejected' ? mRes.reason : (cRes as PromiseRejectedResult).reason;
        setApiNotice(formatUserError(reason, 'Live marketplace records are temporarily unavailable.'));
      }
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadHomeData();
  }, [loadHomeData]);

  return (
    <div className="space-y-16 sm:space-y-24 pb-16 sm:pb-24">
      {/* 1. Hero Section */}
      <section className="border-b border-subtle bg-surface-alt/50">
        <div className="mx-auto grid max-w-7xl grid-cols-1 items-stretch gap-10 lg:gap-12 px-4 sm:px-6 py-12 sm:py-16 lg:grid-cols-12 lg:py-20">
          <div className="flex flex-col justify-center space-y-6 lg:col-span-6">
            <div className="text-xs font-semibold tracking-wide text-accent">
              Global Pi Commerce &amp; Store Integration Platform
            </div>
            <h1 className="font-display text-3xl sm:text-4xl lg:text-5xl font-bold tracking-tight text-ink [text-wrap:balance]">
              Buy and sell globally using Pi.
            </h1>
            <p className="max-w-xl text-sm sm:text-base leading-relaxed text-ink-2">
              Shop verified products and business services, post custom purchase requests, or connect your WooCommerce and custom online store to accept server-verified Pi payments.
            </p>

            <div className="flex flex-wrap items-center gap-3 pt-1">
              <Button size="lg" onClick={() => onNavigate('listings', 'catalog')}>
                Explore Marketplace
                <ArrowRight className="h-4 w-4" />
              </Button>
              <Button size="lg" variant="secondary" onClick={() => onNavigate('register')}>
                Start Selling
              </Button>
              <button
                type="button"
                onClick={() => onNavigate('woocommerce')}
                className="inline-flex min-h-[44px] items-center gap-1.5 px-2 py-2 text-xs font-semibold text-accent hover:underline cursor-pointer"
              >
                Connect WooCommerce Store &rarr;
              </button>
            </div>

            <div className="pt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-ink-muted">
              <span>
                Environment:{' '}
                <span className="font-mono font-medium text-ink">
                  {publicConfig
                    ? humanizeNetworkMode(publicConfig.piNetworkMode)
                    : health
                      ? humanizeNetworkMode(health.piNetworkMode)
                      : 'Pi Network'}
                </span>
              </span>
              <span aria-hidden="true">·</span>
              <span>Non-custodial wallet safety by default</span>
            </div>
          </div>

          <div className="lg:col-span-6 flex items-stretch">
            <div className="relative w-full overflow-hidden rounded-lg border border-subtle bg-surface min-h-[260px] sm:min-h-[340px] shadow-sm">
              {!heroImgFailed ? (
                <img
                  src={heroCommerceNetworkImg}
                  alt="TRADE CONNECT PI commerce and payment verification architecture"
                  referrerPolicy="no-referrer"
                  onError={() => setHeroImgFailed(true)}
                  className="h-full w-full object-cover"
                />
              ) : (
                <div className="flex h-full min-h-[260px] flex-col justify-center p-8 space-y-3 bg-surface">
                  <div className="font-mono text-xs font-semibold text-accent">SERVER-VERIFIED PI COMMERCE</div>
                  <div className="font-display text-xl font-semibold text-ink">
                    Shopper Checkout, Store Plugins &amp; Order Protection
                  </div>
                  <p className="text-xs leading-relaxed text-ink-2">
                    Order Creation &rarr; Server Approval &rarr; Blockchain Verification &rarr; Verified Receipt
                  </p>
                </div>
              )}
              <div className="pointer-events-none absolute inset-x-0 bottom-0 h-20 bg-gradient-to-t from-black/35 to-transparent" />
            </div>
          </div>
        </div>
      </section>

      {/* 2. How It Works (4 Clear Steps) */}
      <section className="mx-auto max-w-7xl px-4 sm:px-6 space-y-8">
        <div className="flex flex-col gap-2 sm:flex-row sm:items-end sm:justify-between">
          <div className="space-y-2 max-w-2xl">
            <div className="text-xs font-semibold text-accent">Simple Four-Step Flow</div>
            <h2 className="font-display text-2xl sm:text-3xl font-bold text-ink">
              How TRADE CONNECT PI works
            </h2>
          </div>
          <button
            type="button"
            onClick={() => onNavigate('how-it-works')}
            className="text-xs font-semibold text-accent hover:underline cursor-pointer self-start sm:self-auto"
          >
            Read technical payment lifecycle &rarr;
          </button>
        </div>

        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
          {[
            {
              step: '01',
              title: 'Discover or Request',
              desc: 'Browse verified products and business services by category, or post a custom purchase request for sellers to match.',
            },
            {
              step: '02',
              title: 'Connect Store or Account',
              desc: 'Shoppers sign in cleanly; business owners connect their WooCommerce or custom website with one API key.',
            },
            {
              step: '03',
              title: 'Pay Safely with Pi',
              desc: 'Every order total and Pi blockchain transaction is verified by our backend before an order is marked paid.',
            },
            {
              step: '04',
              title: 'Track Orders & Receipts',
              desc: 'Inspect live payment records, download CSV or PDF statements, manage subscriptions, or resolve disputes.',
            },
          ].map((item) => (
            <div key={item.step} className="rounded-lg border border-subtle bg-surface p-5 space-y-2.5 shadow-xs">
              <div className="font-mono text-xs font-semibold text-accent">STEP {item.step}</div>
              <h3 className="font-display text-base font-semibold text-ink">{item.title}</h3>
              <p className="text-xs leading-relaxed text-ink-2">{item.desc}</p>
            </div>
          ))}
        </div>
      </section>

      {/* 3. Categories Discovery (6 Live Relational Categories) */}
      <section className="mx-auto max-w-7xl px-4 sm:px-6 space-y-6">
        <div className="flex flex-col gap-2 sm:flex-row sm:items-end sm:justify-between">
          <div className="space-y-1.5">
            <div className="text-xs font-semibold text-accent">Marketplace Directory</div>
            <h2 className="font-display text-2xl sm:text-3xl font-bold text-ink">
              Browse Commerce Categories
            </h2>
            <p className="text-sm text-ink-2">
              Jump directly into verified merchant goods and business services.
            </p>
          </div>
          <button
            type="button"
            onClick={() => onNavigate('explore')}
            className="text-xs font-semibold text-accent hover:underline cursor-pointer self-start sm:self-auto"
          >
            Explore all integrations &rarr;
          </button>
        </div>

        {apiNotice && (
          <AlertBanner
            variant="warning"
            message={apiNotice}
            onRetry={() => void loadHomeData()}
          />
        )}

        {loading ? (
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
            {Array.from({ length: 6 }).map((_, idx) => (
              <div key={idx} className="h-28 animate-pulse rounded-lg border border-subtle bg-surface" />
            ))}
          </div>
        ) : categories.length === 0 ? (
          <div className="rounded-lg border border-subtle bg-surface p-6 text-xs text-ink-2">
            Live category records will appear here once database migrations complete. You can still inspect the{' '}
            <button
              type="button"
              onClick={() => onNavigate('listings', 'catalog')}
              className="text-accent underline cursor-pointer"
            >
              Marketplace
            </button>{' '}
            or read the{' '}
            <button
              type="button"
              onClick={() => onNavigate('woocommerce')}
              className="text-accent underline cursor-pointer"
            >
              WooCommerce integration guide
            </button>.
          </div>
        ) : (
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
            {categories.map((cat) => (
              <button
                key={cat.id}
                type="button"
                onClick={() => onNavigate('listings', `cat:${cat.id}`)}
                className="group flex flex-col justify-between rounded-lg border border-subtle bg-surface p-5 text-left hover:border-accent transition-colors cursor-pointer space-y-3 shadow-xs"
              >
                <div className="space-y-1.5">
                  <div className="flex items-center justify-between gap-2">
                    <Layers className="h-4 w-4 text-accent shrink-0" />
                    <ArrowRight className="h-4 w-4 text-ink-muted group-hover:text-accent transition-colors" />
                  </div>
                  <h3 className="font-display text-base font-semibold text-ink group-hover:text-accent transition-colors">
                    {cat.name}
                  </h3>
                  <p className="text-xs leading-relaxed text-ink-2">{cat.description}</p>
                </div>
                <div className="text-xs font-semibold text-accent">View listings &rarr;</div>
              </button>
            ))}
          </div>
        )}
      </section>

      {/* 4. Buyer vs Merchant Paths */}
      <section className="mx-auto max-w-7xl px-4 sm:px-6">
        <div className="grid grid-cols-1 gap-6 md:grid-cols-2">
          <div className="rounded-lg border border-subtle bg-surface p-6 sm:p-8 flex flex-col justify-between gap-6 shadow-xs">
            <div className="space-y-3">
              <div className="inline-flex items-center gap-2 text-xs font-semibold text-accent">
                <ShoppingBag className="h-4 w-4" />
                <span>For Shoppers &amp; Procurement Buyers</span>
              </div>
              <h2 className="font-display text-xl sm:text-2xl font-bold text-ink">
                Shop verified sellers or post what you need
              </h2>
              <p className="text-sm leading-relaxed text-ink-2">
                Compare real merchant listings, track every Pi payment receipt in your Order History, bookmark trusted wallets, and file evidence-backed disputes if fulfillment goes wrong.
              </p>
            </div>
            <div className="flex flex-wrap gap-3">
              <Button onClick={() => onNavigate('listings', 'catalog')}>Browse Catalog</Button>
              <Button variant="secondary" onClick={() => onNavigate('listings', 'matching')}>
                Post Purchase Request
              </Button>
            </div>
          </div>

          <div className="rounded-lg border border-subtle bg-surface p-6 sm:p-8 flex flex-col justify-between gap-6 shadow-xs">
            <div className="space-y-3">
              <div className="inline-flex items-center gap-2 text-xs font-semibold text-accent">
                <Store className="h-4 w-4" />
                <span>For Merchants &amp; Online Store Owners</span>
              </div>
              <h2 className="font-display text-xl sm:text-2xl font-bold text-ink">
                Accept Pi in WooCommerce or publish directly
              </h2>
              <p className="text-sm leading-relaxed text-ink-2">
                Keep your existing WordPress store or custom checkout. Install the free plugin, create recurring subscription plans, send Quick Send invoices, and keep 2FA-protected control over your payouts.
              </p>
            </div>
            <div className="flex flex-wrap gap-3">
              <Button onClick={() => onNavigate('register', 'register')}>Create Merchant Account</Button>
              <Button variant="secondary" onClick={() => onNavigate('woocommerce')}>
                WooCommerce Plugin
              </Button>
            </div>
          </div>
        </div>
      </section>

      {/* 5. Live Network Registry & Security Guarantees */}
      <section className="mx-auto max-w-7xl px-4 sm:px-6 space-y-5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h2 className="font-display text-lg font-semibold text-ink">
              Live Platform Activity &amp; Safeguards
            </h2>
            <p className="text-xs text-ink-muted">
              Real database totals only — never padded or simulated.
            </p>
          </div>
          <button
            type="button"
            onClick={() => onNavigate('security')}
            className="inline-flex items-center gap-1.5 text-xs font-semibold text-accent hover:underline cursor-pointer"
          >
            <ShieldCheck className="h-4 w-4" />
            <span>Security &amp; Compliance Overview</span>
          </button>
        </div>

        <div className="grid grid-cols-2 gap-4 rounded-lg border border-subtle bg-surface p-5 sm:p-6 md:grid-cols-4 shadow-xs">
          <div>
            <div className="text-xs text-ink-muted">Registered Merchants</div>
            <div className="mt-1 font-mono text-xl sm:text-2xl font-semibold text-ink tabular-nums">
              {metrics ? formatInteger(metrics.merchantsRegistered) : '0'}
            </div>
          </div>
          <div>
            <div className="text-xs text-ink-muted">Connected Stores</div>
            <div className="mt-1 font-mono text-xl sm:text-2xl font-semibold text-ink tabular-nums">
              {metrics ? formatInteger(metrics.connectedStores) : '0'}
            </div>
          </div>
          <div>
            <div className="text-xs text-ink-muted">Active Listings</div>
            <div className="mt-1 font-mono text-xl sm:text-2xl font-semibold text-ink tabular-nums">
              {metrics ? formatInteger(metrics.activeListings) : '0'}
            </div>
          </div>
          <div>
            <div className="text-xs text-ink-muted">Verified Pi Settled</div>
            <div className="mt-1 font-mono text-xl sm:text-2xl font-semibold text-accent tabular-nums">
              {metrics ? formatPi(metrics.completedVolumePi, 2) : '0.00 Pi'}
            </div>
          </div>
        </div>
      </section>
    </div>
  );
}

export function HowItWorksPage({ onNavigate }: { onNavigate: (p: PageRoute, subTab?: string) => void }) {
  return (
    <div className="mx-auto max-w-5xl space-y-10 px-4 sm:px-6 py-10 sm:py-14">
      <PageHeader
        eyebrow="Payment Flow & Wallet Safety"
        title="How TRADE CONNECT PI verifies and settles payments"
        subtitle="Every Pi payment moves through a strict three-phase server check so neither buyers nor merchants face double charges, tampered amounts, or fake payment confirmations."
        breadcrumbs={[
          { label: 'Home', page: 'home' },
          { label: 'How It Works' },
        ]}
        onNavigate={onNavigate}
      />

      <div className="grid grid-cols-1 gap-5 md:grid-cols-3">
        {[
          {
            step: '01 · Server Order & Price Lock',
            body: 'When a buyer clicks Buy or checks out on WooCommerce, our backend calculates prices, discounts, and fees in exact Pi stroops and evaluates safety rules before payment begins.',
          },
          {
            step: '02 · Pi Wallet Authorization',
            body: 'Inside Pi Browser, the buyer approves the payment request. Our backend confirms the payment details directly with Pi Network using confidential server credentials.',
          },
          {
            step: '03 · Blockchain Confirmation & Receipt',
            body: 'Once the Pi blockchain returns a transaction ID, our backend verifies completion, saves the verified receipt, and sends a signed update to the connected store.',
          },
        ].map((item) => (
          <div key={item.step} className="rounded-lg border border-subtle bg-surface p-6 space-y-2.5 shadow-xs">
            <div className="text-sm font-semibold text-accent">{item.step}</div>
            <p className="text-sm leading-relaxed text-ink-2">{item.body}</p>
          </div>
        ))}
      </div>

      <div className="rounded-lg border border-subtle bg-surface p-6 sm:p-8 space-y-5 shadow-xs">
        <h2 className="font-display text-xl font-semibold text-ink">
          Settlement Modes &amp; Compliance Boundaries
        </h2>
        <div className="grid grid-cols-1 gap-6 md:grid-cols-2 text-sm text-ink-2">
          <div className="space-y-2">
            <div className="font-semibold text-ink">Self-Hosted Merchant Pi App vs. Marketplace U2A</div>
            <p className="leading-relaxed">
              External WooCommerce or custom storefronts connected with the merchant&apos;s own Pi Developer App settle buyer Pi directly into that merchant&apos;s Pi App Wallet. Marketplace checkouts hosted on TRADE CONNECT PI use Pi User-to-App (U2A) payments into the verified platform App Wallet, while seller net earnings accrue transparently in the merchant payout ledger.
            </p>
          </div>
          <div className="space-y-2">
            <div className="font-semibold text-ink">Seller Payouts &amp; Pi A2U Gate</div>
            <p className="leading-relaxed">
              Automated platform App-to-User payouts (<span className="font-mono text-ink">ENABLE_CUSTODIAL_A2U_PAYOUTS=false</span>) remain disabled until full business KYB, official Pi A2U eligibility, and owner approval are completed. Accrued ledger balances are never misrepresented as completed on-chain payouts.
            </p>
          </div>
        </div>
        <div className="flex flex-wrap gap-3 pt-2">
          <Button onClick={() => onNavigate('listings', 'catalog')}>Browse Marketplace</Button>
          <Button variant="secondary" onClick={() => onNavigate('register')}>
            Create Account
          </Button>
          <Button variant="ghost" onClick={() => onNavigate('explore')}>
            <Compass className="h-4 w-4" />
            Explore Integrations
          </Button>
        </div>
      </div>
    </div>
  );
}

export function WooCommercePage({ onNavigate }: { onNavigate: (p: PageRoute, subTab?: string) => void }) {
  const { publicConfig } = usePublicPiConfig();
  const isMainnet = publicConfig?.piNetworkMode === 'mainnet';
  const [downloadStatus, setDownloadStatus] = useState('');
  const [downloading, setDownloading] = useState(false);
  const downloadsReady = publicConfig ? Boolean(publicConfig.downloadsReady) : null;
  const [imgFailed, setImgFailed] = useState(false);

  const handleDownloadPlugin = async () => {
    if (downloadsReady === false) return;
    setDownloadStatus('');
    setDownloading(true);
    const res = await triggerVerifiedDownload(
      '/downloads/PI-TRADE-CONNECT-WOOCOMMERCE-PLUGIN.zip',
      'PI-TRADE-CONNECT-WOOCOMMERCE-PLUGIN.zip'
    );
    setDownloading(false);
    if (!res.ok && res.error) {
      setDownloadStatus(res.error);
    }
  };

  return (
    <div className="mx-auto max-w-6xl space-y-12 px-4 sm:px-6 py-10 sm:py-14">
      <div className="grid grid-cols-1 items-stretch gap-10 lg:grid-cols-12">
        <div className="space-y-5 lg:col-span-7 flex flex-col justify-center">
          <div className="text-xs font-semibold text-accent">WordPress 6.2+ · WooCommerce 8.0–9.4 · HPOS &amp; Blocks Ready</div>
          <h1 className="font-display text-3xl font-bold text-ink sm:text-4xl [text-wrap:balance]">
            Accept Pi in your WooCommerce store in minutes
          </h1>
          <p className="text-sm leading-relaxed text-ink-2">
            Upload the standalone WordPress plugin ZIP directly inside WordPress Admin with zero coding required. Works with both Classic Checkout and WooCommerce Checkout Blocks, High-Performance Order Storage (HPOS), and HMAC-signed webhooks.
          </p>
          <div className="flex flex-wrap gap-3 pt-1">
            <Button disabled={downloading || downloadsReady === false} onClick={handleDownloadPlugin}>
              <Download className="h-4 w-4" />
              {downloadsReady === false
                ? 'Plugin ZIP Unavailable (R2 Pending)'
                : downloading
                ? 'Checking Archive...'
                : 'Download WooCommerce Plugin ZIP'}
            </Button>
            <Button variant="secondary" onClick={() => onNavigate('merchant-dashboard', 'developers')}>
              Generate Store API Key
            </Button>
          </div>
          {downloadsReady === false && (
            <AlertBanner
              variant="warning"
              title="Downloadable archive not published on this environment yet"
              message="Cloudflare R2 storage (STORAGE_BUCKET) is not provisioned yet on this deployment. Once the verified WooCommerce plugin ZIP is uploaded to R2, direct downloads will activate automatically."
            />
          )}
          {downloadStatus && (
            <AlertBanner variant="warning" message={downloadStatus} onDismiss={() => setDownloadStatus('')} />
          )}
        </div>
        <div className="lg:col-span-5">
          <div className="h-full min-h-[220px] overflow-hidden rounded-lg border border-subtle bg-surface shadow-xs">
            {!imgFailed ? (
              <img
                src={woocommerceIntegrationImg}
                alt="TRADE CONNECT PI WooCommerce payment gateway integration"
                referrerPolicy="no-referrer"
                onError={() => setImgFailed(true)}
                className="h-full w-full object-cover"
              />
            ) : (
              <div className="p-8 space-y-2">
                <div className="font-mono text-xs font-semibold text-accent">integrations/woocommerce/</div>
                <div className="font-display text-lg font-semibold text-ink">WooCommerce Payment Gateway</div>
                <p className="text-xs text-ink-2">HPOS + Cart/Checkout Blocks + Signed Webhook Listener</p>
              </div>
            )}
          </div>
        </div>
      </div>

      <div className="grid grid-cols-1 gap-6 md:grid-cols-2">
        <div className="rounded-lg border border-subtle bg-surface p-6 space-y-3 shadow-xs">
          <h2 className="font-display text-lg font-semibold text-ink">5-Step WordPress Setup</h2>
          <ol className="list-decimal list-inside space-y-2 text-sm text-ink-2">
            <li>Download <span className="font-mono text-ink">PI-TRADE-CONNECT-WOOCOMMERCE-PLUGIN.zip</span>.</li>
            <li>In WordPress Admin, open Plugins &rarr; Add New &rarr; Upload Plugin and activate it.</li>
            <li>Open WooCommerce &rarr; Settings &rarr; Payments &rarr; TRADE CONNECT PI.</li>
            <li>Paste your API Base URL, Store ID, Merchant API Key, and Webhook Secret from your Merchant Portal.</li>
            <li>
              {isMainnet
                ? 'Verify store credentials with a small live Pi order or Testnet staging store before full rollout.'
                : 'Enable Pi Testnet Sandbox mode and run a test order before going live.'}
            </li>
          </ol>
        </div>
        <div className="rounded-lg border border-subtle bg-surface p-6 space-y-3 shadow-xs">
          <h2 className="font-display text-lg font-semibold text-ink">Built-In Security Safeguards</h2>
          <ul className="space-y-2 text-sm text-ink-2">
            <li>WordPress nonces and strict field sanitization on every checkout action.</li>
            <li>HMAC-SHA256 webhook signature verification with a 300-second replay window.</li>
            <li>Secret-redacted logging so API keys are never written to disk logs.</li>
            <li>Orders mark Paid only after server verification of Pi blockchain completion.</li>
          </ul>
        </div>
      </div>
    </div>
  );
}

export function ApiDocsPage({ onNavigate }: { onNavigate?: (p: PageRoute, subTab?: string) => void }) {
  const { publicConfig } = usePublicPiConfig();
  const [copiedId, setCopiedId] = useState('');
  const [downloadStatus, setDownloadStatus] = useState('');
  const downloadsReady = publicConfig ? Boolean(publicConfig.downloadsReady) : null;

  const createOrderSnippet = `POST /api/v1/commerce/orders
Authorization: Bearer ptc_test_your_merchant_key
Idempotency-Key: wc_order_10492
Content-Type: application/json

{
  "listingType": "EXTERNAL_CART",
  "externalOrderId": "10492",
  "externalAmountPi": "24.5",
  "externalTitle": "Order #10492",
  "buyerEmail": "buyer@example.com",
  "sourcePlatform": "CUSTOM_JS"
}`;

  const webhookSnippet = `// Headers sent on every webhook delivery:
// X-PTC-Event: payment.completed
// X-PTC-Timestamp: 1795186600
// X-PTC-Signature: sha256=<hex_hmac>

const signedPayload = \`\${timestamp}.\${rawBody}\`;
const expected = crypto
  .createHmac('sha256', WEBHOOK_SECRET)
  .update(signedPayload)
  .digest('hex');`;

  const copyText = (id: string, value: string) => {
    navigator.clipboard?.writeText(value).then(() => {
      setCopiedId(id);
      setTimeout(() => setCopiedId(''), 1800);
    }).catch(() => {});
  };

  const handleDownloadComplete = async () => {
    if (downloadsReady === false) return;
    setDownloadStatus('');
    const res = await triggerVerifiedDownload(
      '/downloads/PI-TRADE-CONNECT-COMPLETE.zip',
      'PI-TRADE-CONNECT-COMPLETE.zip'
    );
    if (!res.ok && res.error) {
      setDownloadStatus(res.error);
    }
  };

  return (
    <div className="mx-auto max-w-6xl space-y-10 px-4 sm:px-6 py-10 sm:py-14">
      <PageHeader
        eyebrow="REST API v1 · JavaScript SDK · PHP 8.1+ SDK"
        title="Developer Integration Reference"
        subtitle="Connect custom e-commerce checkouts, booking systems, or B2B procurement workflows using versioned REST endpoints and signed webhooks."
        breadcrumbs={[
          { label: 'Home', page: 'home' },
          { label: 'Developers & Docs' },
        ]}
        onNavigate={onNavigate}
      />

      <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
        <div className="rounded-lg border border-subtle bg-surface p-6 space-y-3 shadow-xs">
          <div className="flex items-center justify-between gap-2">
            <h2 className="font-display text-base font-semibold text-ink">1. Create Server-Verified External Order</h2>
            <button
              type="button"
              onClick={() => copyText('order', createOrderSnippet)}
              className="inline-flex min-h-[32px] items-center gap-1 rounded border border-strong bg-surface-alt px-2.5 py-1 text-[11px] font-medium text-ink-2 hover:text-ink hover:border-accent cursor-pointer"
            >
              {copiedId === 'order' ? <Check className="h-3 w-3 text-good" /> : <Copy className="h-3 w-3" />}
              {copiedId === 'order' ? 'Copied' : 'Copy'}
            </button>
          </div>
          <pre className="overflow-x-auto rounded-md border border-subtle bg-[#0E1118] p-4 font-mono text-xs text-[#E2E8F0]">
            {createOrderSnippet}
          </pre>
        </div>

        <div className="rounded-lg border border-subtle bg-surface p-6 space-y-3 shadow-xs">
          <div className="flex items-center justify-between gap-2">
            <h2 className="font-display text-base font-semibold text-ink">2. Verify Inbound Webhook Signature</h2>
            <button
              type="button"
              onClick={() => copyText('webhook', webhookSnippet)}
              className="inline-flex min-h-[32px] items-center gap-1 rounded border border-strong bg-surface-alt px-2.5 py-1 text-[11px] font-medium text-ink-2 hover:text-ink hover:border-accent cursor-pointer"
            >
              {copiedId === 'webhook' ? <Check className="h-3 w-3 text-good" /> : <Copy className="h-3 w-3" />}
              {copiedId === 'webhook' ? 'Copied' : 'Copy'}
            </button>
          </div>
          <pre className="overflow-x-auto rounded-md border border-subtle bg-[#0E1118] p-4 font-mono text-xs text-[#E2E8F0]">
            {webhookSnippet}
          </pre>
        </div>
      </div>

      <div className="rounded-lg border border-subtle bg-surface p-6 space-y-4 shadow-xs">
        <h2 className="font-display text-lg font-semibold text-ink">Core Versioned Endpoints</h2>
        <div className="overflow-x-auto">
          <table className="w-full text-left text-xs">
            <thead className="border-b border-subtle text-ink-muted">
              <tr>
                <th className="py-2 pr-4">Method</th>
                <th className="py-2 pr-4">Path</th>
                <th className="py-2">Purpose</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-subtle font-mono text-ink">
              <tr><td className="py-2.5 pr-4 font-semibold text-accent">GET</td><td className="py-2.5 pr-4 whitespace-nowrap">/api/v1/health</td><td className="py-2.5 font-sans text-ink-2">Environment mode, database health, and compliance flags</td></tr>
              <tr><td className="py-2.5 pr-4 font-semibold text-accent">POST</td><td className="py-2.5 pr-4 whitespace-nowrap">/api/v1/commerce/orders</td><td className="py-2.5 font-sans text-ink-2">Server-authoritative order creation &amp; fee calculation</td></tr>
              <tr><td className="py-2.5 pr-4 font-semibold text-accent">POST</td><td className="py-2.5 pr-4 whitespace-nowrap">/api/v1/payments/create</td><td className="py-2.5 font-sans text-ink-2">Bind Pi payment ID with idempotency &amp; risk evaluation</td></tr>
              <tr><td className="py-2.5 pr-4 font-semibold text-accent">POST</td><td className="py-2.5 pr-4 whitespace-nowrap">/api/v1/payments/approve</td><td className="py-2.5 font-sans text-ink-2">Calls Pi Platform API /v2/payments/:id/approve</td></tr>
              <tr><td className="py-2.5 pr-4 font-semibold text-accent">POST</td><td className="py-2.5 pr-4 whitespace-nowrap">/api/v1/payments/complete</td><td className="py-2.5 font-sans text-ink-2">Verifies txid via Pi Platform API &amp; settles ledger</td></tr>
            </tbody>
          </table>
        </div>
      </div>

      <div className="rounded-lg border border-subtle bg-surface p-6 space-y-3 shadow-xs">
        <div className="flex flex-col sm:flex-row items-start sm:items-center justify-between gap-4">
          <div>
            <div className="text-sm font-semibold text-ink">SDK &amp; Integration Archive Package</div>
            <div className="text-xs text-ink-2">Includes JS SDK, PHP SDK, and WooCommerce plugin deliverables served from verified R2 object storage.</div>
          </div>
          <Button variant="secondary" disabled={downloadsReady === false} onClick={handleDownloadComplete}>
            <Download className="h-4 w-4" />
            {downloadsReady === false ? 'Archive Unavailable (R2 Pending)' : 'Download Complete Archive ZIP'}
          </Button>
        </div>
        {downloadsReady === false && (
          <AlertBanner
            variant="warning"
            title="R2 archive storage is not provisioned yet"
            message="Downloadable ZIP deliverables are currently disabled on this deployment until Cloudflare R2 (STORAGE_BUCKET) is bound and populated with verified release artifacts."
          />
        )}
        {downloadStatus && (
          <AlertBanner variant="warning" message={downloadStatus} onDismiss={() => setDownloadStatus('')} />
        )}
      </div>
    </div>
  );
}

export function PricingPage({ onNavigate }: { onNavigate: (p: PageRoute, subTab?: string) => void }) {
  const [plans, setPlans] = useState<PlanItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');
  const [calcAmount, setCalcAmount] = useState('100');
  const [calcTier, setCalcTier] = useState<PlanTier>(PlanTier.STARTER);

  const loadPlans = useCallback(async () => {
    setLoading(true);
    setLoadError('');
    try {
      const r = await apiRequest<{ plans?: PlanItem[] }>('/api/v1/plans');
      setPlans(asArray<PlanItem>(r.plans));
    } catch (err) {
      setLoadError(formatUserError(err, 'Unable to load merchant plan schedules right now.'));
      setPlans([]);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadPlans();
  }, [loadPlans]);

  const calcBreakdown = (() => {
    const parsedNum = Number(calcAmount);
    if (!Number.isFinite(parsedNum) || parsedNum <= 0) {
      return { feePi: '0', netSellerPi: '0', effectiveRateBps: 0 };
    }
    try {
      const grossStroops = piToStroops(parsedNum.toFixed(7));
      if (grossStroops <= 0) {
        return { feePi: '0', netSellerPi: '0', effectiveRateBps: 0 };
      }
      const b = calculateCommission({ grossStroops, planTier: calcTier });
      return { feePi: b.feePi, netSellerPi: b.netSellerPi, effectiveRateBps: b.effectiveRateBps };
    } catch {
      return { feePi: '0', netSellerPi: '0', effectiveRateBps: 0 };
    }
  })();

  return (
    <div className="mx-auto max-w-7xl space-y-12 px-4 sm:px-6 py-10 sm:py-14">
      <PageHeader
        eyebrow="Transparent Merchant Fee Schedule"
        title="Merchant Plans & Service Fees"
        subtitle="Built for both microtransactions and commercial orders. Buyers always see exact fee breakdowns before confirming any Pi payment."
        breadcrumbs={[
          { label: 'Home', page: 'home' },
          { label: 'Pricing' },
        ]}
        onNavigate={onNavigate}
      />

      {loadError && (
        <AlertBanner
          variant="warning"
          message={loadError}
          onRetry={() => void loadPlans()}
        />
      )}

      {loading ? (
        <div className="grid grid-cols-1 gap-6 md:grid-cols-2 lg:grid-cols-4">
          {Array.from({ length: 4 }).map((_, idx) => (
            <div key={idx} className="rounded-lg border border-subtle bg-surface p-6 space-y-3 animate-pulse">
              <div className="h-3 w-20 rounded bg-surface-alt" />
              <div className="h-6 w-32 rounded bg-surface-alt" />
              <div className="h-8 w-24 rounded bg-surface-alt" />
            </div>
          ))}
        </div>
      ) : plans.length === 0 ? (
        <div className="rounded-lg border border-subtle bg-surface p-6 space-y-2 text-xs text-ink-2">
          <div className="font-semibold text-ink">Standard Schedule Reference</div>
          <p>
            FREE (1.50%), STARTER (1.00%), PROFESSIONAL (0.75%), and ENTERPRISE (0.50%). Merchants can select or change their active plan tier directly inside Merchant Portal &rarr; Verification &amp; Security.
          </p>
        </div>
      ) : (
        <div className="grid grid-cols-1 gap-6 md:grid-cols-2 lg:grid-cols-4">
          {plans.map((p) => (
            <div key={p.planTier} className="flex flex-col justify-between rounded-lg border border-subtle bg-surface p-6 space-y-6 shadow-xs">
              <div className="space-y-3">
                <div className="text-xs text-ink-muted">{p.audience}</div>
                <div className="font-display text-lg font-semibold text-ink">{p.name}</div>
                <div className="font-mono text-2xl font-bold text-accent tabular-nums">
                  {p.monthlyFeeUsdCents === 0 ? '$0 / mo' : `$${(p.monthlyFeeUsdCents / 100).toFixed(0)} / mo`}
                </div>
                <div className="text-xs font-mono text-ink-2 tabular-nums">
                  {(p.feePercentageBps / 100).toFixed(2)}% service fee · Min {(p.minFeeStroops / 1e7).toFixed(3)} Pi
                </div>
                <ul className="space-y-2 pt-2 text-xs text-ink-2">
                  {asArray<string>(p.features).map((f) => (
                    <li key={f} className="flex items-start gap-2">
                      <Check className="h-3.5 w-3.5 text-accent shrink-0 mt-0.5" />
                      <span>{f}</span>
                    </li>
                  ))}
                </ul>
              </div>
              <Button variant="secondary" className="w-full" onClick={() => onNavigate('register', 'register')}>
                Start with {p.planTier}
              </Button>
            </div>
          ))}
        </div>
      )}

      {/* Interactive Fee Estimator */}
      <div className="rounded-lg border border-subtle bg-surface p-6 space-y-4 shadow-xs">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="font-display text-lg font-semibold text-ink">Fee &amp; Seller Payout Calculator</h2>
          <StatusText tone="gold">Exact Stroop Precision</StatusText>
        </div>
        <div className="grid grid-cols-1 gap-4 md:grid-cols-4">
          <label className="space-y-1.5 text-xs text-ink-2">
            <span>Order Amount (Pi)</span>
            <input
              type="number"
              min="0.01"
              step="0.01"
              value={calcAmount}
              onChange={(e) => setCalcAmount(e.target.value)}
              className="w-full min-h-[44px] rounded-md border border-strong bg-surface-alt px-3 py-2 font-mono text-sm text-ink focus:border-accent focus:outline-none"
            />
          </label>
          <label className="space-y-1.5 text-xs text-ink-2">
            <span>Merchant Plan Tier</span>
            <select
              value={calcTier}
              onChange={(e) => setCalcTier(e.target.value as PlanTier)}
              className="w-full min-h-[44px] rounded-md border border-strong bg-surface-alt px-3 py-2 text-sm text-ink focus:border-accent focus:outline-none"
            >
              <option value={PlanTier.FREE}>FREE (1.50% · min 0.001 Pi · max 50 Pi)</option>
              <option value={PlanTier.STARTER}>STARTER (1.00% · min 0.001 Pi · max 35 Pi)</option>
              <option value={PlanTier.PROFESSIONAL}>PROFESSIONAL (0.75% · min 0.001 Pi · max 25 Pi)</option>
              <option value={PlanTier.ENTERPRISE}>ENTERPRISE (0.50% · min 0.001 Pi · max 15 Pi)</option>
            </select>
          </label>
          <div className="rounded-md border border-subtle bg-surface-alt p-3">
            <div className="text-xs text-ink-muted">
              Estimated Platform Fee ({(calcBreakdown.effectiveRateBps / 100).toFixed(2)}% eff.)
            </div>
            <div className="font-mono text-lg font-semibold text-accent tabular-nums">
              {formatPi(calcBreakdown.feePi, 4)}
            </div>
          </div>
          <div className="rounded-md border border-subtle bg-surface-alt p-3">
            <div className="text-xs text-ink-muted">Seller Allocation</div>
            <div className="font-mono text-lg font-semibold text-ink tabular-nums">
              {formatPi(calcBreakdown.netSellerPi, 4)}
            </div>
          </div>
        </div>
        <p className="text-[11px] text-ink-muted">
          Computed with the exact server-side stroop commission engine, including plan minimum fee floors, maximum fee caps, and the 20% microtransaction viability safeguard.
        </p>
      </div>
    </div>
  );
}

export function SecurityAndCompliancePage({ onNavigate }: { onNavigate?: (p: PageRoute, subTab?: string) => void }) {
  return (
    <div className="mx-auto max-w-5xl space-y-10 px-4 sm:px-6 py-10 sm:py-14">
      <PageHeader
        eyebrow="Account Protection & Payment Integrity"
        title="Security, Buyer Protection & Compliance"
        subtitle="TRADE CONNECT PI is designed so buyers never share wallet passphrases, prices are never trusted from the browser, and merchant accounts stay protected with multi-factor security."
        breadcrumbs={[
          { label: 'Home', page: 'home' },
          { label: 'Security & Compliance' },
        ]}
        onNavigate={onNavigate}
        actions={
          <div className="inline-flex items-center gap-2 text-xs font-mono font-semibold text-good">
            <ShieldCheck className="h-4 w-4" />
            Tamper-Evident Audit Chain
          </div>
        }
      />

      <div className="grid grid-cols-1 gap-6 md:grid-cols-2">
        {[
          {
            title: 'Account & Device Security',
            items: [
              'Passwords hashed with salted PBKDF2-SHA256 / scrypt so plain credentials are never stored.',
              'HttpOnly authentication cookies paired with CSRF protection on account actions.',
              'AES-256-GCM encrypted TOTP 2FA secrets paired with 10 single-use hashed recovery codes.',
              'Mandatory TOTP Two-Factor Authentication for all merchant dashboards.',
              'Optional TouchID, FaceID, or hardware passkey confirmation for orders of 100 Pi or more (with standard fallback where WebViews restrict passkeys).',
            ],
          },
          {
            title: 'Order & Price Tamper Prevention',
            items: [
              'All prices, discounts, and service fees are computed on the backend server.',
              'Duplicate Pi payment IDs and blockchain transaction IDs are rejected automatically.',
              'Idempotency protection prevents duplicate charges when retrying checkout.',
              'High-value commercial transactions remain blocked until formal KYB sign-off.',
            ],
          },
          {
            title: 'Non-Custodial Wallet Safety',
            items: [
              'TRADE CONNECT PI never asks for or stores Pioneer wallet passphrases or private keys.',
              'Does not hold user Pi funds in unapproved custodial pools.',
              'Automated App-to-User disbursements stay disabled unless authorized by KYB and compliance review.',
            ],
          },
          {
            title: 'Full Auditability & Dispute Resolution',
            items: [
              'Every payment state transition logs an immutable event record.',
              'Buyers can submit evidence-backed disputes directly against completed orders.',
              'Sensitive account changes are recorded in an encrypted SHA-256 hash chain.',
            ],
          },
        ].map((block) => (
          <div key={block.title} className="rounded-lg border border-subtle bg-surface p-6 space-y-3 shadow-xs">
            <div className="flex items-center gap-2 text-sm font-semibold text-ink">
              <Lock className="h-4 w-4 text-accent" />
              {block.title}
            </div>
            <ul className="space-y-2 text-xs leading-relaxed text-ink-2">
              {block.items.map((i) => <li key={i}>{i}</li>)}
            </ul>
          </div>
        ))}
      </div>
    </div>
  );
}

export function HelpCenterPage({ onNavigate }: { onNavigate: (p: PageRoute, subTab?: string) => void }) {
  const { publicConfig } = usePublicPiConfig();
  const isMainnet = publicConfig?.piNetworkMode === 'mainnet';
  const [query, setQuery] = useState('');
  const faqs = [
    isMainnet
      ? {
          q: 'How do Mainnet purchases and safety safeguards work?',
          a: 'This deployment operates on Pi Network Mainnet (PI_NETWORK_MODE=mainnet). High-value commercial tiers and automated custodial payouts remain disabled by default (ENABLE_HIGH_VALUE_PAYMENTS=false, ENABLE_CUSTODIAL_A2U_PAYOUTS=false). Purchases require server-side Pi Platform API confirmation and Pi Browser wallet approval.',
        }
      : {
          q: 'How do I test purchases or store checkouts safely before Mainnet?',
          a: 'This deployment operates on Pi Network Testnet (PI_NETWORK_MODE=testnet_live). High-value commercial tiers and automated custodial payouts remain disabled (ENABLE_HIGH_VALUE_PAYMENTS=false, ENABLE_CUSTODIAL_A2U_PAYOUTS=false). You can walk through full order creation, Pi Browser Test-Pi payment approval, and verified receipt generation without transferring real Mainnet Pi.',
        },
    {
      q: 'How do password confirmation and Forgot / Reset Password recovery work?',
      a: 'Creating an account, resetting a forgotten password, or updating your password requires entering and confirming the exact same password so typos do not lock you out. On the Sign In page, select "Forgot password?" to receive a time-limited single-use reset code, which also revokes old sessions and clears temporary failed-login locks once used.',
    },
    {
      q: 'Why am I asked for a 2FA code or an 8-character recovery code, and how do recovery codes work?',
      a: 'When you enable Two-Factor Authentication (required for Merchants and optional for Buyers), the platform generates 10 single-use 8-character recovery codes alongside your authenticator QR code. Save or download those codes safely—each one works once in place of a 6-digit authenticator code if you lose access to your phone, and you can regenerate a fresh set anytime from Account Security.',
    },
    {
      q: 'What if Biometric Passkey says "This Browser Can\'t support this" in Pi Browser?',
      a: 'Some mobile WebViews—including certain versions of Pi Browser—restrict WebAuthn/FIDO2 passkey prompts. TRADE CONNECT PI checks browser capability up front and falls back smoothly to Email + Password sign-in, 2FA authenticator/recovery codes, or Chrome/Safari when you need to manage device passkeys.',
    },
    {
      q: 'How do I link or unlink my Pi Network identity safely without locking myself out?',
      a: 'Open Account & Security after signing in to link your Pi account (@username) via official Pi OAuth (username and wallet_address scopes) or via Pi Browser SDK. You can unlink Pi anytime from Account & Security as long as you already have a password configured—preventing accidental account lockout.',
    },
    {
      q: 'Why are high-value transactions or automated payouts restricted?',
      a: 'Transactions above the compliance limit and automated custodial payouts stay locked until an administrator verifies business KYB documentation, liquidity readiness, and regulatory sign-off.',
    },
    {
      q: 'How do I connect my WooCommerce WordPress store?',
      a: 'Go to the WooCommerce page, download the plugin ZIP, upload it via WordPress Admin -> Plugins -> Add New -> Upload Plugin, and enter your Store ID, Merchant API Key, and Webhook Secret from your Merchant Portal.',
    },
    {
      q: 'How do buyers view receipts, save favorite wallets, or open a dispute?',
      a: 'Sign in and open My Orders & Receipts (/transactions). You can filter transactions, scan a wallet QR code, save favorite recipients, leave verified purchase reviews, request refunds, or file an evidence-backed dispute.',
    },
  ];
  const filtered = faqs.filter(
    (f) => !query || f.q.toLowerCase().includes(query.toLowerCase()) || f.a.toLowerCase().includes(query.toLowerCase())
  );

  return (
    <div className="mx-auto max-w-4xl space-y-8 px-4 sm:px-6 py-10 sm:py-14">
      <PageHeader
        eyebrow="Plain-English Operational Guides"
        title="Help Center & Frequently Asked Questions"
        breadcrumbs={[
          { label: 'Home', page: 'home' },
          { label: 'Help Center' },
        ]}
        onNavigate={onNavigate}
      />

      <input
        type="search"
        value={query}
        onChange={(e) => setQuery(e.target.value)}
        placeholder={
          isMainnet
            ? 'Search Mainnet, passwords, recovery codes, passkeys, Pi linking, WooCommerce...'
            : 'Search Testnet, passwords, recovery codes, passkeys, Pi linking, WooCommerce...'
        }
        aria-label="Search help topics"
        className="w-full min-h-[44px] rounded-md border border-strong bg-surface px-4 py-2.5 text-sm text-ink placeholder:text-ink-muted focus:border-accent focus:outline-none"
      />

      {filtered.length === 0 ? (
        <div className="rounded-lg border border-subtle bg-surface p-6 text-xs text-ink-muted">
          No help topics matched &ldquo;{query}&rdquo;. Clear the search box or send us a question via Contact Support.
        </div>
      ) : (
        <div className="space-y-4">
          {filtered.map((item) => (
            <div key={item.q} className="rounded-lg border border-subtle bg-surface p-6 space-y-2 shadow-xs">
              <h2 className="text-sm font-semibold text-ink">{item.q}</h2>
              <p className="text-sm leading-relaxed text-ink-2">{item.a}</p>
            </div>
          ))}
        </div>
      )}

      <div className="pt-2 flex flex-wrap gap-4">
        <button
          type="button"
          onClick={() => onNavigate('contact')}
          className="inline-flex items-center gap-2 text-xs font-semibold text-accent hover:underline cursor-pointer"
        >
          Need direct integration support? Contact our team
          <ExternalLink className="h-3.5 w-3.5" />
        </button>
      </div>
    </div>
  );
}

function getPrivacySections(mode: PiNetworkMode | string | null | undefined): Array<{ title: string; paragraphs: string[]; bullets?: string[] }> {
  const isMainnet = mode === 'mainnet';
  const isTestnet = mode === 'testnet_live' || mode === 'testnet_sandbox';
  const deploymentLine = isMainnet
    ? 'This Policy applies to the Platform website, account areas, marketplace features, merchant tools, APIs, and integrations that expressly link to it. The active production deployment operates on Pi Network Mainnet (PI_NETWORK_MODE=mainnet). A third-party website, marketplace, wallet, browser, or service may have its own privacy notice and acts under its own terms.'
    : isTestnet
      ? 'This Policy applies to the Platform website, account areas, marketplace features, merchant tools, APIs, and integrations that expressly link to it. The active review deployment operates on Pi Network Testnet (PI_NETWORK_MODE=testnet_live). A third-party website, marketplace, wallet, browser, or service may have its own privacy notice and acts under its own terms.'
      : 'This Policy applies to the Platform website, account areas, marketplace features, merchant tools, APIs, and integrations that expressly link to it on its configured Pi Network environment. A third-party website, marketplace, wallet, browser, or service may have its own privacy notice and acts under its own terms.';

  return [
  { title: '1. Who We Are and Scope', paragraphs: [
    'TRADE CONNECT PI (the “Platform”, “we”, “us” or “our”) is a global commerce and Pi payment-integration service intended to help buyers discover sellers and merchants, and help merchants connect eligible online stores and commerce workflows. This Policy explains how personal information is handled when you visit the Platform, create or use an account, publish or purchase an offering, contact support, connect a store, or interact with a payment or integration feature.',
    deploymentLine,
  ]},
  { title: '2. Information We Collect', paragraphs: [
    'The information collected depends on the features you use, the choices you make, and the information supplied by other participants or service providers. We aim to collect information relevant to operating, securing, and supporting the requested service.'
  ], bullets: [
    'Account and identity details: name, email address, account role, salted PBKDF2-SHA256 / scrypt password hashes (never plain passwords), single-use password reset token hashes, encrypted (AES-256-GCM) Two-Factor Authentication TOTP secrets, salted cryptographic hashes of single-use 2FA recovery codes, and registered WebAuthn device passkey public keys/credential IDs.',
    'Business and merchant details: business or trading name, country or region, entity type, website, support contact, storefront details, KYB verification submissions, and merchant configuration.',
    'Commerce information: product or service listings, descriptions, prices, stock or availability details, purchase requests, quotes, orders, invoices, delivery or fulfilment updates, reviews, refund requests, and dispute evidence.',
    'Pi and payment information: Pi username or UID and public wallet address linked via authorized Pi OAuth (username and wallet_address scopes) or official Pi Browser SDK authentication, payment identifier, amount, active Pi network label (Mainnet or Testnet), transaction identifier, payment status, timestamps, and verification or reconciliation records.',
    'Technical and security information: IP address, device and browser characteristics, operating system, approximate region derived from network information, access timestamps, session identifiers, active session records, authentication events, failed-attempt counters, and security audit logs.',
    'Integration information: store URL, plugin or API configuration, webhook endpoint and delivery metadata, API-key identifiers or cryptographic hashes, and records needed to connect and secure an integration. Secret API credentials should not be submitted except through an expressly designated secure credential field.',
    'Support and communications: the contents of messages, attachments, feedback, and correspondence you choose to send to us.'
  ]},
  { title: '3. Information We Do Not Request', paragraphs: [
    'We do not ask you to disclose your Pi wallet passphrase, private keys, recovery phrase, or seed phrase. Never provide these to TRADE CONNECT PI, a merchant, a support representative, or anyone claiming to act for the Platform. Pi wallet authorization should take place through the official Pi interface and only after you review the requested action.',
    'We do not need your bank-card PIN, online banking password, or unrelated account passwords to provide Pi commerce features. If a third party requests such information while claiming to represent us, do not provide it and report the incident.'
  ]},
  { title: '4. How We Use Information', paragraphs: [
    'We use information for legitimate, proportionate purposes connected with the Platform, including to:'
  ], bullets: [
    'create, authenticate, recover, and secure buyer and merchant accounts (including password confirmation, password reset tokens, 2FA verification, single-use recovery codes, and WebAuthn passkeys);',
    'allow users to link or unlink a Pi Network identity safely while preventing accidental lockout;',
    'display listings, facilitate buyer-seller discovery, route purchase requests and quotes, and manage orders;',
    isMainnet
      ? 'initiate, verify, reconcile, record, and support authorized Pi Mainnet payment workflows;'
      : 'initiate, verify, reconcile, record, and support authorized Pi Testnet or Mainnet payment workflows;',
    'support merchant onboarding and verification, risk review, fraud prevention, abuse detection, and platform integrity;',
    'operate APIs, plugins, webhooks, receipts, invoices, subscriptions, and connected-store functions that are available to you;',
    'respond to support requests, investigate disputes, enforce Platform rules, and communicate material service or security notices;',
    'monitor performance, troubleshoot errors, improve usability, and comply with applicable laws and recordkeeping duties.'
  ]},
  { title: '5. Legal Bases and Regional Rights', paragraphs: [
    'Where privacy law requires a legal basis, we process information as necessary to perform a contract or take steps at your request, to pursue legitimate interests such as security and service operation, to comply with legal obligations, or on the basis of your consent where consent is required. You may withdraw consent where processing relies on consent; withdrawal does not affect processing already lawfully carried out.',
    'Depending on your location, you may have rights to request access, correction, deletion, restriction, portability, objection, or withdrawal of consent, and to complain to a competent data-protection authority. These rights are subject to applicable legal conditions, exemptions, identity checks, and the rights of others. Mandatory local rights are not excluded by this Policy.'
  ]},
  { title: '6. Pi Network, Wallets and Blockchain', paragraphs: [
    'The Platform interacts with Pi Network services, Pi OAuth (using strictly identity scopes username and wallet_address), and the Pi Browser SDK (where payment permissions are explicitly confirmed inside Pi Browser). We separate OAuth identity linking from in-browser payment signing.',
    'A blockchain transaction may be publicly visible, persistent, and difficult or impossible to alter or erase. If a transaction identifier or public wallet address is associated with your order, that information may be used to verify or explain the transaction. We cannot delete or modify information stored on a public blockchain, and blockchain data may be accessible to independent network participants.',
    isMainnet
      ? 'A payment shown as submitted, approved, pending, completed, failed, or refunded in the Platform is subject to the actual Pi Mainnet payment protocol and server-side verification records.'
      : 'A payment shown as submitted, approved, pending, completed, failed, or refunded in the Platform is subject to the actual payment protocol and verification records. On Pi Network Testnet, transactions use Test-Pi with zero Mainnet monetary value.'
  ]},
  { title: '7. Cookies, Local Storage and Similar Technologies', paragraphs: [
    'The Platform uses strictly necessary HttpOnly session cookies, CSRF security tokens, and minimal browser storage keys to keep you signed in securely and preserve essential preferences: localStorage keys for appearance theme (ptc_theme — Light Paper default or Dark Obsidian), amount-masking preference (ptc_privacy_mode), inactivity timeout synchronization and warnings (ptc_last_activity_ts, ptc_idle_timeout_override_sec, ptc_idle_logout_ts), and dismissed onboarding banners (ptc_guide_dismissed_*), plus tab-scoped sessionStorage keys for embedded WebView session continuity (ptc_wv_session_v1), active checkout recovery (ptc_active_checkout_order), and temporary AI assistant conversation state (ptc_ai_session_v1:*).',
    'You can control cookies and site storage through your browser settings. Blocking essential security cookies or session storage inside embedded browsers will prevent sign-in, 2FA management, or checkout from functioning.'
  ]},
  { title: '8. When We Share Information', paragraphs: [
    'We do not sell personal information for money. We may disclose relevant information only where reasonably necessary for the purposes described in this Policy, including to:'
  ], bullets: [
    'Pi Network and its relevant services, to support Pi authentication, wallet authorization, payment processing, and transaction verification;',
    'infrastructure, hosting, Cloudflare Worker / D1 database, security, email, monitoring, and technical service providers acting to provide services to the Platform;',
    'merchants, buyers, and counterparties, to the extent needed to display an order, fulfil a transaction, communicate about delivery, or resolve a dispute;',
    'store owners and integration providers, where you intentionally connect a store, plugin, API, or webhook and authorize the relevant data flow;',
    'professional advisers, auditors, insurers, or payment and compliance partners where reasonably necessary and legally permitted;',
    'law-enforcement agencies, regulators, courts, or other parties where disclosure is required by law, legal process, or necessary to protect people, rights, and security;',
    'a successor or transaction counterparty in connection with a merger, restructuring, financing, or transfer of the Platform, subject to appropriate safeguards.'
  ]},
  { title: '9. Third-Party Services and Independent Merchants', paragraphs: [
    'The Platform may link to or interoperate with Pi Network, WooCommerce, WordPress, external marketplaces, merchant websites, hosting providers, and other third-party services. Those services may collect information directly from you under their own privacy notices and terms. We do not control their independent practices, availability, security, or content.',
    'A merchant is generally responsible for its own products, fulfilment, customer communications, and any personal information it independently collects. When you buy from or communicate with a merchant, that merchant may process your information as a separate controller or business under applicable law. Review the merchant’s privacy notice before sharing additional information.'
  ]},
  { title: '10. International Data Transfers', paragraphs: [
    'Because the Platform is designed for international use, information may be processed in countries other than the country where you live. Those countries may have different data-protection laws. Where required, we will use an appropriate transfer mechanism or safeguard, such as contractual protections or another mechanism recognized by applicable law.'
  ]},
  { title: '11. Data Security', paragraphs: [
    'We use technical and organizational safeguards intended to protect information against unauthorized access, loss, misuse, alteration, or disclosure. Safeguards include salted PBKDF2-SHA256 / scrypt password hashing, AES-256-GCM encryption for stored TOTP secrets, SHA-256 hashing of single-use recovery and password reset tokens, WebAuthn public-key verification, HttpOnly session cookies paired with CSRF protections, API-key hashing, webhook HMAC signature verification, rate limiting, and SHA-256 tamper-evident audit chains.',
    'No website, network, storage system, or transmission method is completely secure. We cannot promise absolute security. You are responsible for using a unique strong password, protecting your devices, keeping backup recovery codes offline, keeping API credentials confidential, and promptly reporting suspected compromise.'
  ]},
  { title: '12. Retention and Deletion', paragraphs: [
    'We retain information only for as long as reasonably necessary for the purposes described in this Policy, including account operation, order and payment records, dispute handling, security, legal obligations, and legitimate business records. Retention periods may differ by information type and jurisdiction.',
    'Expired password reset tokens, consumed recovery codes, and revoked sessions are invalidated immediately upon use or revocation. Some records may need to be retained after account closure, including transaction references, audit and fraud-prevention records, tax or compliance records, and information required to establish or defend legal claims. Public blockchain records cannot be deleted by us.',
    'You may request account closure or deletion through the contact details below. We may need to verify your identity, explain any information that must be retained, and restrict or anonymize information where deletion is not legally or technically possible.'
  ]},
  { title: '13. Children and Minimum Age', paragraphs: [
    'The Platform is intended for people who are legally able to enter into binding agreements in their jurisdiction and is not directed to children. Do not create an account or make a purchase if you are below the age required by applicable law. If we learn that we have collected a child’s personal information in circumstances where it should not have been collected, we will take appropriate steps in accordance with applicable law.'
  ]},
  { title: '14. Automated Checks and Risk Decisions', paragraphs: [
    'We may use automated rules and technical signals to detect suspicious activity, enforce transaction limits, block replayed 2FA codes, identify unusual access, prioritize reviews, or protect accounts and payments. These controls may temporarily delay, restrict, or reject an action. Where applicable law grants you a right to request human review or challenge a significant automated decision, you may contact us using the details below.'
  ]},
  { title: '15. Changes to This Policy', paragraphs: [
    'We may update this Policy as the Platform, applicable law, or our data practices change. The revised version will be posted on this page with an updated “Last Updated” date. Where required by law, we will provide additional notice or obtain consent. Your continued use after an effective update is subject to applicable law and does not remove any rights that cannot legally be waived.'
  ]},
  { title: '16. Contact and Privacy Requests', paragraphs: [
    'For privacy questions, access or correction requests, deletion requests, or concerns about the handling of personal information, contact us at author.farhanfaiz@gmail.com. Include “Privacy Request” in the subject and describe the request and the account email associated with it. Do not send passwords, wallet passphrases, private keys, or recovery phrases.',
    'We may ask for reasonable information to verify your identity and will respond within the period required by applicable law. If you are not satisfied, you may have the right to contact your local data-protection or consumer-protection authority.'
  ]}
  ];
}

function getTermsSections(mode: PiNetworkMode | string | null | undefined): Array<{ title: string; paragraphs: string[]; bullets?: string[] }> {
  const isMainnet = mode === 'mainnet';
  const networkBoundaryTitle = isMainnet
    ? '8. Pi Network Mainnet Boundaries, Payments & Finality'
    : '8. Pi Network Testnet Boundaries, Payments & Finality';
  const networkBoundaryPara = isMainnet
    ? 'This deployment operates on Pi Network Mainnet (PI_NETWORK_MODE=mainnet). High-value commercial payment tiers (ENABLE_HIGH_VALUE_PAYMENTS=false) and automated platform App-to-User custodial payouts (ENABLE_CUSTODIAL_A2U_PAYOUTS=false) remain disabled by default until explicit KYB and compliance sign-off.'
    : 'This deployment operates strictly on Pi Network Testnet (PI_NETWORK_MODE=testnet_live). High-value commercial payment tiers (ENABLE_HIGH_VALUE_PAYMENTS=false) and automated platform App-to-User custodial payouts (ENABLE_CUSTODIAL_A2U_PAYOUTS=false) remain disabled. Test-Pi transactions have zero Mainnet monetary or exchange value and must never be represented as Mainnet settlement.';

  return [
  { title: '1. Agreement and Acceptance', paragraphs: [
    'These Terms of Use (“Terms”) govern access to and use of TRADE CONNECT PI (the “Platform”, “we”, “us” or “our”), including its website, marketplace, account services, merchant tools, APIs, plugins, and Pi payment-related features. By accessing or using the Platform, creating an account, connecting a store, publishing an offering, or placing an order, you agree to these Terms and the Privacy Policy.',
    'If you use the Platform for a company or other organization, you represent that you are authorized to bind that organization. If you do not agree, do not access or use the Platform.'
  ]},
  { title: '2. Platform Role and Marketplace Structure', paragraphs: [
    'TRADE CONNECT PI provides digital commerce discovery, buyer-seller connection, merchant tooling, store integration, and Pi payment workflow and verification infrastructure. The Platform may allow buyers to view listings, submit purchase requests, receive quotes, place orders, and communicate with merchants.',
    'Unless a specific written agreement expressly states otherwise, the contract for the goods or services is between the buyer and the relevant merchant or seller. The merchant—not the Platform—is responsible for the accuracy, legality, quality, safety, availability, pricing, fulfilment, delivery, warranties, and after-sales support for its offering.',
    'The Platform is not the manufacturer, importer, exporter, carrier, insurer, professional adviser, or seller of third-party goods merely because a listing or transaction is displayed through the Platform. We do not take ownership of a merchant’s goods and do not guarantee that any buyer or seller will complete a transaction.'
  ]},
  { title: '3. Eligibility and Geographic Restrictions', paragraphs: [
    'You may use the Platform only if you have legal capacity to enter into a binding agreement and your use is lawful where you are located. If you act for a business, you must have authority to represent it.',
    'The Platform is intended for international use, but availability is not a representation that every feature, merchant, product, payment flow, or service is lawful or available in every country. You must comply with applicable export controls, sanctions, import and customs rules, consumer laws, licensing requirements, tax rules, and Pi Network restrictions. We may block, limit, or discontinue access in a jurisdiction or for a person where required by law, risk controls, or third-party platform rules.'
  ]},
  { title: '4. Accounts, Credentials, Recovery Codes and Security', paragraphs: [
    'You must provide accurate, current, and complete registration information and keep it updated. Password creation, password updates, and password resets require matching password confirmation. You are responsible for safeguarding passwords, 6-digit authenticator codes, single-use 8-character recovery codes, passkeys, API credentials, and devices.',
    'When you enable Two-Factor Authentication, store your single-use recovery codes securely offline. Lost credentials without an available authenticator or unused recovery code may require time-limited email reset verification or manual support review. Do not share accounts or bypass security controls.',
    'You may link or unlink an eligible Pi Network identity under Account Settings. Unlinking Pi is intentionally prevented unless a valid account password is configured first so you are not locked out of your account. WebAuthn biometric passkeys depend on browser and operating-system support; where restricted by a mobile WebView (including some versions of Pi Browser), email/password and 2FA sign-in remain available.'
  ]},
  { title: '5. Merchant Onboarding and Verification', paragraphs: [
    'Merchants must enable mandatory Two-Factor Authentication before publishing listings or generating store API keys, and must submit truthful business, ownership, contact, location, and KYB verification information when requested. A verification badge or status is limited to the checks actually performed and is not a guarantee of solvency, product quality, legal compliance, or future performance.',
    'We may request additional evidence, conduct ongoing reviews, restrict listings or payment functionality, or suspend merchant privileges where information is incomplete, inconsistent, expired, or presents legal, fraud, security, or consumer-protection concerns. Merchants remain responsible for obtaining all licenses, registrations, tax accounts, permits, and approvals required for their business.'
  ]},
  { title: '6. Listings, Offers and Purchase Requests', paragraphs: [
    'Sellers must ensure that listings, photographs, descriptions, specifications, prices, stock information, delivery estimates, warranties, and claims are accurate, lawful, and not misleading. Buyers must review listing details, seller identity, delivery conditions, total price, and any applicable taxes or fees before placing an order.',
    'A purchase request or quote is not a completed sale unless and until the parties accept the terms and the required order and payment steps are completed. We may remove, reject, correct, or restrict content that violates these Terms, applicable law, third-party rights, or Platform safety rules.'
  ]},
  { title: '7. Pi Network and Wallet Authorization', paragraphs: [
    'Pi-related features are subject to Pi Network’s own protocols, availability, developer terms, policies, and technical requirements. Pi OAuth identity linking requests only username and wallet_address scopes, whereas payment authorization requires separate explicit confirmation inside Pi Browser.',
    'Never disclose your Pi passphrase, seed phrase, or private keys. TRADE CONNECT PI does not need those secrets to verify a transaction. You are responsible for confirming the recipient, amount, network, and transaction details shown in your wallet before authorizing a payment.',
    'A Pi username, public wallet address, or account link is not proof that a user owns a particular off-platform identity, business, or asset unless an applicable verification process expressly establishes that fact.'
  ]},
  { title: networkBoundaryTitle, paragraphs: [
    networkBoundaryPara,
    'An order is recognized as paid only after server-side validation confirms matching totals and transaction status against backend rules and Pi Network APIs. Network congestion, outages, wallet issues, incorrect details, or third-party service failures may delay or prevent processing.',
    'Blockchain transactions may be irreversible or practically irreversible once confirmed on a live network. A Platform refund record, merchant promise, or dispute decision does not itself reverse an on-chain transfer.'
  ]},
  { title: '9. Prices, Fees, Taxes and Currency', paragraphs: [
    'Prices and fees must be reviewed at checkout and in the applicable merchant or plan description. Any Platform commission, subscription charge, service fee, or promotional pricing applies only where it is expressly displayed or agreed. We may change future fees with notice where required by law or contract; changes will not retroactively alter a completed order except as legally permitted.',
    'You are responsible for determining and paying taxes, duties, customs charges, and other governmental amounts applicable to your activity, unless the law requires another party to collect or pay them. A Pi-denominated price does not guarantee a stable exchange value against any fiat currency.'
  ]},
  { title: '10. Delivery, Fulfilment and Consumer Rights', paragraphs: [
    'The merchant is responsible for processing and fulfilling orders, providing accurate delivery or service timelines, packaging and shipping where applicable, and communicating delays. Buyers must provide accurate delivery details and cooperate reasonably with fulfilment.',
    'Nothing in these Terms excludes, limits, or replaces mandatory consumer rights, statutory warranties, cancellation rights, refund rights, or other protections that cannot lawfully be waived in your country. Where mandatory law gives you a right against the merchant or Platform, that right remains available.'
  ]},
  { title: '11. Cancellations, Refunds and Disputes', paragraphs: [
    'Cancellation and refund eligibility may depend on the type of product or service, fulfilment status, merchant policy, payment status, and mandatory consumer law. The merchant is ordinarily responsible for responding to buyer requests and fulfilling any refund obligation arising from the sale.',
    'The Platform may provide tools to submit a refund request, open a dispute, exchange evidence, or record a decision. We may review available order, payment, communication, and fulfilment records, but unless expressly stated in a separate written agreement, we are not an insurer, arbitrator, or guarantor of either party’s performance. A Platform review does not prevent a party from using rights or remedies available under applicable law.',
    'Do not submit false, altered, misleading, or irrelevant evidence. We may reject abusive or unsupported claims and may restrict accounts involved in repeated fraud or misuse.'
  ]},
  { title: '12. Third-Party Marketplaces and Integrations', paragraphs: [
    'The Platform may provide connectors, plugins, APIs, webhooks, or documentation for third-party commerce systems, including WooCommerce and other supported services. Availability and compatibility depend on the relevant third party, software version, permissions, and configuration.',
    'You are responsible for your third-party accounts, licenses, hosting, backups, security, plugin updates, and compliance with the third party’s terms. We do not control and are not responsible for changes, suspension, outages, data loss, or actions taken by third-party providers. Integration does not mean that a third party endorses or guarantees TRADE CONNECT PI.'
  ]},
  { title: '13. Acceptable Use and Prohibited Conduct', paragraphs: [
    'You must use the Platform lawfully, honestly, and only for its intended commerce and integration purposes. You must not, directly or indirectly:'
  ], bullets: [
    'engage in fraud, deception, impersonation, money laundering, terrorist financing, sanctions evasion, or other unlawful activity;',
    'list, sell, request, or promote illegal, counterfeit, stolen, restricted, dangerous, or infringing goods or services;',
    'misrepresent product origin, quality, certification, ownership, availability, price, delivery, or business verification status;',
    'manipulate reviews, orders, payment confirmations, transaction identifiers, disputes, marketplace rankings, or platform metrics;',
    'use stolen payment credentials, exploit wallet or API weaknesses, or submit fabricated or replayed payment instructions;',
    'attempt unauthorized access, probe or disrupt systems, introduce malware, scrape or harvest data unlawfully, or bypass rate limits or security controls;',
    'upload content that infringes intellectual property, violates privacy, is abusive or threatening, or contains unlawful material;',
    'use another person’s account, disclose another person’s data without authority, or interfere with another user’s rights;',
    'circumvent geographic restrictions, identity checks, merchant verification, transaction limits, or other compliance safeguards.'
  ]},
  { title: '14. Intellectual Property and User Content', paragraphs: [
    'The Platform, its software, design, branding, documentation, and original content are owned by or licensed to the relevant rights holders and are protected by intellectual-property laws. Subject to these Terms, we grant you a limited, revocable, non-exclusive, non-transferable right to use the Platform for its intended purpose.',
    'You retain rights in content you submit. You grant us a worldwide, non-exclusive, royalty-free license to host, store, reproduce, adapt for technical formatting, display, and transmit that content only as reasonably necessary to operate, secure, promote, and improve the Platform and the services you request. You represent that you have the rights and permissions needed to provide the content.',
    'You must not copy, reverse engineer, resell, sublicense, or exploit the Platform except where applicable law expressly permits or we give written permission. We may remove content alleged or reasonably believed to violate these Terms or another person’s rights.'
  ]},
  { title: '15. Availability, Changes and Beta Features', paragraphs: [
    'We may modify, suspend, restrict, or discontinue any feature, integration, listing category, or part of the Platform for maintenance, security, legal compliance, operational reasons, or changes imposed by third-party providers. We will use reasonable efforts to provide notice of material changes where practicable and legally required.',
    'Some features may be experimental, in testing, unavailable in certain regions, or dependent on Testnet or other non-production environments. Testnet assets and simulated transactions have no representation of Mainnet value and must not be treated as real payment or investment value.'
  ]},
  { title: '16. Suspension and Termination', paragraphs: [
    'You may stop using the Platform and request account closure. We may suspend, limit, investigate, or terminate access where reasonably necessary to protect users, comply with law, enforce these Terms, respond to suspected fraud or security incidents, collect amounts owed, or address material risk. Where appropriate and lawful, we may provide notice and an opportunity to respond.',
    'Termination does not erase obligations or rights arising before termination, including payment, refund, dispute, recordkeeping, confidentiality, intellectual-property, or liability provisions that by their nature should survive. We may retain records as described in the Privacy Policy and as required by law.'
  ]},
  { title: '17. Disclaimers', paragraphs: [
    'To the maximum extent permitted by law, the Platform is provided on an “as available” and “as is” basis. We do not warrant uninterrupted, error-free, secure, or universally available operation, or that listings, merchants, buyers, third-party integrations, or network services will meet your expectations.',
    'We do not guarantee sales, buyer traffic, merchant revenue, product availability, delivery, business outcomes, Pi token value, exchange rates, investment returns, or uninterrupted Pi Network services. The Platform is not a bank, payment institution, escrow agent, custodian, insurer, investment adviser, broker, or legal or tax adviser merely by providing the features described here.'
  ]},
  { title: '18. Limitation of Liability', paragraphs: [
    'Nothing in these Terms excludes or limits liability that cannot lawfully be excluded or limited, including liability for fraud, fraudulent misrepresentation, death or personal injury caused by negligence, or any mandatory consumer right.',
    'To the maximum extent permitted by applicable law, we will not be liable for indirect, incidental, special, exemplary, punitive, or consequential loss, or for loss of profits, revenue, business opportunity, goodwill, data, or anticipated savings, arising from or connected with use of the Platform, third-party conduct, network interruption, or a transaction between buyer and merchant.',
    'To the maximum extent permitted by law, our aggregate liability for claims arising out of or relating to the Platform will be limited to the amount, if any, you paid directly to us for the Platform service giving rise to the claim during the three months immediately before the event. If you paid nothing directly to us for that service, the limit will be the minimum amount permitted by applicable law. This clause does not reduce rights that cannot legally be limited.'
  ]},
  { title: '19. Indemnity', paragraphs: [
    'To the extent permitted by applicable law, you agree to indemnify and hold harmless the Platform operator and its personnel from third-party claims, liabilities, damages, and reasonable costs arising from your unlawful use of the Platform, your content, your breach of these Terms, your infringement of another person’s rights, or your business, products, services, or fulfilment. This obligation does not apply to the extent a claim results from our own unlawful conduct or liability that cannot legally be shifted to you.'
  ]},
  { title: '20. Governing Law and Dispute Resolution', paragraphs: [
    'The Platform is intended for international use and users may be protected by mandatory laws in their country of residence. Nothing in these Terms is intended to deprive a consumer of a mandatory right to bring a claim before a court or authority that has jurisdiction under applicable law.',
    'Any dispute should first be raised with us at author.farhanfaiz@gmail.com so the parties can attempt an informal resolution. If it is not resolved, the dispute may be brought before a court or other competent forum with jurisdiction under the applicable law. No exclusive governing-law or court-selection clause is imposed by this version of the Terms. A governing-law and operator-jurisdiction provision may be added once the Platform’s operating legal entity and establishment are formally confirmed.'
  ]},
  { title: '21. Changes to These Terms', paragraphs: [
    'We may revise these Terms to reflect changes to the Platform, law, security requirements, or business operations. We will post the revised Terms and update the “Last Updated” date. Where required, we will give additional notice or seek renewed acceptance. Changes will not remove mandatory rights or retroactively alter a completed transaction except as permitted by law.'
  ]},
  { title: '22. General Provisions and Contact', paragraphs: [
    'If any provision is found unenforceable, it will be modified to the minimum extent necessary or severed, and the remaining provisions will continue to apply. Our failure to enforce a provision is not a waiver. You may not transfer your rights or obligations without our prior written consent; we may transfer our rights and obligations as part of a lawful business reorganization or transfer, subject to applicable law. These Terms and the Privacy Policy form the agreement concerning your use of the Platform, together with any additional terms expressly presented for a particular feature.',
    'For questions, notices, or complaints about these Terms, contact author.farhanfaiz@gmail.com. Do not send passwords, Pi wallet passphrases, private keys, or recovery phrases.'
  ]}
  ];
}

export function LegalPage({
  mode,
  onNavigate,
}: {
  mode: 'privacy' | 'terms';
  onNavigate?: (p: PageRoute, subTab?: string) => void;
}) {
  const { publicConfig } = usePublicPiConfig();
  const isPrivacy = mode === 'privacy';
  const sections = isPrivacy
    ? getPrivacySections(publicConfig?.piNetworkMode)
    : getTermsSections(publicConfig?.piNetworkMode);
  return (
    <div className="mx-auto max-w-4xl space-y-7 px-4 sm:px-6 py-10 sm:py-14">
      <PageHeader
        eyebrow="Platform Governance · International Policy"
        title={isPrivacy ? 'Privacy Policy' : 'Terms of Use'}
        subtitle={isPrivacy
          ? 'How TRADE CONNECT PI collects, uses, protects, shares, and retains personal information.'
          : 'The rules, responsibilities, and legal conditions governing access to and use of TRADE CONNECT PI.'}
        breadcrumbs={[
          { label: 'Home', page: 'home' },
          { label: isPrivacy ? 'Privacy Policy' : 'Terms of Use' },
        ]}
        onNavigate={onNavigate}
      />
      <div className="rounded-lg border border-subtle bg-surface p-5 sm:p-7 space-y-3 text-sm leading-relaxed text-ink-2 shadow-xs">
        <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
          <span className="font-semibold tracking-wide text-accent">TRADE CONNECT PI · GLOBAL COMMERCE</span>
          <span className="text-ink-muted">Version 2.1 · Last Updated: 25 November 2026</span>
        </div>
        <p>
          {isPrivacy
            ? 'This Privacy Policy is designed to explain our current approach to information handling. It should be read together with the terms and notices presented when you use a particular feature.'
            : 'Please read these Terms carefully before creating an account, listing goods or services, connecting a store, or placing an order.'}
        </p>
        <p className="text-xs text-ink-muted">
          {isPrivacy
            ? 'International notice: privacy rights and obligations vary by jurisdiction. Mandatory local law takes precedence where it applies.'
            : 'International notice: access is subject to applicable local laws, consumer protections, sanctions, export controls, and Pi Network requirements.'}
        </p>
      </div>
      <div className="rounded-lg border border-subtle bg-surface p-5 sm:p-8 space-y-7 shadow-xs">
        {sections.map((section) => (
          <section key={section.title} className="space-y-3">
            <h2 className="font-display text-base sm:text-lg font-semibold text-ink">{section.title}</h2>
            {section.paragraphs.map((paragraph, index) => (
              <p key={index} className="text-sm leading-relaxed text-ink-2">{paragraph}</p>
            ))}
            {section.bullets && (
              <ul className="list-disc space-y-2 pl-5 text-sm leading-relaxed text-ink-2">
                {section.bullets.map((item) => <li key={item}>{item}</li>)}
              </ul>
            )}
          </section>
        ))}
      </div>
      <div className="rounded-lg border border-accent/35 bg-accent-soft p-5 text-xs leading-relaxed text-ink-2">
        <strong className="text-accent">Important legal notice.</strong>{' '}
        These documents are a comprehensive product-level draft, not a legal opinion or a certification of compliance in every country. Before enabling public international transactions, the Platform operator should have qualified counsel review the documents, identify the operating legal entity and registered address, select an appropriate governing-law framework, and verify the live data flows, retention periods, merchant terms, refund process, and all enabled features. Nothing here removes non-waivable statutory rights.
      </div>
    </div>
  );
}

export function ContactSupportPage({ onNavigate }: { onNavigate?: (p: PageRoute, subTab?: string) => void }) {
  const { publicConfig } = usePublicPiConfig();
  const networkCopy = getNetworkCopy(publicConfig?.piNetworkMode);
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [topic, setTopic] = useState('General Support');
  const [message, setMessage] = useState('');
  const [orderReference, setOrderReference] = useState('');
  const [website, setWebsite] = useState('');
  const [loading, setLoading] = useState(false);
  const [ticket, setTicket] = useState<{ ticketId: string; status: string; acknowledgementSent?: boolean } | null>(null);
  const [formError, setFormError] = useState('');

  const topicGuidance: Record<string, string> = {
    'WooCommerce Integration': 'Include your WordPress and WooCommerce versions, plugin version, setup step, and exact error. Never include passwords, API secrets, or private keys.',
    'API & SDK Credentials': 'Describe the endpoint, integration stage, request ID, and response code. Never paste API keys, access tokens, or private credentials.',
    'Merchant KYB & Mainnet Readiness': 'Describe your business onboarding stage and the requirement you need clarified. Do not attach identity documents or sensitive personal data.',
    'Order / Payment Issue': 'Include your order reference, approximate date, and what happened. Never share wallet passphrases or private keys.',
    'Order Dispute Escalation': 'For an active order dispute, include the order reference and a concise timeline. Submit evidence through My Orders where available.',
    'Account & Security': 'Describe the sign-in or security issue and any visible request reference. Never share passwords, passkeys, recovery codes, or 2FA codes.',
    'Refunds & Transactions': 'Include the order or transaction reference and explain the requested review. Do not share wallet secrets.',
    'General Support': 'Explain what you were trying to do, what happened, and what outcome would resolve the issue.',
  };
  const topics = Object.keys(topicGuidance);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setFormError('');
    if (loading) return;
    setLoading(true);
    try {
      const result = await apiRequest<{ ticketId: string; status: string }>('/api/v1/support/submit', {
        method: 'POST',
        body: JSON.stringify({
          name: name.trim(),
          email: email.trim(),
          topic,
          message: message.trim(),
          orderReference: orderReference.trim(),
          environment: networkCopy.networkShortLabel,
          website,
        }),
      });
      setTicket(result);
    } catch (error) {
      setFormError(formatUserError(error, 'We could not submit your request. Please try again shortly.'));
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="mx-auto max-w-3xl space-y-8 px-4 sm:px-6 py-10 sm:py-14">
      <PageHeader
        eyebrow="Merchant & Buyer Support"
        title="Contact & Integration Support"
        subtitle="Send a secure support request. We will email you a ticket reference and send your request to our support team."
        breadcrumbs={[{ label: 'Home', page: 'home' }, { label: 'Contact' }]}
        onNavigate={onNavigate}
      />
      {formError && <AlertBanner variant="error" message={formError} onDismiss={() => setFormError('')} />}
      {ticket ? (
        <div className="rounded-lg border border-subtle bg-surface p-6 sm:p-8 space-y-4 shadow-xs" role="status">
          <div className="flex items-center gap-2 text-accent"><Check className="h-5 w-5" /><span className="font-semibold">Support request received</span></div>
          <p className="text-sm text-ink-2">Your request has been submitted and recorded. {ticket.acknowledgementSent ? <>A confirmation email has been sent to <strong>{email}</strong>.</> : <>The support team has been notified, but the confirmation email could not be delivered. Keep your ticket ID and contact <strong>support@pi-trade-connect.site</strong> if needed.</>}</p>
          <div className="rounded-md border border-subtle bg-surface-alt p-4">
            <div className="text-xs text-ink-muted">Your Ticket ID</div>
            <div className="mt-1 font-mono text-xl font-semibold text-ink">{ticket.ticketId}</div>
            <div className="mt-2 text-xs text-ink-muted">Status: {ticket.status}</div>
          </div>
          <p className="text-xs leading-relaxed text-ink-2">Keep this Ticket ID when replying to our email so our team can identify your conversation. Do not email passwords, wallet passphrases, private keys, or verification codes.</p>
          <Button type="button" onClick={() => { setTicket(null); setName(''); setEmail(''); setMessage(''); setOrderReference(''); setTopic('General Support'); }}>Submit another request</Button>
          {onNavigate && <Button type="button" variant="secondary" onClick={() => onNavigate('transactions')}>Open My Orders & Disputes</Button>}
        </div>
      ) : (
        <form onSubmit={handleSubmit} className="rounded-lg border border-subtle bg-surface p-6 space-y-4 shadow-xs">
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <label className="space-y-1.5 text-xs font-medium text-ink-2">
              <span>Full Name</span>
              <input required minLength={2} maxLength={100} autoComplete="name" value={name} onChange={(e) => setName(e.target.value)} className="w-full min-h-[44px] rounded-md border border-strong bg-surface-alt px-3 py-2 text-sm text-ink focus:border-accent focus:outline-none" />
            </label>
            <label className="space-y-1.5 text-xs font-medium text-ink-2">
              <span>Email Address</span>
              <input required type="email" maxLength={254} autoComplete="email" value={email} onChange={(e) => setEmail(e.target.value)} className="w-full min-h-[44px] rounded-md border border-strong bg-surface-alt px-3 py-2 text-sm text-ink focus:border-accent focus:outline-none" />
            </label>
          </div>
          <label className="block space-y-1.5 text-xs font-medium text-ink-2">
            <span>Issue Category</span>
            <select value={topic} onChange={(e) => setTopic(e.target.value)} className="w-full min-h-[44px] rounded-md border border-strong bg-surface-alt px-3 py-2 text-sm text-ink focus:border-accent focus:outline-none">
              {topics.map((item) => <option key={item}>{item}</option>)}
            </select>
          </label>
          <div className="rounded-md border border-subtle bg-surface-alt p-3 text-xs leading-relaxed text-ink-2">
            <strong className="text-ink">Details to include:</strong> {topicGuidance[topic]}
          </div>
          <label className="block space-y-1.5 text-xs font-medium text-ink-2">
            <span>Order / Transaction Reference (optional)</span>
            <input maxLength={120} value={orderReference} onChange={(e) => setOrderReference(e.target.value)} className="w-full min-h-[44px] rounded-md border border-strong bg-surface-alt px-3 py-2 text-sm text-ink focus:border-accent focus:outline-none" />
          </label>
          <label className="block space-y-1.5 text-xs font-medium text-ink-2">
            <span>Describe your issue (10–5000 characters)</span>
            <textarea required minLength={10} maxLength={5000} rows={6} value={message} onChange={(e) => setMessage(e.target.value)} placeholder="Explain what happened, what you expected, and any relevant error or reference." className="w-full rounded-md border border-strong bg-surface-alt px-3 py-2 text-sm text-ink focus:border-accent focus:outline-none" />
          </label>
          <div aria-hidden="true" className="absolute -left-[10000px] top-auto h-px w-px overflow-hidden">
            <label>Leave this field empty<input tabIndex={-1} autoComplete="off" value={website} onChange={(e) => setWebsite(e.target.value)} /></label>
          </div>
          <p className="text-xs leading-relaxed text-ink-muted">Please do not submit passwords, private keys, wallet passphrases, recovery codes, identity documents, or payment-card details.</p>
          <div className="flex flex-wrap items-center gap-3">
            <Button type="submit" disabled={loading}>{loading ? 'Submitting Securely…' : 'Submit Support Request'}</Button>
            {onNavigate && <Button type="button" variant="secondary" onClick={() => onNavigate('transactions')}>File Order Dispute Instead</Button>}
          </div>
          <p className="text-xs text-ink-muted">Support email: support@pi-trade-connect.site · Environment: {networkCopy.networkShortLabel}</p>
        </form>
      )}
    </div>
  );
}
