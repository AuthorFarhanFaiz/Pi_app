import { apiRequest } from './api';

export type PiNetworkMode = 'testnet_sandbox' | 'testnet_live' | 'mainnet';

export interface PublicPiConfig {
  version: string;
  appUrl: string;
  piAppId: string;
  piOauthClientId?: string;
  piOauthConfigured?: boolean;
  piOauthCallbackUrl?: string;
  piNetworkMode: PiNetworkMode;
  piSdkSandboxMode: boolean;
  sandboxHarnessActive: boolean;
  piCredentialsConfigured: {
    appId: boolean;
    serverApiKey: boolean;
    oauthClientId?: boolean;
  };
  highValuePaymentsEnabled: boolean;
  custodialA2uPayoutsEnabled: boolean;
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
