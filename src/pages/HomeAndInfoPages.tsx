import { useCallback, useEffect, useState } from 'react';
import {
  ArrowRight,
  Check,
  Copy,
  Download,
  ExternalLink,
  Lock,
  ShieldCheck,
} from 'lucide-react';
import { apiRequest, asArray, triggerVerifiedDownload, type PageRoute } from '../lib/api';
import { AlertBanner, PageHeader, StatusText } from '../components/ui';

interface PublicMetrics {
  merchantsRegistered: number;
  merchantsVerified: number;
  connectedStores: number;
  activeListings: number;
  completedTransactions: number;
  completedVolumePi: string;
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
  const [health, setHealth] = useState<{ piNetworkMode: string; highValuePaymentsEnabled: boolean } | null>(null);
  const [apiNotice, setApiNotice] = useState('');
  const [heroImgFailed, setHeroImgFailed] = useState(false);

  const loadHomeData = useCallback(async () => {
    setApiNotice('');
    try {
      const [m, h] = await Promise.all([
        apiRequest<PublicMetrics>('/api/v1/commerce/public-metrics'),
        apiRequest<{ piNetworkMode: string; highValuePaymentsEnabled: boolean }>('/api/v1/health'),
      ]);
      setMetrics(m);
      setHealth(h);
    } catch (err) {
      setApiNotice((err as Error).message || 'Live telemetry unavailable.');
    }
  }, []);

  useEffect(() => {
    void loadHomeData();
  }, [loadHomeData]);

