import { apiRequest } from './api';

export type PiNetworkMode = 'testnet_sandbox' | 'testnet_live' | 'mainnet';

/**
 * The canonical application hostname is the final display-level network guard.
 * This prevents a stale/mis-cached public config response from labeling the
 * production domain as Testnet (or the isolated Testnet domain as Mainnet).
 */
export function resolveDisplayNetworkMode(
  configuredMode: PiNetworkMode | string | null | undefined,
  hostname: string
): PiNetworkMode | string | null | undefined {
  const host = hostname.trim().toLowerCase().replace(/:\\d+$/, '');
  if (
    host === 'pi-trade-connect.site' ||
    host === 'www.pi-trade-connect.site' ||
    /^pi-app-mainnet\\.[a-z0-9-]+\\.workers\\.dev$/.test(host)
  ) {
    return 'mainnet';
  }
  if (
    host === 'testnet.pi-trade-connect.site' ||
    /^pi-app\\.[a-z0-9-]+\\.workers\\.dev$/.test(host)
  ) {
    return 'testnet_live';
  }
  return configuredMode;
}

export interface PublicPiConfig {
  version: string;
  appUrl: string;
  piAppId: string;
  piOauthClientId?: string;
  piOauthConfigured?: boolean;
  piOauthReady?: boolean;
  piOauthCallbackUrl?: string;
  piNetworkMode: PiNetworkMode;
  piSdkSandboxMode: boolean;
  sandboxHarnessActive: boolean;
  piCredentialsConfigured: {
    appId: boolean;
    serverApiKey: boolean;
    oauthClientId: boolean;
  };
  highValuePaymentsEnabled: boolean;
  custodialA2uPayoutsEnabled: boolean;
  downloadsReady?: boolean;
  emailDeliveryConfigured?: boolean;
  aiProviderConfigured?: boolean;
}

export interface PiSdkInstance {
  init: (config: { version: '2.0'; sandbox: boolean }) => void;
  authenticate: (
    scopes: string[],
    onIncompletePaymentFound?: (payment: { identifier?: string; transaction?: { txid?: string } }) => void
  ) => Promise<{
    accessToken: string;
    user: { uid: string; username: string };
  }>;
  createPayment: (
    paymentData: { amount: number; memo: string; metadata?: Record<string, unknown> },
    callbacks: {
      onReadyForServerApproval: (paymentId: string) => void | Promise<void>;
      onReadyForServerCompletion: (paymentId: string, txid: string) => void | Promise<void>;
      onCancel: (paymentId: string) => void;
      onError: (error: Error, payment?: unknown) => void;
    }
  ) => Promise<void>;
}

export interface NetworkCopy {
  mode: PiNetworkMode | null;
  isMainnet: boolean;
  isTestnet: boolean;
  isSandbox: boolean;
  networkShortLabel: string;
  marketplaceAccessSubtitle: string;
  buyerAccountDescription: string;
  footerNetworkLine: string;
  storeEnvironment: 'MAINNET' | 'TESTNET';
  storeEnvironmentLabel: string;
}

