import { apiRequest } from './api';

export type PiNetworkMode = 'testnet_sandbox' | 'testnet_live' | 'mainnet';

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

const DEFAULT_PUBLIC_CONFIG: PublicPiConfig = {
  version: '1.0.1',
  appUrl: typeof window !== 'undefined' ? window.location.origin : 'http://localhost:3000',
  piAppId: '',
  piOauthClientId: '',
  piOauthConfigured: false,
  piOauthReady: false,
  piOauthCallbackUrl: typeof window !== 'undefined' ? `${window.location.origin}/signin/callback` : 'http://localhost:3000/signin/callback',
  piNetworkMode: 'testnet_sandbox',
  piSdkSandboxMode: true,
  sandboxHarnessActive: true,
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

let lastInitKey = '';

export async function fetchPublicPiConfig(): Promise<PublicPiConfig> {
  try {
    return await apiRequest<PublicPiConfig>('/api/v1/config/public');
  } catch {
    return DEFAULT_PUBLIC_CONFIG;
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

export function buildIncompletePaymentHandler(onLog?: (message: string) => void) {
  return (incompletePayment: { identifier?: string; transaction?: { txid?: string } }) => {
    if (!incompletePayment?.identifier) return;
    onLog?.(`Found incomplete payment (${incompletePayment.identifier}); checking server status...`);
    void apiRequest(`/api/v1/payments/${encodeURIComponent(incompletePayment.identifier)}/reconcile`, {
      method: 'POST',
      headers: { 'X-Session-Passive': '1' },
      body: JSON.stringify({ txid: incompletePayment.transaction?.txid || undefined }),
    }).catch(() => {});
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