  return (
    <div className="space-y-20 sm:space-y-24 pb-20 sm:pb-24">
      {/* Hero Section */}
      <section className="border-b border-white/10 bg-[#0B0D12]">
        <div className="mx-auto grid max-w-7xl grid-cols-1 items-stretch gap-10 lg:gap-12 px-4 sm:px-6 py-12 sm:py-16 lg:grid-cols-12 lg:py-24">
          <div className="flex flex-col justify-center space-y-6 lg:col-span-6">
            <div className="text-xs font-medium text-[#D4AF37]">
              Global Commerce Infrastructure · Pi Network Platform v2 · WooCommerce &amp; REST SDK
            </div>
            <h1 className="font-display text-3xl sm:text-4xl lg:text-5xl font-bold tracking-tight text-[#F1F3F7] [text-wrap:balance]">
              Connect existing stores and merchants to verified Pi payments
            </h1>
            <p className="max-w-xl text-sm sm:text-base leading-relaxed text-[#A3ACBE]">
              PI TRADE CONNECT equips WooCommerce storefronts, B2B suppliers, and independent merchants with server-approved Pi Network checkout, exact decimal ledger accounting, and genuine buyer–seller matching—without building an isolated audience from zero.
            </p>
            <div className="flex flex-wrap items-center gap-3 sm:gap-4 pt-2">
              <button
                type="button"
                onClick={() => onNavigate('woocommerce')}
                className="inline-flex min-h-[44px] items-center gap-2 rounded-md bg-[#D4AF37] px-5 py-3 text-sm font-semibold text-[#0B0D12] hover:bg-[#E5C158] transition-colors cursor-pointer"
              >
                Install WooCommerce Gateway
                <ArrowRight className="h-4 w-4" />
              </button>
              <button
                type="button"
                onClick={() => onNavigate('explore')}
                className="inline-flex min-h-[44px] items-center gap-2 rounded-md border border-white/15 bg-[#121620] px-5 py-3 text-sm font-medium text-[#F1F3F7] hover:border-[#D4AF37]/60 transition-colors cursor-pointer"
              >
                Explore Ecosystems
              </button>
              <button
                type="button"
                onClick={() => onNavigate('listings', 'catalog')}
                className="inline-flex min-h-[44px] items-center gap-1.5 px-2 py-2 text-xs font-semibold text-[#D4AF37] hover:underline cursor-pointer"
              >
                Live Catalog &rarr;
              </button>
            </div>
            <div className="pt-2 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-[#7E8799]">
              <span>
                Active Environment:{' '}
                <span className="font-mono text-[#D1D7E3]">{health?.piNetworkMode || 'testnet_sandbox'}</span>
              </span>
              <span aria-hidden="true">·</span>
              <span>
                High-Value Gate:{' '}
                <span className="font-mono text-[#D1D7E3]">
                  {health?.highValuePaymentsEnabled ? 'Enabled (KYB)' : 'Disabled until KYB & Mainnet approval'}
                </span>
              </span>
            </div>
          </div>

          <div className="lg:col-span-6 flex items-stretch">
            <div className="relative w-full overflow-hidden rounded-lg border border-white/10 bg-[#121620] min-h-[260px] sm:min-h-[320px]">
              {!heroImgFailed ? (
                <img
                  src="/src/assets/images/hero_commerce_network_1795186621856.jpg"
                  alt="PI TRADE CONNECT modular institutional payment settlement blocks"
                  referrerPolicy="no-referrer"
                  onError={() => setHeroImgFailed(true)}
                  className="h-full w-full object-cover"
                />
              ) : (
                <div className="flex h-full min-h-[260px] flex-col justify-center p-8 space-y-3 bg-[#121620]">
                  <div className="font-mono text-xs text-[#D4AF37]">PI PLATFORM API V2 ARCHITECTURE</div>
                  <div className="font-display text-xl font-semibold text-[#F1F3F7]">
                    Server-Verified Three-Phase Settlement
                  </div>
                  <p className="text-xs leading-relaxed text-[#A3ACBE]">
                    Order Creation &rarr; Server Approve &rarr; Blockchain Confirm &rarr; Signed Storefront Webhook
                  </p>
                </div>
              )}
              <div className="pointer-events-none absolute inset-0 bg-gradient-to-t from-[#0B0D12]/80 via-transparent to-transparent" />
            </div>
          </div>
        </div>
      </section>

      {/* Live Database Ledger Strip (100% genuine database counts, zero fabrication) */}
      <section className="mx-auto max-w-7xl px-4 sm:px-6 space-y-4">
        {apiNotice && (
          <AlertBanner variant="warning" message={apiNotice} onRetry={() => void loadHomeData()} />
        )}
        <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-[#7E8799]">
          <span>Live Network Registry Counts (Queried from Relational Ledger)</span>
          <span className="font-mono">1 Pi = 10,000,000 stroops</span>
        </div>
        <div className="grid grid-cols-2 gap-4 border border-white/10 bg-[#121620] p-5 sm:p-6 rounded-lg md:grid-cols-4">
          <div>
            <div className="text-xs text-[#9AA3B5]">Registered Merchants</div>
            <div className="mt-1 font-mono text-xl sm:text-2xl font-semibold text-[#F1F3F7] tabular-nums">
              {metrics ? metrics.merchantsRegistered : '0'}
            </div>
          </div>
          <div>
            <div className="text-xs text-[#9AA3B5]">Connected Stores</div>
            <div className="mt-1 font-mono text-xl sm:text-2xl font-semibold text-[#F1F3F7] tabular-nums">
              {metrics ? metrics.connectedStores : '0'}
            </div>
          </div>
          <div>
            <div className="text-xs text-[#9AA3B5]">Active Catalog Listings</div>
            <div className="mt-1 font-mono text-xl sm:text-2xl font-semibold text-[#F1F3F7] tabular-nums">
              {metrics ? metrics.activeListings : '0'}
            </div>
          </div>
          <div>
            <div className="text-xs text-[#9AA3B5]">Verified Completed Volume</div>
            <div className="mt-1 font-mono text-xl sm:text-2xl font-semibold text-[#D4AF37] tabular-nums">
              {metrics ? `${metrics.completedVolumePi} Pi` : '0 Pi'}
            </div>
          </div>
        </div>
      </section>

      {/* Core Capabilities */}
      <section className="mx-auto max-w-7xl px-4 sm:px-6">
        <div className="max-w-2xl space-y-3">
          <h2 className="font-display text-2xl sm:text-3xl font-bold tracking-tight text-[#F1F3F7] [text-wrap:balance]">
            Built for existing commerce ecosystems, not isolated hype
          </h2>
          <p className="text-sm leading-relaxed text-[#A3ACBE]">
            Merchants keep their established storefronts, customer relationships, and fulfillment workflows while adding transparent Pi checkout backed by server-side blockchain verification.
          </p>
        </div>

        <div className="mt-10 grid grid-cols-1 gap-6 md:grid-cols-12">
          <div className="md:col-span-7 rounded-lg border border-white/10 bg-[#121620] p-6 sm:p-7 space-y-4">
            <div className="text-xs font-medium text-[#D4AF37]">01 · WooCommerce &amp; Storefront Connectors</div>
            <h3 className="font-display text-xl font-semibold text-[#F1F3F7]">
              Installable WordPress gateway with HPOS &amp; Checkout Blocks support
            </h3>
            <p className="text-sm leading-relaxed text-[#A3ACBE]">
              Drop-in WordPress plugin architecture featuring admin credential configuration, server-verified order creation, HMAC-SHA256 webhooks with replay protection, and automated WooCommerce order status synchronization—zero source code edits required.
            </p>
            <button
              type="button"
              onClick={() => onNavigate('woocommerce')}
              className="inline-flex items-center gap-2 text-xs font-semibold text-[#D4AF37] hover:underline cursor-pointer"
            >
              View WooCommerce Setup &amp; Download Plugin
              <ArrowRight className="h-3.5 w-3.5" />
            </button>
          </div>

          <div className="md:col-span-5 rounded-lg border border-white/10 bg-[#121620] p-6 sm:p-7 space-y-4">
            <div className="text-xs font-medium text-[#A78BFA]">02 · Server-Verified Pi Lifecycle</div>
            <h3 className="font-display text-xl font-semibold text-[#F1F3F7]">
              Three-phase payment integrity
            </h3>
            <p className="text-sm leading-relaxed text-[#A3ACBE]">
              Frontend callbacks never mark an order paid. Every payment moves strictly from <span className="font-mono text-[#F1F3F7]">PENDING</span> to server <span className="font-mono text-[#F1F3F7]">APPROVED</span> and <span className="font-mono text-[#F1F3F7]">COMPLETED</span> via Pi Platform API v2 with duplicate <span className="font-mono text-[#F1F3F7]">txid</span> and amount tampering protection.
            </p>
          </div>

          <div className="md:col-span-5 rounded-lg border border-white/10 bg-[#121620] p-6 sm:p-7 space-y-4">
            <div className="text-xs font-medium text-[#A78BFA]">03 · Genuine Buyer–Seller Matching</div>
            <h3 className="font-display text-xl font-semibold text-[#F1F3F7]">
              Verified catalog &amp; purchase request engine
            </h3>
            <p className="text-sm leading-relaxed text-[#A3ACBE]">
              Connects buyer purchase requests with real merchant inventory based on category, target budget, delivery region, and KYB status. Never fabricates listings, reviews, or demand.
            </p>
            <button
              type="button"
              onClick={() => onNavigate('listings', 'matching')}
              className="inline-flex items-center gap-2 text-xs font-semibold text-[#D4AF37] hover:underline cursor-pointer"
            >
              Open Matching Engine
              <ArrowRight className="h-3.5 w-3.5" />
            </button>
          </div>

          <div className="md:col-span-7 rounded-lg border border-white/10 bg-[#121620] p-6 sm:p-7 space-y-4">
            <div className="text-xs font-medium text-[#D4AF37]">04 · Decimal-Safe Commission &amp; Risk Governance</div>
            <h3 className="font-display text-xl font-semibold text-[#F1F3F7]">
              Integer stroops storage &amp; compliant settlement boundaries
            </h3>
            <p className="text-sm leading-relaxed text-[#A3ACBE]">
              All financial figures are stored as 64-bit integer stroops and calculated with arbitrary-precision decimals. Custodial App-to-User (A2U) payouts and high-value transactions remain gated behind verified Pi KYB and regulatory authorization.
            </p>
            <button
              type="button"
              onClick={() => onNavigate('security')}
              className="inline-flex items-center gap-2 text-xs font-semibold text-[#D4AF37] hover:underline cursor-pointer"
            >
              Inspect Security Architecture
              <ArrowRight className="h-3.5 w-3.5" />
            </button>
          </div>
        </div>
      </section>
    </div>
  );
}

export function HowItWorksPage({ onNavigate }: { onNavigate: (p: PageRoute, subTab?: string) => void }) {
  return (
    <div className="mx-auto max-w-5xl space-y-12 px-4 sm:px-6 py-12 sm:py-16">
      <PageHeader
        eyebrow="Payment Architecture & Pi Feasibility"
        title="How PI TRADE CONNECT verifies and settles Pi commerce"
        subtitle="Official Pi Network Platform API v2 separates User-to-App (U2A) payments from App-to-User (A2U) payouts and does not provide native multi-recipient split payments or built-in escrow smart contracts. PI TRADE CONNECT is architected around those verified constraints."
        breadcrumbs={[
          { label: 'Home', page: 'home' },
          { label: 'How It Works' },
        ]}
        onNavigate={onNavigate}
      />

      <div className="grid grid-cols-1 gap-6 md:grid-cols-3">
        {[
          {
            step: '01 · Server Order & Risk Check',
            body: 'Storefront or buyer checkout creates an order on our backend. Prices, discounts, and fees are recalculated strictly in integer stroops on the server, and velocity/high-value compliance gates are evaluated.',
          },
          {
            step: '02 · Pi SDK U2A Authorization',
            body: 'Inside the Pi Browser, Pi.createPayment triggers onReadyForServerApproval. Our backend calls POST /v2/payments/{id}/approve with the confidential Server API Key before the Pioneer signs.',
          },
          {
            step: '03 · Blockchain Completion & Webhook',
            body: 'After blockchain submission, onReadyForServerCompletion sends the txid to our backend, which verifies POST /v2/payments/{id}/complete, writes immutable commission/ledger entries, and dispatches an HMAC-SHA256 webhook.',
          },
        ].map((item) => (
          <div key={item.step} className="rounded-lg border border-white/10 bg-[#121620] p-6 space-y-3">
            <div className="text-sm font-semibold text-[#D4AF37]">{item.step}</div>
            <p className="text-sm leading-relaxed text-[#A3ACBE]">{item.body}</p>
          </div>
        ))}
      </div>

      <div className="rounded-lg border border-white/10 bg-[#121620] p-6 sm:p-8 space-y-5">
        <h2 className="font-display text-xl font-semibold text-[#F1F3F7]">
          Compliant Settlement Modes (Pi Feasibility Disclosure)
        </h2>
        <div className="grid grid-cols-1 gap-6 md:grid-cols-2 text-sm text-[#A3ACBE]">
          <div className="space-y-2">
            <div className="font-semibold text-[#F1F3F7]">Mode A: Direct Merchant-Owned App (Default)</div>
            <p className="leading-relaxed">
              Merchants connect their own Pi Developer Portal App credentials to their WooCommerce or custom store. Customer Pi flows directly into the merchant&apos;s own Pi Application Wallet, eliminating unapproved third-party custody while PI TRADE CONNECT handles orchestration, verification, analytics, and SaaS billing.
            </p>
          </div>
          <div className="space-y-2">
            <div className="font-semibold text-[#F1F3F7]">Mode B: Facilitated A2U Payouts (KYB-Gated)</div>
            <p className="leading-relaxed">
              Automated App-to-User (A2U) disbursements and split payouts remain disabled (<span className="font-mono text-[#F1F3F7]">ENABLE_CUSTODIAL_A2U_PAYOUTS=false</span>) until the operator completes Pi Network Business KYB, Mainnet App Approval, and applicable money-transmission compliance.
            </p>
          </div>
        </div>
        <div className="flex flex-wrap gap-3 pt-2">
          <button
            type="button"
            onClick={() => onNavigate('register')}
            className="min-h-[44px] rounded-md bg-[#D4AF37] px-5 py-2.5 text-xs font-semibold text-[#0B0D12] hover:bg-[#E5C158] cursor-pointer"
          >
            Register a Merchant Account
          </button>
          <button
            type="button"
            onClick={() => onNavigate('explore')}
            className="min-h-[44px] rounded-md border border-white/15 bg-[#0B0D12] px-5 py-2.5 text-xs font-medium text-[#F1F3F7] hover:border-white/30 cursor-pointer"
          >
            Explore Connectors
          </button>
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
    <div className="mx-auto max-w-6xl space-y-12 px-4 sm:px-6 py-12 sm:py-16">
      <div className="grid grid-cols-1 items-stretch gap-10 lg:grid-cols-12">
        <div className="space-y-5 lg:col-span-7 flex flex-col justify-center">
          <div className="text-xs font-medium text-[#D4AF37]">WordPress 6.2+ · WooCommerce 8.0–9.4 · HPOS &amp; Blocks Ready</div>
          <h1 className="font-display text-3xl font-bold text-[#F1F3F7] sm:text-4xl [text-wrap:balance]">
            PI TRADE CONNECT for WooCommerce
          </h1>
          <p className="text-sm leading-relaxed text-[#A3ACBE]">
            Install the standalone WordPress payment gateway ZIP directly from WordPress Admin without modifying a single line of PHP or JavaScript. Supports Classic Checkout, WooCommerce Cart/Checkout Blocks, High-Performance Order Storage (HPOS), multisite cleanup, and HMAC-signed webhooks.
          </p>
          <div className="flex flex-wrap gap-3 pt-2">
            <button
              type="button"
              disabled={downloading}
              onClick={handleDownloadPlugin}
              className="inline-flex min-h-[44px] items-center gap-2 rounded-md bg-[#D4AF37] px-5 py-3 text-xs font-semibold text-[#0B0D12] hover:bg-[#E5C158] disabled:opacity-50 cursor-pointer"
            >
              <Download className="h-4 w-4" />
              {downloading ? 'Checking Archive...' : 'Download WooCommerce Plugin ZIP'}
            </button>
            <button
              type="button"
              onClick={() => onNavigate('merchant-dashboard')}
              className="inline-flex min-h-[44px] items-center gap-2 rounded-md border border-white/15 bg-[#121620] px-5 py-3 text-xs font-medium text-[#F1F3F7] hover:border-white/30 cursor-pointer"
            >
              Generate Store API Key
            </button>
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
                alt="PI TRADE CONNECT WooCommerce gateway hardware bridge representation"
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
          <h2 className="font-display text-lg font-semibold text-[#F1F3F7]">Installation Steps</h2>
          <ol className="list-decimal list-inside space-y-2 text-sm text-[#A3ACBE]">
            <li>Download <span className="font-mono text-[#F1F3F7]">PI-TRADE-CONNECT-WOOCOMMERCE-PLUGIN.zip</span>.</li>
            <li>In WordPress Admin, open Plugins &rarr; Add New &rarr; Upload Plugin and activate.</li>
            <li>Open WooCommerce &rarr; Settings &rarr; Payments &rarr; PI TRADE CONNECT.</li>
            <li>Paste your API Base URL, Store ID, Merchant API Key, and Webhook Secret.</li>
            <li>Enable Pi Testnet Sandbox mode and verify an end-to-end checkout before Mainnet.</li>
          </ol>
        </div>
        <div className="rounded-lg border border-white/10 bg-[#121620] p-6 space-y-3">
          <h2 className="font-display text-lg font-semibold text-[#F1F3F7]">Included Security Safeguards</h2>
          <ul className="space-y-2 text-sm text-[#A3ACBE]">
            <li>Nonces (<span className="font-mono text-[#D1D7E3]">wp_create_nonce</span>) and WordPress sanitization on all AJAX endpoints.</li>
            <li>HMAC-SHA256 webhook verification with 300-second timestamp replay window.</li>
            <li>Secret-redacted <span className="font-mono text-[#D1D7E3]">WC_Logger</span> output—API keys are never written to disk logs.</li>
            <li>Orders transition to Paid (<span className="font-mono text-[#D1D7E3]">payment_complete($txid)</span>) only after backend <span className="font-mono text-[#D1D7E3]">/complete</span>.</li>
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
    <div className="mx-auto max-w-6xl space-y-10 px-4 sm:px-6 py-12 sm:py-16">
      <PageHeader
        eyebrow="REST API v1 · JavaScript SDK · PHP 8.1+ SDK"
        title="Developer Integration Reference"
        subtitle="Integrate custom e-commerce websites, booking systems, or B2B procurement platforms using versioned REST endpoints and HMAC-signed webhooks."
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
              className="inline-flex items-center gap-1 rounded border border-white/15 px-2.5 py-1 text-[11px] text-[#A3ACBE] hover:text-white cursor-pointer"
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
              className="inline-flex items-center gap-1 rounded border border-white/15 px-2.5 py-1 text-[11px] text-[#A3ACBE] hover:text-white cursor-pointer"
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
          <button
            type="button"
            onClick={handleDownloadComplete}
            className="inline-flex min-h-[44px] items-center gap-2 rounded-md border border-[#D4AF37]/50 bg-[#D4AF37]/10 px-4 py-2 text-xs font-semibold text-[#D4AF37] hover:bg-[#D4AF37] hover:text-[#0B0D12] cursor-pointer"
          >
            <Download className="h-4 w-4" />
            Download Complete Archive ZIP
          </button>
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
      setLoadError((err as Error).message || 'Unable to load merchant plan schedules from API.');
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
    <div className="mx-auto max-w-7xl space-y-12 px-4 sm:px-6 py-12 sm:py-16">
      <PageHeader
        eyebrow="Transparent Revenue Model · Microtransaction Viable"
        title="Merchant Plans & Service Fees"
        subtitle="Illustrative Testnet & platform schedules below. No flat per-transaction penalty that breaks small Pi purchases; exact fee disclosures appear before every buyer checkout."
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
          <div className="font-semibold text-[#F1F3F7]">Standard Schedule Reference (Offline Fallback)</div>
          <p>
            FREE (1.50%), STARTER (1.00%), PROFESSIONAL (0.75%), and ENTERPRISE (0.50%). Connect to the platform API endpoint at <span className="font-mono text-[#D4AF37]">/api/v1/plans</span> to inspect live tenant limits and select a billing tier.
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
              <button
                type="button"
                onClick={() => onNavigate('register')}
                className="min-h-[44px] w-full rounded-md border border-white/15 bg-[#191F2E] py-2 text-xs font-semibold text-[#F1F3F7] hover:border-[#D4AF37] cursor-pointer"
              >
                Select {p.planTier}
              </button>
            </div>
          ))}
        </div>
      )}

      {/* Interactive Transparent Fee Estimator */}
      <div className="rounded-lg border border-white/10 bg-[#121620] p-6 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="font-display text-lg font-semibold text-[#F1F3F7]">Illustrative Commission Calculator</h2>
          <StatusText tone="gold">Integer Stroops Precision</StatusText>
        </div>
        <div className="grid grid-cols-1 gap-4 md:grid-cols-4">
          <label className="space-y-1 text-xs text-[#A3ACBE]">
            <span>Transaction Value (Pi)</span>
            <input
              type="number"
              min="0.01"
              step="0.01"
              value={calcAmount}
              onChange={(e) => setCalcAmount(e.target.value)}
              className="w-full rounded-md border border-white/15 bg-[#0B0D12] px-3 py-2 font-mono text-sm text-[#F1F3F7]"
            />
          </label>
          <label className="space-y-1 text-xs text-[#A3ACBE]">
            <span>Plan Rate</span>
            <select
              value={calcRateBps}
              onChange={(e) => setCalcRateBps(Number(e.target.value))}
              className="w-full rounded-md border border-white/15 bg-[#0B0D12] px-3 py-2 text-sm text-[#F1F3F7]"
            >
              <option value={150}>FREE (1.50%)</option>
              <option value={100}>STARTER (1.00%)</option>
              <option value={75}>PROFESSIONAL (0.75%)</option>
              <option value={50}>ENTERPRISE (0.50%)</option>
            </select>
          </label>
          <div className="rounded-md border border-white/10 bg-[#0B0D12] p-3">
            <div className="text-xs text-[#9AA3B5]">Illustrative Platform Fee</div>
            <div className="font-mono text-lg font-semibold text-[#D4AF37] tabular-nums">{feeEst} Pi</div>
          </div>
          <div className="rounded-md border border-white/10 bg-[#0B0D12] p-3">
            <div className="text-xs text-[#9AA3B5]">Seller Allocation</div>
            <div className="font-mono text-lg font-semibold text-[#F1F3F7] tabular-nums">{netEst} Pi</div>
          </div>
        </div>
      </div>
    </div>
  );
}