export function getNetworkCopy(mode: PiNetworkMode | string | null | undefined): NetworkCopy {
  const normalized =
    mode === 'mainnet' || mode === 'testnet_live' || mode === 'testnet_sandbox' ? mode : null;
  const isMainnet = normalized === 'mainnet';
  const isSandbox = normalized === 'testnet_sandbox';
  const isTestnet = normalized === 'testnet_live' || isSandbox;

  if (isMainnet) {
    return {
      mode: 'mainnet',
      isMainnet: true,
      isTestnet: false,
      isSandbox: false,
      networkShortLabel: 'Pi Network Mainnet',
      marketplaceAccessSubtitle:
        'Access the TRADE CONNECT PI Mainnet marketplace as a Shopper, Merchant, or Platform Administrator.',
      buyerAccountDescription:
        'Browse listings, request merchant quotes, pay with Pi Mainnet, and export PDF receipts.',
      footerNetworkLine: 'Pi Network Mainnet · Non-custodial commerce infrastructure.',
      storeEnvironment: 'MAINNET',
      storeEnvironmentLabel: 'Mainnet',
    };
  }

  if (isTestnet) {
    return {
      mode: normalized,
      isMainnet: false,
      isTestnet: true,
      isSandbox,
      networkShortLabel: isSandbox ? 'Pi Network Testnet (Sandbox)' : 'Pi Network Testnet',
      marketplaceAccessSubtitle:
        'Access the TRADE CONNECT PI Testnet marketplace as a Shopper, Merchant, or Platform Administrator.',
      buyerAccountDescription: isSandbox
        ? 'Browse listings, request merchant quotes, settle via Pi Testnet Sandbox, and export PDF receipts.'
        : 'Browse listings, request merchant quotes, settle via Pi Testnet, and export PDF receipts.',
      footerNetworkLine: 'Pi Network Testnet · Non-custodial commerce infrastructure.',
      storeEnvironment: 'TESTNET',
      storeEnvironmentLabel: 'Testnet',
    };
  }

  return {
    mode: null,
    isMainnet: false,
    isTestnet: false,
    isSandbox: false,
    networkShortLabel: 'Pi Network',
    marketplaceAccessSubtitle:
      'Access the TRADE CONNECT PI marketplace as a Shopper, Merchant, or Platform Administrator.',
    buyerAccountDescription:
      'Browse listings, request merchant quotes, pay with Pi Browser, and export PDF receipts.',
    footerNetworkLine: 'Pi Network · Non-custodial commerce infrastructure.',
    storeEnvironment: 'TESTNET',
    storeEnvironmentLabel: 'Environment',
  };
}

export function resolveFallbackPublicConfig(): PublicPiConfig {
  const origin = typeof window !== 'undefined' ? window.location.origin : 'http://localhost:3000';
  const hostname = typeof window !== 'undefined' ? window.location.hostname.toLowerCase() : '';
  const isMainnetHost =
    hostname === 'pi-trade-connect.site' ||
    hostname === 'www.pi-trade-connect.site' ||
    /^pi-app-mainnet\.[a-z0-9-]+\.workers\.dev$/.test(hostname);
  const isTestnetHost =
    hostname === 'testnet.pi-trade-connect.site' ||
    /^pi-app\.[a-z0-9-]+\.workers\.dev$/.test(hostname);

  const piNetworkMode: PiNetworkMode = isMainnetHost
    ? 'mainnet'
    : isTestnetHost
      ? 'testnet_live'
      : 'testnet_sandbox';

  return {
    version: '1.0.1',
    appUrl: origin,
    piAppId: '',
    piOauthClientId: '',
    piOauthConfigured: false,
    piOauthReady: false,
    piOauthCallbackUrl: `${origin}/signin/callback`,
    piNetworkMode,
    piSdkSandboxMode: !isMainnetHost,
    sandboxHarnessActive: !isMainnetHost && !isTestnetHost,
    piCredentialsConfigured: {
      appId: false,
      serverApiKey: false,
      oauthClientId: false,
    },
    highValuePaymentsEnabled: false,
    custodialA2uPayoutsEnabled: false,
    downloadsReady: false,
    emailDeliveryConfigured: false,
    aiProviderConfigured: false,
  };
}

let lastInitKey = '';

export async function fetchPublicPiConfig(): Promise<PublicPiConfig> {
  try {
    return await apiRequest<PublicPiConfig>('/api/v1/config/public', { cache: 'no-store' });
  } catch {
    return resolveFallbackPublicConfig();
  }
}

export function getWindowPi(): PiSdkInstance | null {
  if (typeof window === 'undefined') return null;
  const w = window as unknown as { Pi?: PiSdkInstance };
  return w.Pi || null;
}

/**
 * Detect whether the app is running inside Pi Browser, PiNet, or the Pi Developer Sandbox iframe.
 * Checking `Boolean(window.Pi)` alone is unsafe because `<script src="https://sdk.minepi.com/pi-sdk.js">`
 * defines `window.Pi` inside standalone Chrome, Safari, Edge, and Firefox as well.
 */
