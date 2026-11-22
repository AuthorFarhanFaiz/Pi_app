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
import { apiRequest, asArray, triggerVerifiedDownload, type PageRoute } from '../lib/api';
import { formatUserError } from '../lib/errors';
import { formatInteger, formatPi, humanizeNetworkMode } from '../lib/format';
import { AlertBanner, Button, PageHeader, StatusText } from '../components/ui';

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
    <div className="space-y-20 sm:space-y-24 pb-16 sm:pb-24">
      {/* 1. Hero Section */}
      <section className="border-b border-white/10 bg-[#0B0D12]">
        <div className="mx-auto grid max-w-7xl grid-cols-1 items-stretch gap-10 lg:gap-12 px-4 sm:px-6 py-12 sm:py-16 lg:grid-cols-12 lg:py-20">
          <div className="flex flex-col justify-center space-y-6 lg:col-span-6">
            <div className="text-xs font-medium text-[#D4AF37]">
              Global Pi Commerce &amp; Store Integration Platform
            </div>
            <h1 className="font-display text-3xl sm:text-4xl lg:text-5xl font-bold tracking-tight text-[#F1F3F7] [text-wrap:balance]">
              Buy and sell globally using Pi.
            </h1>
            <p className="max-w-xl text-sm sm:text-base leading-relaxed text-[#A3ACBE]">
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
                className="inline-flex min-h-[44px] items-center gap-1.5 px-2 py-2 text-xs font-semibold text-[#D4AF37] hover:underline cursor-pointer"
              >
                Connect WooCommerce Store &rarr;
              </button>
            </div>

            <div className="pt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-[#7E8799]">
              <span>
                Environment:{' '}
                <span className="font-mono text-[#D1D7E3]">
                  {humanizeNetworkMode(health?.piNetworkMode || 'testnet_sandbox')}
                </span>
              </span>
              <span aria-hidden="true">·</span>
              <span>Non-custodial wallet safety by default</span>
            </div>
          </div>

          <div className="lg:col-span-6 flex items-stretch">
            <div className="relative w-full overflow-hidden rounded-lg border border-white/10 bg-[#121620] min-h-[260px] sm:min-h-[340px]">
              {!heroImgFailed ? (
                <img
                  src="/src/assets/images/hero_commerce_network_1795186621856.jpg"
                  alt="TRADE CONNECT PI commerce and payment verification architecture"
                  referrerPolicy="no-referrer"
                  onError={() => setHeroImgFailed(true)}
                  className="h-full w-full object-cover"
                />
              ) : (
                <div className="flex h-full min-h-[260px] flex-col justify-center p-8 space-y-3 bg-[#121620]">
                  <div className="font-mono text-xs text-[#D4AF37]">SERVER-VERIFIED PI COMMERCE</div>
                  <div className="font-display text-xl font-semibold text-[#F1F3F7]">
                    Shopper Checkout, Store Plugins &amp; Order Protection
                  </div>
                  <p className="text-xs leading-relaxed text-[#A3ACBE]">
                    Order Creation &rarr; Server Approval &rarr; Blockchain Verification &rarr; Verified Receipt
                  </p>
                </div>
              )}
              <div className="pointer-events-none absolute inset-0 bg-gradient-to-t from-[#0B0D12]/80 via-transparent to-transparent" />
            </div>
          </div>
        </div>
      </section>

      {/* 2. How It Works (4 Clear Steps) */}
      <section className="mx-auto max-w-7xl px-4 sm:px-6 space-y-8">
        <div className="flex flex-col gap-2 sm:flex-row sm:items-end sm:justify-between">
          <div className="space-y-2 max-w-2xl">
            <div className="text-xs font-medium text-[#D4AF37]">Simple Four-Step Flow</div>
            <h2 className="font-display text-2xl sm:text-3xl font-bold text-[#F1F3F7]">
              How TRADE CONNECT PI works
            </h2>
          </div>
          <button
            type="button"
            onClick={() => onNavigate('how-it-works')}
            className="text-xs font-semibold text-[#D4AF37] hover:underline cursor-pointer self-start sm:self-auto"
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
            <div key={item.step} className="rounded-lg border border-white/10 bg-[#121620] p-5 space-y-2.5">
              <div className="font-mono text-xs font-semibold text-[#D4AF37]">STEP {item.step}</div>
              <h3 className="font-display text-base font-semibold text-[#F1F3F7]">{item.title}</h3>
              <p className="text-xs leading-relaxed text-[#A3ACBE]">{item.desc}</p>
            </div>
          ))}
        </div>
      </section>

      {/* 3. Categories Discovery (6 Live Relational Categories) */}
      <section className="mx-auto max-w-7xl px-4 sm:px-6 space-y-6">
        <div className="flex flex-col gap-2 sm:flex-row sm:items-end sm:justify-between">
          <div className="space-y-1.5">
            <div className="text-xs font-medium text-[#D4AF37]">Marketplace Directory</div>
            <h2 className="font-display text-2xl sm:text-3xl font-bold text-[#F1F3F7]">
              Browse Commerce Categories
            </h2>
            <p className="text-sm text-[#A3ACBE]">
              Jump directly into verified merchant goods and business services.
            </p>
          </div>
          <button
            type="button"
            onClick={() => onNavigate('explore')}
            className="text-xs font-semibold text-[#D4AF37] hover:underline cursor-pointer self-start sm:self-auto"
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
              <div key={idx} className="h-28 animate-pulse rounded-lg border border-white/10 bg-[#121620]" />
            ))}
          </div>
        ) : categories.length === 0 ? (
          <div className="rounded-lg border border-white/10 bg-[#121620] p-6 text-xs text-[#A3ACBE]">
            Live category records will appear here once database migrations complete. You can still inspect the{' '}
            <button
              type="button"
              onClick={() => onNavigate('listings', 'catalog')}
              className="text-[#D4AF37] underline cursor-pointer"
            >
              Marketplace
            </button>{' '}
            or read the{' '}
            <button
              type="button"
              onClick={() => onNavigate('woocommerce')}
              className="text-[#D4AF37] underline cursor-pointer"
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
                className="group flex flex-col justify-between rounded-lg border border-white/10 bg-[#121620] p-5 text-left hover:border-[#D4AF37]/50 transition-colors cursor-pointer space-y-3"
              >
                <div className="space-y-1.5">
                  <div className="flex items-center justify-between gap-2">
                    <Layers className="h-4 w-4 text-[#D4AF37] shrink-0" />
                    <ArrowRight className="h-4 w-4 text-[#7E8799] group-hover:text-[#D4AF37] transition-colors" />
                  </div>
                  <h3 className="font-display text-base font-semibold text-[#F1F3F7] group-hover:text-[#D4AF37] transition-colors">
                    {cat.name}
                  </h3>
                  <p className="text-xs leading-relaxed text-[#A3ACBE]">{cat.description}</p>
                </div>
                <div className="text-xs font-medium text-[#D4AF37]">View listings &rarr;</div>
              </button>
            ))}
          </div>
        )}
      </section>

      {/* 4. Buyer vs Merchant Paths */}
      <section className="mx-auto max-w-7xl px-4 sm:px-6">
        <div className="grid grid-cols-1 gap-6 md:grid-cols-2">
          <div className="rounded-lg border border-white/10 bg-[#121620] p-6 sm:p-8 flex flex-col justify-between gap-6">
            <div className="space-y-3">
              <div className="inline-flex items-center gap-2 text-xs font-medium text-[#D4AF37]">
                <ShoppingBag className="h-4 w-4" />
                <span>For Shoppers &amp; Procurement Buyers</span>
              </div>
              <h2 className="font-display text-xl sm:text-2xl font-bold text-[#F1F3F7]">
                Shop verified sellers or post what you need
              </h2>
              <p className="text-sm leading-relaxed text-[#A3ACBE]">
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

          <div className="rounded-lg border border-white/10 bg-[#121620] p-6 sm:p-8 flex flex-col justify-between gap-6">
            <div className="space-y-3">
              <div className="inline-flex items-center gap-2 text-xs font-medium text-[#D4AF37]">
                <Store className="h-4 w-4" />
                <span>For Merchants &amp; Online Store Owners</span>
              </div>
              <h2 className="font-display text-xl sm:text-2xl font-bold text-[#F1F3F7]">
                Accept Pi in WooCommerce or publish directly
              </h2>
              <p className="text-sm leading-relaxed text-[#A3ACBE]">
                Keep your existing WordPress store or custom checkout. Install the free plugin, create recurring subscription plans, send Quick Send invoices, and keep 2FA-protected control over your payouts.
              </p>
            </div>
            <div className="flex flex-wrap gap-3">
              <Button onClick={() => onNavigate('register')}>Create Merchant Account</Button>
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
            <h2 className="font-display text-lg font-semibold text-[#F1F3F7]">
              Live Platform Activity &amp; Safeguards
            </h2>
            <p className="text-xs text-[#7E8799]">
              Real database totals only — never padded or simulated.
            </p>
          </div>
          <button
            type="button"
            onClick={() => onNavigate('security')}
            className="inline-flex items-center gap-1.5 text-xs font-semibold text-[#D4AF37] hover:underline cursor-pointer"
          >
            <ShieldCheck className="h-4 w-4" />
            <span>Security &amp; Compliance Overview</span>
          </button>
        </div>

        <div className="grid grid-cols-2 gap-4 rounded-lg border border-white/10 bg-[#121620] p-5 sm:p-6 md:grid-cols-4">
          <div>
            <div className="text-xs text-[#9AA3B5]">Registered Merchants</div>
            <div className="mt-1 font-mono text-xl sm:text-2xl font-semibold text-[#F1F3F7] tabular-nums">
              {metrics ? formatInteger(metrics.merchantsRegistered) : '0'}
            </div>
          </div>
          <div>
            <div className="text-xs text-[#9AA3B5]">Connected Stores</div>
            <div className="mt-1 font-mono text-xl sm:text-2xl font-semibold text-[#F1F3F7] tabular-nums">
              {metrics ? formatInteger(metrics.connectedStores) : '0'}
            </div>
          </div>
          <div>
            <div className="text-xs text-[#9AA3B5]">Active Listings</div>
            <div className="mt-1 font-mono text-xl sm:text-2xl font-semibold text-[#F1F3F7] tabular-nums">
              {metrics ? formatInteger(metrics.activeListings) : '0'}
            </div>
          </div>
          <div>
            <div className="text-xs text-[#9AA3B5]">Verified Pi Settled</div>
            <div className="mt-1 font-mono text-xl sm:text-2xl font-semibold text-[#D4AF37] tabular-nums">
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
          <div key={item.step} className="rounded-lg border border-white/10 bg-[#121620] p-6 space-y-2.5">
            <div className="text-sm font-semibold text-[#D4AF37]">{item.step}</div>
            <p className="text-sm leading-relaxed text-[#A3ACBE]">{item.body}</p>
          </div>
        ))}
      </div>

      <div className="rounded-lg border border-white/10 bg-[#121620] p-6 sm:p-8 space-y-5">
        <h2 className="font-display text-xl font-semibold text-[#F1F3F7]">
          Settlement Modes &amp; Compliance Boundaries
        </h2>
        <div className="grid grid-cols-1 gap-6 md:grid-cols-2 text-sm text-[#A3ACBE]">
          <div className="space-y-2">
            <div className="font-semibold text-[#F1F3F7]">Direct Merchant App Mode (Default)</div>
            <p className="leading-relaxed">
              Merchants use their own Pi Developer App credentials on WooCommerce or custom storefronts. Buyer Pi settles straight into the merchant&apos;s wallet while TRADE CONNECT PI handles order verification, analytics, and invoices.
            </p>
          </div>
          <div className="space-y-2">
            <div className="font-semibold text-[#F1F3F7]">Facilitated Payouts (KYB-Gated)</div>
            <p className="leading-relaxed">
              Automated platform payouts (<span className="font-mono text-[#F1F3F7]">ENABLE_CUSTODIAL_A2U_PAYOUTS=false</span>) and high-value commercial settlements remain locked until full business KYB and compliance checks are approved.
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
  const [downloadStatus, setDownloadStatus] = useState('');
  const [downloading, setDownloading] = useState(false);
  const [imgFailed, setImgFailed] = useState(false);

  const handleDownloadPlugin = async () => {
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
          <div className="text-xs font-medium text-[#D4AF37]">WordPress 6.2+ · WooCommerce 8.0–9.4 · HPOS &amp; Blocks Ready</div>
          <h1 className="font-display text-3xl font-bold text-[#F1F3F7] sm:text-4xl [text-wrap:balance]">
            Accept Pi in your WooCommerce store in minutes
          </h1>
          <p className="text-sm leading-relaxed text-[#A3ACBE]">
            Upload the standalone WordPress plugin ZIP directly inside WordPress Admin with zero coding required. Works with both Classic Checkout and WooCommerce Checkout Blocks, High-Performance Order Storage (HPOS), and HMAC-signed webhooks.
          </p>
          <div className="flex flex-wrap gap-3 pt-1">
            <Button disabled={downloading} onClick={handleDownloadPlugin}>
              <Download className="h-4 w-4" />
              {downloading ? 'Checking Archive...' : 'Download WooCommerce Plugin ZIP'}
            </Button>
            <Button variant="secondary" onClick={() => onNavigate('merchant-dashboard', 'developers')}>
              Generate Store API Key
            </Button>
          </div>
          {downloadStatus && (
            <AlertBanner variant="warning" message={downloadStatus} onDismiss={() => setDownloadStatus('')} />
          )}
        </div>
        <div className="lg:col-span-5">
          <div className="h-full min-h-[220px] overflow-hidden rounded-lg border border-white/10 bg-[#121620]">
            {!imgFailed ? (
              <img
                src="/src/assets/images/woocommerce_integration_visual_1795186621869.jpg"
                alt="TRADE CONNECT PI WooCommerce payment gateway integration"
                referrerPolicy="no-referrer"
                onError={() => setImgFailed(true)}
                className="h-full w-full object-cover"
              />
            ) : (
              <div className="p-8 space-y-2">
                <div className="font-mono text-xs text-[#D4AF37]">integrations/woocommerce/</div>
                <div className="font-display text-lg font-semibold text-[#F1F3F7]">WooCommerce Payment Gateway</div>
                <p className="text-xs text-[#A3ACBE]">HPOS + Cart/Checkout Blocks + Signed Webhook Listener</p>
              </div>
            )}
          </div>
        </div>
      </div>

      <div className="grid grid-cols-1 gap-6 md:grid-cols-2">
        <div className="rounded-lg border border-white/10 bg-[#121620] p-6 space-y-3">
          <h2 className="font-display text-lg font-semibold text-[#F1F3F7]">5-Step WordPress Setup</h2>
          <ol className="list-decimal list-inside space-y-2 text-sm text-[#A3ACBE]">
            <li>Download <span className="font-mono text-[#F1F3F7]">PI-TRADE-CONNECT-WOOCOMMERCE-PLUGIN.zip</span>.</li>
            <li>In WordPress Admin, open Plugins &rarr; Add New &rarr; Upload Plugin and activate it.</li>
            <li>Open WooCommerce &rarr; Settings &rarr; Payments &rarr; TRADE CONNECT PI.</li>
            <li>Paste your API Base URL, Store ID, Merchant API Key, and Webhook Secret from your Merchant Portal.</li>
            <li>Enable Pi Testnet Sandbox mode and run a test order before going live.</li>
          </ol>
        </div>
        <div className="rounded-lg border border-white/10 bg-[#121620] p-6 space-y-3">
          <h2 className="font-display text-lg font-semibold text-[#F1F3F7]">Built-In Security Safeguards</h2>
          <ul className="space-y-2 text-sm text-[#A3ACBE]">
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
  const [copiedId, setCopiedId] = useState('');
  const [downloadStatus, setDownloadStatus] = useState('');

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
        <div className="rounded-lg border border-white/10 bg-[#121620] p-6 space-y-3">
          <div className="flex items-center justify-between gap-2">
            <h2 className="font-display text-base font-semibold text-[#F1F3F7]">1. Create Server-Verified External Order</h2>
            <button
              type="button"
              onClick={() => copyText('order', createOrderSnippet)}
              className="inline-flex min-h-[32px] items-center gap-1 rounded border border-white/15 px-2.5 py-1 text-[11px] text-[#A3ACBE] hover:text-white cursor-pointer"
            >
              {copiedId === 'order' ? <Check className="h-3 w-3 text-emerald-300" /> : <Copy className="h-3 w-3" />}
              {copiedId === 'order' ? 'Copied' : 'Copy'}
            </button>
          </div>
          <pre className="overflow-x-auto rounded-md bg-[#080A0E] p-4 font-mono text-xs text-[#D1D7E3]">
            {createOrderSnippet}
          </pre>
        </div>

        <div className="rounded-lg border border-white/10 bg-[#121620] p-6 space-y-3">
          <div className="flex items-center justify-between gap-2">
            <h2 className="font-display text-base font-semibold text-[#F1F3F7]">2. Verify Inbound Webhook Signature</h2>
            <button
              type="button"
              onClick={() => copyText('webhook', webhookSnippet)}
              className="inline-flex min-h-[32px] items-center gap-1 rounded border border-white/15 px-2.5 py-1 text-[11px] text-[#A3ACBE] hover:text-white cursor-pointer"
            >
              {copiedId === 'webhook' ? <Check className="h-3 w-3 text-emerald-300" /> : <Copy className="h-3 w-3" />}
              {copiedId === 'webhook' ? 'Copied' : 'Copy'}
            </button>
          </div>
          <pre className="overflow-x-auto rounded-md bg-[#080A0E] p-4 font-mono text-xs text-[#D1D7E3]">
            {webhookSnippet}
          </pre>
        </div>
      </div>

      <div className="rounded-lg border border-white/10 bg-[#121620] p-6 space-y-4">
        <h2 className="font-display text-lg font-semibold text-[#F1F3F7]">Core Versioned Endpoints</h2>
        <div className="overflow-x-auto">
          <table className="w-full text-left text-xs">
            <thead className="border-b border-white/10 text-[#9AA3B5]">
              <tr>
                <th className="py-2 pr-4">Method</th>
                <th className="py-2 pr-4">Path</th>
                <th className="py-2">Purpose</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-white/5 font-mono text-[#D1D7E3]">
              <tr><td className="py-2.5 pr-4 text-[#D4AF37]">GET</td><td className="py-2.5 pr-4 whitespace-nowrap">/api/v1/health</td><td className="py-2.5 font-sans text-[#A3ACBE]">Environment mode, database health, and compliance flags</td></tr>
              <tr><td className="py-2.5 pr-4 text-[#D4AF37]">POST</td><td className="py-2.5 pr-4 whitespace-nowrap">/api/v1/commerce/orders</td><td className="py-2.5 font-sans text-[#A3ACBE]">Server-authoritative order creation &amp; fee calculation</td></tr>
              <tr><td className="py-2.5 pr-4 text-[#D4AF37]">POST</td><td className="py-2.5 pr-4 whitespace-nowrap">/api/v1/payments/create</td><td className="py-2.5 font-sans text-[#A3ACBE]">Bind Pi payment ID with idempotency &amp; risk evaluation</td></tr>
              <tr><td className="py-2.5 pr-4 text-[#D4AF37]">POST</td><td className="py-2.5 pr-4 whitespace-nowrap">/api/v1/payments/approve</td><td className="py-2.5 font-sans text-[#A3ACBE]">Calls Pi Platform API /v2/payments/:id/approve</td></tr>
              <tr><td className="py-2.5 pr-4 text-[#D4AF37]">POST</td><td className="py-2.5 pr-4 whitespace-nowrap">/api/v1/payments/complete</td><td className="py-2.5 font-sans text-[#A3ACBE]">Verifies txid via Pi Platform API &amp; settles ledger</td></tr>
            </tbody>
          </table>
        </div>
      </div>

      <div className="rounded-lg border border-white/10 bg-[#121620] p-6 space-y-3">
        <div className="flex flex-col sm:flex-row items-start sm:items-center justify-between gap-4">
          <div>
            <div className="text-sm font-semibold text-[#F1F3F7]">Complete Source &amp; Documentation Package</div>
            <div className="text-xs text-[#A3ACBE]">Includes JS SDK, PHP SDK, WooCommerce Plugin, migrations, tests, and full docs.</div>
          </div>
          <Button variant="secondary" onClick={handleDownloadComplete}>
            <Download className="h-4 w-4" />
            Download Complete Archive ZIP
          </Button>
        </div>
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
  const [calcRateBps, setCalcRateBps] = useState(100);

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

  const parsedNum = Number(calcAmount);
  const validAmount = Number.isFinite(parsedNum) && parsedNum > 0 ? parsedNum : 0;
  const feeEst = Math.round(validAmount * (calcRateBps / 10000) * 1e7) / 1e7;
  const netEst = Math.max(0, Math.round((validAmount - feeEst) * 1e7) / 1e7);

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
            <div key={idx} className="rounded-lg border border-white/10 bg-[#121620] p-6 space-y-3 animate-pulse">
              <div className="h-3 w-20 rounded bg-white/10" />
              <div className="h-6 w-32 rounded bg-white/10" />
              <div className="h-8 w-24 rounded bg-white/10" />
            </div>
          ))}
        </div>
      ) : plans.length === 0 ? (
        <div className="rounded-lg border border-white/10 bg-[#121620] p-6 space-y-2 text-xs text-[#A3ACBE]">
          <div className="font-semibold text-[#F1F3F7]">Standard Schedule Reference</div>
          <p>
            FREE (1.50%), STARTER (1.00%), PROFESSIONAL (0.75%), and ENTERPRISE (0.50%). Merchants can select or change their active plan tier directly inside Merchant Portal &rarr; Verification &amp; Security.
          </p>
        </div>
      ) : (
        <div className="grid grid-cols-1 gap-6 md:grid-cols-2 lg:grid-cols-4">
          {plans.map((p) => (
            <div key={p.planTier} className="flex flex-col justify-between rounded-lg border border-white/10 bg-[#121620] p-6 space-y-6">
              <div className="space-y-3">
                <div className="text-xs text-[#9AA3B5]">{p.audience}</div>
                <div className="font-display text-lg font-semibold text-[#F1F3F7]">{p.name}</div>
                <div className="font-mono text-2xl font-bold text-[#D4AF37] tabular-nums">
                  {p.monthlyFeeUsdCents === 0 ? '$0 / mo' : `$${(p.monthlyFeeUsdCents / 100).toFixed(0)} / mo`}
                </div>
                <div className="text-xs font-mono text-[#D1D7E3] tabular-nums">
                  {(p.feePercentageBps / 100).toFixed(2)}% service fee · Min {(p.minFeeStroops / 1e7).toFixed(3)} Pi
                </div>
                <ul className="space-y-2 pt-2 text-xs text-[#A3ACBE]">
                  {asArray<string>(p.features).map((f) => (
                    <li key={f} className="flex items-start gap-2">
                      <Check className="h-3.5 w-3.5 text-[#D4AF37] shrink-0 mt-0.5" />
                      <span>{f}</span>
                    </li>
                  ))}
                </ul>
              </div>
              <Button variant="secondary" className="w-full" onClick={() => onNavigate('register')}>
                Start with {p.planTier}
              </Button>
            </div>
          ))}
        </div>
      )}

      {/* Interactive Fee Estimator */}
      <div className="rounded-lg border border-white/10 bg-[#121620] p-6 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="font-display text-lg font-semibold text-[#F1F3F7]">Fee &amp; Seller Payout Calculator</h2>
          <StatusText tone="gold">Exact Stroop Precision</StatusText>
        </div>
        <div className="grid grid-cols-1 gap-4 md:grid-cols-4">
          <label className="space-y-1 text-xs text-[#A3ACBE]">
            <span>Order Amount (Pi)</span>
            <input
              type="number"
              min="0.01"
              step="0.01"
              value={calcAmount}
              onChange={(e) => setCalcAmount(e.target.value)}
              className="w-full min-h-[44px] rounded-md border border-white/15 bg-[#0B0D12] px-3 py-2 font-mono text-sm text-[#F1F3F7]"
            />
          </label>
          <label className="space-y-1 text-xs text-[#A3ACBE]">
            <span>Merchant Plan Tier</span>
            <select
              value={calcRateBps}
              onChange={(e) => setCalcRateBps(Number(e.target.value))}
              className="w-full min-h-[44px] rounded-md border border-white/15 bg-[#0B0D12] px-3 py-2 text-sm text-[#F1F3F7]"
            >
              <option value={150}>FREE (1.50%)</option>
              <option value={100}>STARTER (1.00%)</option>
              <option value={75}>PROFESSIONAL (0.75%)</option>
              <option value={50}>ENTERPRISE (0.50%)</option>
            </select>
          </label>
          <div className="rounded-md border border-white/10 bg-[#0B0D12] p-3">
            <div className="text-xs text-[#9AA3B5]">Estimated Platform Fee</div>
            <div className="font-mono text-lg font-semibold text-[#D4AF37] tabular-nums">{formatPi(feeEst, 4)}</div>
          </div>
          <div className="rounded-md border border-white/10 bg-[#0B0D12] p-3">
            <div className="text-xs text-[#9AA3B5]">Seller Allocation</div>
            <div className="font-mono text-lg font-semibold text-[#F1F3F7] tabular-nums">{formatPi(netEst, 4)}</div>
          </div>
        </div>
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
          <div className="inline-flex items-center gap-2 text-xs font-mono text-emerald-300">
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
              'Passwords hashed with salted scrypt so plain credentials are never stored.',
              'HttpOnly authentication cookies paired with CSRF protection on account actions.',
              'Mandatory TOTP Two-Factor Authentication for all merchant dashboards.',
              'Optional TouchID, FaceID, or hardware passkey confirmation for orders of 100 Pi or more.',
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
          <div key={block.title} className="rounded-lg border border-white/10 bg-[#121620] p-6 space-y-3">
            <div className="flex items-center gap-2 text-sm font-semibold text-[#F1F3F7]">
              <Lock className="h-4 w-4 text-[#D4AF37]" />
              {block.title}
            </div>
            <ul className="space-y-2 text-xs leading-relaxed text-[#A3ACBE]">
              {block.items.map((i) => <li key={i}>{i}</li>)}
            </ul>
          </div>
        ))}
      </div>
    </div>
  );
}