export function SecurityAndCompliancePage({ onNavigate }: { onNavigate?: (p: PageRoute, subTab?: string) => void }) {
  return (
    <div className="mx-auto max-w-5xl space-y-10 px-4 sm:px-6 py-12 sm:py-16">
      <PageHeader
        eyebrow="OWASP-Aligned Security Architecture"
        title="Security, Risk Controls & Pi Compliance"
        subtitle="PI TRADE CONNECT enforces strict backend verification, cryptographic request integrity, and compliance-first transaction limits."
        breadcrumbs={[
          { label: 'Home', page: 'home' },
          { label: 'Security & Compliance' },
        ]}
        onNavigate={onNavigate}
        actions={
          <div className="inline-flex items-center gap-2 text-xs font-mono text-emerald-300">
            <ShieldCheck className="h-4 w-4" />
            SHA-256 Audit Chain Active
          </div>
        }
      />

      <div className="grid grid-cols-1 gap-6 md:grid-cols-2">
        {[
          {
            title: 'Cryptographic & Session Protection',
            items: [
              'Memory-hard scrypt password hashing (N=16384, r=8, p=1) with per-user salts.',
              'HttpOnly SameSite cookies paired with X-CSRF-Token verification on mutations.',
              'Mandatory RFC 6238 TOTP 2FA on merchant logins and WebAuthn passkeys for high-value step-up.',
              'API credentials stored strictly as SHA-256 hashes; plaintext shown once on creation.',
            ],
          },
          {
            title: 'Payment & Anti-Tampering Safeguards',
            items: [
              'Server-authoritative order totals calculated from DB catalog or signed merchant API requests.',
              'Duplicate pi_payment_id and blockchain txid substitution prevention via unique DB constraints.',
              'Idempotency keys prevent double charges on retry/timeout.',
              'High-value commercial transactions remain disabled until KYB & liquidity approval.',
            ],
          },
          {
            title: 'Non-Custodial Default & Wallet Safety',
            items: [
              'Never requests or stores Pioneer wallet passphrases or private keys.',
              'Does not hold merchant or buyer funds in unapproved escrow arrangements.',
              'Automated A2U payouts disabled until verified KYB and legal authorization.',
            ],
          },
          {
            title: 'Auditability & Immutability',
            items: [
              'Every payment state transition writes an immutable payment_events record.',
              'Admin KYB reviews, setting changes, and dispute rulings log into tamper-evident SHA-256 chained audit logs.',
              'Structured logs automatically redact passwords, API keys, tokens, and secrets.',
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
      q: 'How do I test PI TRADE CONNECT before Mainnet approval?',
      a: 'Leave PI_NETWORK_MODE set to testnet_sandbox (or testnet_live with your Pi Developer Portal Testnet Server API Key). Orders and payments complete through the full 3-phase lifecycle without transferring real Mainnet Pi.',
    },
    {
      q: 'Why are high-value transactions disabled by default?',
      a: 'Transactions above the configured threshold remain blocked until technical, liquidity, KYB verification, and applicable regulatory requirements are formally signed off by an administrator.',
    },
    {
      q: 'Does PI TRADE CONNECT automatically split payments between buyer, seller, and platform?',
      a: 'No. Official Pi Platform API v2 does not support native split payments in a single U2A transaction. Merchants operate in Direct Merchant-Owned App Mode by default, while Facilitated A2U Payouts remain gated behind KYB.',
    },
    {
      q: 'How do I install the WooCommerce gateway?',
      a: 'Download PI-TRADE-CONNECT-WOOCOMMERCE-PLUGIN.zip from the WooCommerce page, upload it via WordPress Admin -> Plugins -> Add New -> Upload Plugin, and enter your Store ID and Merchant API Key.',
    },
    {
      q: 'How do buyers open a payment dispute or manage subscriptions?',
      a: 'Sign in and visit Buyer Order History (/transactions). Each completed order supports evidence-backed dispute submission, private notes, QR wallet inspection, PDF/CSV export, and open recurring invoice payment.',
    },
  ];
  const filtered = faqs.filter(
    (f) => !query || f.q.toLowerCase().includes(query.toLowerCase()) || f.a.toLowerCase().includes(query.toLowerCase())
  );

  return (
    <div className="mx-auto max-w-4xl space-y-8 px-4 sm:px-6 py-12 sm:py-16">
      <PageHeader
        eyebrow="Operational Guidance"
        title="Help Center & Operational FAQ"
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
        placeholder="Search setup, Testnet, WooCommerce, disputes, or compliance topics..."
        className="w-full rounded-md border border-white/15 bg-[#121620] px-4 py-2.5 text-sm text-[#F1F3F7]"
      />

      {filtered.length === 0 ? (
        <div className="rounded-lg border border-white/10 bg-[#121620] p-6 text-xs text-[#9AA3B5]">
          No help articles matched &ldquo;{query}&rdquo;. Clear the search input or reach out directly via Contact Support.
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
    <div className="mx-auto max-w-4xl space-y-6 px-4 sm:px-6 py-12 sm:py-16">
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
          <p>PI TRADE CONNECT collects only the business, account, and order metadata strictly required to authenticate users, verify KYB status, process authorized Pi Network payment lifecycles, and prevent fraud.</p>
          <p>We never request, process, or store Pioneer Pi wallet passphrases or private keys. Passwords are stored using memory-hard scrypt hashes, and API keys are stored solely as SHA-256 cryptographic digests.</p>
          <p>Audit records and transaction ledger entries are retained to satisfy financial reconciliation, dispute evidence review, and regulatory compliance obligations.</p>
        </div>
      ) : (
        <div className="rounded-lg border border-white/10 bg-[#121620] p-6 sm:p-8 space-y-4 text-sm leading-relaxed text-[#A3ACBE]">
          <p>PI TRADE CONNECT provides commercial payment orchestration and buyer–seller matching infrastructure. The platform does not guarantee sales volume, customer acquisition, or Pi token market appreciation.</p>
          <p>Merchants must comply with all applicable local laws, third-party marketplace checkout rules (including WooCommerce and storefront terms), and official Pi Network Developer guidelines.</p>
          <p>Refunds and disputes are governed by verified payment completion records and merchant fulfillment terms. Automated custodial payouts remain disabled unless expressly authorized via verified KYB.</p>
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
      setFormError('Enter your full name, a valid email address, and at least 10 characters of detail.');
      return;
    }
    setSubmitted(true);
  };

  return (
    <div className="mx-auto max-w-3xl space-y-8 px-4 sm:px-6 py-12 sm:py-16">
      <PageHeader
        eyebrow="Merchant & Technical Support"
        title="Contact & Integration Support"
        subtitle="Reach out for WooCommerce onboarding, Enterprise KYB limits, or dispute escalation. Order-specific disputes should be filed inside Buyer Order History with verifiable evidence."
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
            <span className="font-semibold">{topic}</span>. For signed order-level disputes tied directly to an active transaction ID, sign in and file evidence in Buyer Order History.
          </div>
          <button
            type="button"
            onClick={() => {
              setSubmitted(false);
              setMessage('');
            }}
            className="rounded border border-emerald-400/40 px-3 py-1.5 text-xs font-semibold text-emerald-100 hover:bg-emerald-400/15 cursor-pointer"
          >
            Submit Another Inquiry
          </button>
        </div>
      ) : (
        <form onSubmit={handleSubmit} className="rounded-lg border border-white/10 bg-[#121620] p-6 space-y-4">
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <label className="space-y-1 text-xs text-[#A3ACBE]">
              <span>Full Name</span>
              <input required value={name} onChange={(e) => setName(e.target.value)} className="w-full rounded-md border border-white/15 bg-[#0B0D12] px-3 py-2 text-sm text-[#F1F3F7]" />
            </label>
            <label className="space-y-1 text-xs text-[#A3ACBE]">
              <span>Email Address</span>
              <input required type="email" value={email} onChange={(e) => setEmail(e.target.value)} className="w-full rounded-md border border-white/15 bg-[#0B0D12] px-3 py-2 text-sm text-[#F1F3F7]" />
            </label>
          </div>
          <label className="block space-y-1 text-xs text-[#A3ACBE]">
            <span>Inquiry Topic</span>
            <select value={topic} onChange={(e) => setTopic(e.target.value)} className="w-full rounded-md border border-white/15 bg-[#0B0D12] px-3 py-2 text-sm text-[#F1F3F7]">
              <option>WooCommerce Integration</option>
              <option>API &amp; SDK Credentials</option>
              <option>Merchant KYB &amp; Mainnet Readiness</option>
              <option>Order Dispute Escalation</option>
            </select>
          </label>
          <label className="block space-y-1 text-xs text-[#A3ACBE]">
            <span>Details (min 10 characters)</span>
            <textarea required minLength={10} rows={4} value={message} onChange={(e) => setMessage(e.target.value)} className="w-full rounded-md border border-white/15 bg-[#0B0D12] px-3 py-2 text-sm text-[#F1F3F7]" />
          </label>
          <button type="submit" className="min-h-[44px] rounded-md bg-[#D4AF37] px-5 py-2.5 text-xs font-semibold text-[#0B0D12] hover:bg-[#E5C158] cursor-pointer">
            Submit Support Request
          </button>
        </form>
      )}
    </div>
  );
}