export function isPiBrowserEnvironment(): boolean {
  if (typeof navigator === 'undefined') return false;
  const ua = navigator.userAgent || '';
  if (/PiBrowser|PiNet/i.test(ua)) return true;
  if (typeof window !== 'undefined') {
    let isFramed = false;
    try {
      isFramed = window.self !== window.top;
    } catch {
      isFramed = true;
    }
    if (isFramed) {
      const ref = typeof document !== 'undefined' ? document.referrer || '' : '';
      if (/https?:\/\/([^/]*\.)?(minepi\.com|pinet\.com|socialchain\.app)/i.test(ref)) {
        return true;
      }
      const ancestors = (window.location as Location & { ancestorOrigins?: DOMStringList }).ancestorOrigins;
      if (ancestors && ancestors.length > 0) {
        for (let i = 0; i < ancestors.length; i += 1) {
          if (/https?:\/\/([^/]*\.)?(minepi\.com|pinet\.com|socialchain\.app)/i.test(ancestors[i] || '')) {
            return true;
          }
        }
      }
    }
  }
  return false;
}

export async function waitForWindowPi(timeoutMs = 5000): Promise<PiSdkInstance | null> {
  const existing = getWindowPi();
  if (existing) return existing;
  if (typeof window === 'undefined') return null;

  const deadline = Date.now() + Math.max(0, timeoutMs);
  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 100));
    const loaded = getWindowPi();
    if (loaded) return loaded;
  }
  return getWindowPi();
}

export interface PendingIncompletePayment {
  identifier: string;
  txid?: string;
}

const pendingIncompletePayments = new Map<string, PendingIncompletePayment>();

export function queuePendingIncompletePayment(payment: {
  identifier?: string;
  transaction?: { txid?: string } | null;
  txid?: string;
}): PendingIncompletePayment | null {
  const identifier = String(payment?.identifier || '').trim();
  if (!identifier) return null;
  const txidRaw = payment?.txid ?? payment?.transaction?.txid;
  const txid = typeof txidRaw === 'string' && txidRaw.trim() ? txidRaw.trim() : undefined;
  const existing = pendingIncompletePayments.get(identifier);
  const entry: PendingIncompletePayment = {
    identifier,
    txid: txid || existing?.txid,
  };
  pendingIncompletePayments.set(identifier, entry);
  return entry;
}

export function getPendingIncompletePayments(): PendingIncompletePayment[] {
  return Array.from(pendingIncompletePayments.values());
}

export function clearPendingIncompletePayments(): void {
  pendingIncompletePayments.clear();
}

export async function flushPendingIncompletePayments(options?: {
  headers?: Record<string, string>;
  onLog?: (message: string) => void;
}): Promise<number> {
  const entries = Array.from(pendingIncompletePayments.values());
  if (entries.length === 0) return 0;

  let flushed = 0;
  for (const item of entries) {
    try {
      options?.onLog?.(`Reconciling queued incomplete payment (${item.identifier})...`);
      await apiRequest(`/api/v1/payments/${encodeURIComponent(item.identifier)}/reconcile`, {
        method: 'POST',
        headers: { ...(options?.headers || {}), 'X-Session-Passive': '1' },
        body: JSON.stringify({ txid: item.txid || undefined }),
      });
      pendingIncompletePayments.delete(item.identifier);
      flushed += 1;
    } catch (err) {
      const status = (err as { status?: number } | null)?.status;
      // Keep queued only when session auth hasn't completed yet (401); drop non-recoverable 4xx noise.
      if (status !== 401) {
        pendingIncompletePayments.delete(item.identifier);
      }
    }
  }
  return flushed;
}

export function buildIncompletePaymentHandler(
  onLog?: (message: string) => void,
  options?: {
    deferUntilAuthenticated?: boolean;
    headers?: Record<string, string>;
  }
) {
  return (incompletePayment: { identifier?: string; transaction?: { txid?: string } }) => {
    const queued = queuePendingIncompletePayment(incompletePayment);
    if (!queued) return;
    if (options?.deferUntilAuthenticated) {
      onLog?.(`Found incomplete payment (${queued.identifier}); queued for recovery after sign-in.`);
      return;
    }
    onLog?.(`Found incomplete payment (${queued.identifier}); checking server status...`);
    void apiRequest(`/api/v1/payments/${encodeURIComponent(queued.identifier)}/reconcile`, {
      method: 'POST',
      headers: { ...(options?.headers || {}), 'X-Session-Passive': '1' },
      body: JSON.stringify({ txid: queued.txid || undefined }),
    })
      .then(() => {
        pendingIncompletePayments.delete(queued.identifier);
      })
      .catch((err) => {
        const status = (err as { status?: number } | null)?.status;
        if (status !== 401) {
          pendingIncompletePayments.delete(queued.identifier);
        }
      });
  };
}