export function HelpCenterPage({ onNavigate }: { onNavigate: (p: PageRoute, subTab?: string) => void }) {
  const [query, setQuery] = useState('');
  const faqs = [
    {
      q: 'How do I test purchases or store checkouts safely before Mainnet?',
      a: 'Keep Pi Network mode in Testnet Sandbox (or Testnet Live using your Pi Developer Testnet Server API Key). You can walk through full order creation, payment approval, and receipt generation without transferring real Mainnet Pi.',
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
    {
      q: 'Why do Merchant accounts require Two-Factor Authentication (2FA)?',
      a: 'Merchants manage store API keys, webhook secrets, product catalogs, and buyer order records. Requiring TOTP 2FA on first sign-in protects your store from unauthorized access.',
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
        placeholder="Search Testnet, WooCommerce setup, orders, refunds, or 2FA..."
        aria-label="Search help topics"
        className="w-full min-h-[44px] rounded-md border border-white/15 bg-[#121620] px-4 py-2.5 text-sm text-[#F1F3F7]"
      />

      {filtered.length === 0 ? (
        <div className="rounded-lg border border-white/10 bg-[#121620] p-6 text-xs text-[#9AA3B5]">
          No help topics matched &ldquo;{query}&rdquo;. Clear the search box or send us a question via Contact Support.
        </div>
      ) : (
        <div className="space-y-4">
          {filtered.map((item) => (
            <div key={item.q} className="rounded-lg border border-white/10 bg-[#121620] p-6 space-y-2">
              <h2 className="text-sm font-semibold text-[#F1F3F7]">{item.q}</h2>
              <p className="text-sm leading-relaxed text-[#A3ACBE]">{item.a}</p>
            </div>
          ))}
        </div>
      )}

      <div className="pt-2 flex flex-wrap gap-4">
        <button
          type="button"
          onClick={() => onNavigate('contact')}
          className="inline-flex items-center gap-2 text-xs font-semibold text-[#D4AF37] hover:underline cursor-pointer"
        >
          Need direct integration support? Contact our team
          <ExternalLink className="h-3.5 w-3.5" />
        </button>
      </div>
    </div>
  );
}

export function LegalPage({
  mode,
  onNavigate,
}: {
  mode: 'privacy' | 'terms';
  onNavigate?: (p: PageRoute, subTab?: string) => void;
}) {
  return (
    <div className="mx-auto max-w-4xl space-y-6 px-4 sm:px-6 py-10 sm:py-14">
      <PageHeader
        eyebrow="Platform Governance"
        title={mode === 'privacy' ? 'Privacy Policy' : 'Terms of Service'}
        breadcrumbs={[
          { label: 'Home', page: 'home' },
          { label: mode === 'privacy' ? 'Privacy Policy' : 'Terms of Service' },
        ]}
        onNavigate={onNavigate}
      />
      {mode === 'privacy' ? (
        <div className="rounded-lg border border-white/10 bg-[#121620] p-6 sm:p-8 space-y-4 text-sm leading-relaxed text-[#A3ACBE]">
          <p>TRADE CONNECT PI collects only the account, business, and order details required to authenticate users, verify KYB status, process authorized Pi payment lifecycles, and prevent fraud.</p>
          <p>We never ask for, process, or store Pioneer wallet passphrases or private keys. Passwords are protected using salted scrypt hashing, and merchant API keys are stored only as cryptographic hashes.</p>
          <p>Audit trails and verified transaction logs are retained for reconciliation, buyer dispute resolution, and regulatory compliance.</p>
        </div>
      ) : (
        <div className="rounded-lg border border-white/10 bg-[#121620] p-6 sm:p-8 space-y-4 text-sm leading-relaxed text-[#A3ACBE]">
          <p>TRADE CONNECT PI provides Pi commerce payment verification and buyer–seller matching infrastructure. We do not guarantee sales volume, buyer traffic, or Pi token market value.</p>
          <p>Merchants must follow all applicable regional laws, storefront platform terms (such as WooCommerce terms), and official Pi Network Developer rules.</p>
          <p>Refunds and disputes are reviewed based on verifiable payment completion and merchant fulfillment records. Custodial automated payouts stay disabled unless explicitly authorized via verified KYB.</p>
        </div>
      )}
    </div>
  );
}

export function ContactSupportPage({ onNavigate }: { onNavigate?: (p: PageRoute, subTab?: string) => void }) {
  const [submitted, setSubmitted] = useState(false);
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [topic, setTopic] = useState('WooCommerce Integration');
  const [message, setMessage] = useState('');
  const [formError, setFormError] = useState('');

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    setFormError('');
    if (!name.trim() || !email.includes('@') || message.trim().length < 10) {
      setFormError('Enter your full name, a valid email address, and at least 10 characters describing how we can help.');
      return;
    }
    setSubmitted(true);
  };

  return (
    <div className="mx-auto max-w-3xl space-y-8 px-4 sm:px-6 py-10 sm:py-14">
      <PageHeader
        eyebrow="Merchant & Buyer Support"
        title="Contact & Integration Support"
        subtitle="Ask about WooCommerce installation, custom API integration, KYB verification, or account assistance. For active order disputes, sign in and file evidence directly in My Orders."
        breadcrumbs={[
          { label: 'Home', page: 'home' },
          { label: 'Contact' },
        ]}
        onNavigate={onNavigate}
      />

      {formError && <AlertBanner variant="error" message={formError} />}

      {submitted ? (
        <div className="rounded-lg border border-emerald-500/30 bg-emerald-500/10 p-6 space-y-3 text-sm text-emerald-200">
          <div>
            Support intake summary prepared for <span className="font-mono">{email}</span> regarding{' '}
            <span className="font-semibold">{topic}</span>. For dispute resolution linked directly to a verified transaction ID, sign in and submit evidence inside My Orders &amp; Receipts.
          </div>
          <Button
            type="button"
            variant="secondary"
            onClick={() => {
              setSubmitted(false);
              setMessage('');
            }}
          >
            Submit Another Question
          </Button>
        </div>
      ) : (
        <form onSubmit={handleSubmit} className="rounded-lg border border-white/10 bg-[#121620] p-6 space-y-4">
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <label className="space-y-1.5 text-xs text-[#A3ACBE]">
              <span>Full Name</span>
              <input required value={name} onChange={(e) => setName(e.target.value)} className="w-full min-h-[44px] rounded-md border border-white/15 bg-[#0B0D12] px-3 py-2 text-sm text-[#F1F3F7]" />
            </label>
            <label className="space-y-1.5 text-xs text-[#A3ACBE]">
              <span>Email Address</span>
              <input required type="email" value={email} onChange={(e) => setEmail(e.target.value)} className="w-full min-h-[44px] rounded-md border border-white/15 bg-[#0B0D12] px-3 py-2 text-sm text-[#F1F3F7]" />
            </label>
          </div>
          <label className="block space-y-1.5 text-xs text-[#A3ACBE]">
            <span>Topic</span>
            <select value={topic} onChange={(e) => setTopic(e.target.value)} className="w-full min-h-[44px] rounded-md border border-white/15 bg-[#0B0D12] px-3 py-2 text-sm text-[#F1F3F7]">
              <option>WooCommerce Integration</option>
              <option>API &amp; SDK Credentials</option>
              <option>Merchant KYB &amp; Mainnet Readiness</option>
              <option>Order Dispute Escalation</option>
            </select>
          </label>
          <label className="block space-y-1.5 text-xs text-[#A3ACBE]">
            <span>How can we help? (min 10 characters)</span>
            <textarea required minLength={10} rows={4} value={message} onChange={(e) => setMessage(e.target.value)} className="w-full rounded-md border border-white/15 bg-[#0B0D12] px-3 py-2 text-sm text-[#F1F3F7]" />
          </label>
          <Button type="submit">Submit Support Request</Button>
        </form>
      )}
    </div>
  );
}