export function ensurePiSdkInitialized(config: PublicPiConfig): PiSdkInstance {
  const pi = getWindowPi();
  if (!pi) {
    throw new Error(
      'Official Pi Browser SDK (window.Pi) is not available in this standard web browser. Open this application inside the Pi Browser for live Pi Wallet signing.'
    );
  }
  const initKey = `${config.piNetworkMode}:${String(config.piSdkSandboxMode)}`;
  if (lastInitKey !== initKey) {
    pi.init({
      version: '2.0',
      sandbox: config.piSdkSandboxMode,
    });
    lastInitKey = initKey;
  }
  return pi;
}

export interface WebAuthnCapabilities {
  secureContext: boolean;
  apiAvailable: boolean;
  platformAuthenticatorAvailable: boolean;
  isPiBrowser: boolean;
  supported: boolean;
  reasonCode:
    | 'OK'
    | 'INSECURE_CONTEXT'
    | 'API_UNAVAILABLE'
    | 'NO_PLATFORM_AUTHENTICATOR';
  userGuidance: string;
}

export async function detectWebAuthnCapabilities(): Promise<WebAuthnCapabilities> {
  if (typeof window === 'undefined') {
    return {
      secureContext: false,
      apiAvailable: false,
      platformAuthenticatorAvailable: false,
      isPiBrowser: false,
      supported: false,
      reasonCode: 'API_UNAVAILABLE',
      userGuidance: 'Biometric passkeys are checked in an interactive browser session.',
    };
  }

  const isPiBrowser = isPiBrowserEnvironment();
  const secureContext = Boolean(window.isSecureContext);
  const apiAvailable =
    typeof window.PublicKeyCredential !== 'undefined' &&
    typeof navigator?.credentials?.create === 'function' &&
    typeof navigator?.credentials?.get === 'function';

  if (!secureContext) {
    return {
      secureContext: false,
      apiAvailable,
      platformAuthenticatorAvailable: false,
      isPiBrowser,
      supported: false,
      reasonCode: 'INSECURE_CONTEXT',
      userGuidance:
        'Passkeys require an HTTPS connection. Open TRADE CONNECT PI over HTTPS or sign in with your email, password, and 2FA.',
    };
  }

  if (!apiAvailable) {
    return {
      secureContext: true,
      apiAvailable: false,
      platformAuthenticatorAvailable: false,
      isPiBrowser,
      supported: false,
      reasonCode: 'API_UNAVAILABLE',
      userGuidance: isPiBrowser
        ? 'This Pi Browser WebView does not expose WebAuthn Passkeys. Use Email + Password, Two-Factor Auth, or Pi Sign-In here, or manage passkeys in Chrome/Safari.'
        : 'This browser does not support WebAuthn Passkeys. Use Chrome, Safari, Firefox, or Edge, or sign in with your email and password.',
    };
  }

  let platformAuthenticatorAvailable = false;
  try {
    if (typeof window.PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable === 'function') {
      platformAuthenticatorAvailable =
        await window.PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable();
    }
  } catch {
    platformAuthenticatorAvailable = false;
  }

  if (!platformAuthenticatorAvailable) {
    return {
      secureContext: true,
      apiAvailable: true,
      platformAuthenticatorAvailable: false,
      isPiBrowser,
      supported: true, // External security keys may still work, even without a built-in biometric sensor
      reasonCode: 'NO_PLATFORM_AUTHENTICATOR',
      userGuidance: isPiBrowser
        ? 'This Pi Browser environment did not report a built-in biometric authenticator. Built-in fingerprint/Face ID prompts work best in Android Chrome or iOS Safari; you can still use Email + Password or 2FA here.'
        : 'No built-in device biometric authenticator was detected. You can still try a roaming security key or sign in with Email + Password.',
    };
  }

  return {
    secureContext: true,
    apiAvailable: true,
    platformAuthenticatorAvailable: true,
    isPiBrowser,
    supported: true,
    reasonCode: 'OK',
    userGuidance: 'Device biometric passkeys are supported in this browser.',
  };
}

