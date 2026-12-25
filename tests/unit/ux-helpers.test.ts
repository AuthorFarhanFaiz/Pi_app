import { afterEach, describe, expect, it } from 'vitest';
import { ApiError } from '../../src/lib/api.ts';
import { formatUserError, formatWebAuthnBrowserError } from '../../src/lib/errors.ts';
import {
  formatDateTime,
  formatInteger,
  formatPi,
  formatShortDate,
  humanizeNetworkMode,
  humanizeRole,
  humanizeStatus,
} from '../../src/lib/format.ts';
import { parsePathToRoute, routeToPath } from '../../src/lib/router.ts';
import {
  buildIncompletePaymentHandler,
  clearPendingIncompletePayments,
  detectWebAuthnCapabilities,
  flushPendingIncompletePayments,
  getNetworkCopy,
  getPendingIncompletePayments,
  isPiBrowserEnvironment,
  resolveFallbackPublicConfig,
} from '../../src/lib/pi-sdk.ts';
import {
  applyThemeToDocument,
  getInitialTheme,
  THEME_STORAGE_KEY,
} from '../../src/lib/theme.tsx';

const originalWindow = (globalThis as { window?: unknown }).window;
const originalDocument = (globalThis as { document?: unknown }).document;
const originalNavigatorDesc = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
const originalFetch = globalThis.fetch;

afterEach(() => {
  clearPendingIncompletePayments();
  globalThis.fetch = originalFetch;
  if (originalNavigatorDesc) {
    Object.defineProperty(globalThis, 'navigator', originalNavigatorDesc);
  } else {
    delete (globalThis as { navigator?: unknown }).navigator;
  }
  if (originalWindow === undefined) {
    delete (globalThis as { window?: unknown }).window;
  } else {
    (globalThis as { window?: unknown }).window = originalWindow;
  }
  if (originalDocument === undefined) {
    delete (globalThis as { document?: unknown }).document;
  } else {
    (globalThis as { document?: unknown }).document = originalDocument;
  }
});

describe('UX Formatting, Error Translation, Theme & Friendly Route Aliases', () => {
  it('formats Pi amounts cleanly with locale grouping and 2-4 decimals', () => {
    expect(formatPi(0)).toBe('0.00 Pi');
    expect(formatPi(12.5)).toContain('12.50 Pi');
    expect(formatPi('1234.5678')).toContain('1,234.5678 Pi');
    expect(formatPi(null)).toBe('0.00 Pi');
    expect(formatInteger(429.9)).toBe('429');
  });

  it('normalizes dates gracefully without crashing on SQL timestamps or empty input', () => {
    expect(formatShortDate(null)).toBe('—');
    expect(formatDateTime('')).toBe('—');
    expect(formatShortDate('2026-06-15 12:30:00')).toContain('2026');
    expect(formatDateTime('2026-06-15T12:30:00Z')).toContain('2026');
  });

  it('converts backend enums into plain-English labels', () => {
    expect(humanizeStatus('VERIFIED')).toBe('Verified Business');
    expect(humanizeStatus('PENDING_REVIEW')).toBe('In Review');
    expect(humanizeStatus('UNDER_ADMIN_REVIEW')).toBe('Under Admin Review');
    expect(humanizeRole('BUYER')).toBe('Shopper');
    expect(humanizeRole('MERCHANT')).toBe('Merchant');
    expect(humanizeRole('SUPER_ADMIN')).toBe('Super Admin');
    expect(humanizeNetworkMode('testnet_sandbox')).toBe('Pi Testnet (Safe Sandbox)');
    expect(humanizeNetworkMode('testnet_live')).toBe('Pi Testnet (Live Portal)');
  });

  it('translates known API error codes and browser WebAuthn exceptions to helpful user guidance', () => {
    const authErr = new ApiError('INVALID_CREDENTIALS', { status: 401, code: 'INVALID_CREDENTIALS' });
    expect(formatUserError(authErr)).toContain('email or password');

    const stepUpErr = new ApiError('WEBAUTHN_STEP_UP_REQUIRED', { status: 403, code: 'WEBAUTHN_STEP_UP_REQUIRED' });
    expect(formatUserError(stepUpErr)).toContain('100 Pi');

    expect(formatUserError(new Error('Failed to fetch'))).toContain('Network connection interrupted');

    expect(formatWebAuthnBrowserError({ name: 'NotAllowedError' })).toContain('cancelled or timed out');
    expect(formatWebAuthnBrowserError({ name: 'NotSupportedError' })).toContain('does not support WebAuthn');
    expect(formatWebAuthnBrowserError({ name: 'SecurityError' })).toContain('testnet.pi-trade-connect.site');
    expect(formatWebAuthnBrowserError({ name: 'InvalidStateError' })).toContain('already has a matching passkey');
  });

  it('resolves initial theme (Light Paper default) and toggles document root class cleanly', () => {
    expect(THEME_STORAGE_KEY).toBe('ptc_theme');
    expect(getInitialTheme()).toBe('light');

    const storageMap = new Map<string, string>();
    (globalThis as { window?: unknown }).window = {
      localStorage: {
        getItem: (k: string) => storageMap.get(k) ?? null,
      },
      matchMedia: () => ({ matches: false }),
    };
    expect(getInitialTheme()).toBe('light');

    storageMap.set(THEME_STORAGE_KEY, 'dark');
    expect(getInitialTheme()).toBe('dark');

    storageMap.clear();
    (globalThis as { window?: unknown }).window = {
      localStorage: { getItem: () => null },
      matchMedia: () => ({ matches: true }),
    };
    expect(getInitialTheme()).toBe('dark');

    const classSet = new Set<string>();
    const docStyle = { colorScheme: '' };
    (globalThis as { document?: unknown }).document = {
      documentElement: {
        classList: {
          add: (c: string) => classSet.add(c),
          remove: (c: string) => classSet.delete(c),
        },
        style: docStyle,
      },
    };
    applyThemeToDocument('dark');
    expect(classSet.has('dark')).toBe(true);
    expect(docStyle.colorScheme).toBe('dark');

    applyThemeToDocument('light');
    expect(classSet.has('dark')).toBe(false);
    expect(docStyle.colorScheme).toBe('light');
  });

  it('supports friendly shopper, merchant, and category query routes', () => {
    expect(parsePathToRoute('/categories')).toEqual({ page: 'explore', subTab: 'categories' });
    expect(parsePathToRoute('/orders')).toEqual({ page: 'transactions', subTab: undefined });
    expect(parsePathToRoute('/wallet')).toEqual({ page: 'transactions', subTab: 'favorites' });
    expect(parsePathToRoute('/business')).toEqual({ page: 'merchant-dashboard', subTab: undefined });
    expect(parsePathToRoute('/sell')).toEqual({ page: 'merchant-dashboard', subTab: undefined });
    expect(parsePathToRoute('/marketplace', '?cat=electronics-123')).toEqual({
      page: 'listings',
      subTab: 'cat:electronics-123',
    });
    expect(parsePathToRoute('/ai')).toEqual({ page: 'ai', subTab: undefined });
    expect(parsePathToRoute('/assistant', '?tab=knowledge')).toEqual({ page: 'ai', subTab: 'knowledge' });

    expect(routeToPath('ai')).toBe('/ai');
    expect(routeToPath('listings', 'cat:digital services')).toBe(
      '/marketplace?cat=digital%20services'
    );
  });

  it('distinguishes Pi Browser WebView from standard Chrome even when window.Pi is loaded', async () => {
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: {
        userAgent:
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
        credentials: { create: async () => null, get: async () => null },
      },
    });
    (globalThis as { window?: unknown }).window = {
      isSecureContext: true,
      Pi: { init: () => {}, authenticate: async () => ({}), createPayment: async () => {} },
      PublicKeyCredential: {
        isUserVerifyingPlatformAuthenticatorAvailable: async () => true,
      },
    };

    expect(isPiBrowserEnvironment()).toBe(false);
    const chromeCaps = await detectWebAuthnCapabilities();
    expect(chromeCaps.isPiBrowser).toBe(false);
    expect(chromeCaps.supported).toBe(true);

    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: {
        userAgent:
          'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 PiBrowser/1.9.0 Chrome/126.0.0.0 Mobile Safari/537.36',
        credentials: { create: async () => null, get: async () => null },
      },
    });

    expect(isPiBrowserEnvironment()).toBe(true);
    const piCaps = await detectWebAuthnCapabilities();
    expect(piCaps.isPiBrowser).toBe(true);
  });

  it('queues pre-session incomplete Pi payments without calling reconcile and flushes them after login', async () => {
    const fetchCalls: Array<{ url: string; method?: string; body?: string }> = [];
    let nextStatus = 401;

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      fetchCalls.push({
        url,
        method: init?.method,
        body: typeof init?.body === 'string' ? init.body : undefined,
      });
      if (nextStatus === 401) {
        return new Response(JSON.stringify({ error: 'AUTHENTICATION_REQUIRED' }), {
          status: 401,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({ reconciled: true, localStatus: 'COMPLETED' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }) as typeof fetch;

    const logs: string[] = [];
    const deferredHandler = buildIncompletePaymentHandler((msg) => logs.push(msg), {
      deferUntilAuthenticated: true,
    });

    // Trigger pre-login incomplete payment detection -> queued, zero network calls
    deferredHandler({ identifier: 'pi_pre_login_1', transaction: { txid: 'tx_pre_login_abc' } });
    expect(fetchCalls.length).toBe(0);
    expect(getPendingIncompletePayments()).toEqual([
      { identifier: 'pi_pre_login_1', txid: 'tx_pre_login_abc' },
    ]);
    expect(logs.some((m) => m.includes('queued for recovery after sign-in'))).toBe(true);

    // Flushing while still unauthenticated (401) keeps item in queue
    const flushed401 = await flushPendingIncompletePayments({ onLog: (msg) => logs.push(msg) });
    expect(flushed401).toBe(0);
    expect(fetchCalls.length).toBe(1);
    expect(getPendingIncompletePayments().length).toBe(1);

    // Flushing after login (200) calls /reconcile with txid and drains the queue
    nextStatus = 200;
    const flushed200 = await flushPendingIncompletePayments({
      headers: { 'X-Guest-Checkout-Token': 'guest_tok_test' },
      onLog: (msg) => logs.push(msg),
    });
    expect(flushed200).toBe(1);
    expect(fetchCalls.length).toBe(2);
    expect(fetchCalls[1].url).toContain('/api/v1/payments/pi_pre_login_1/reconcile');
    expect(fetchCalls[1].method).toBe('POST');
    expect(fetchCalls[1].body).toContain('tx_pre_login_abc');
    expect(getPendingIncompletePayments()).toEqual([]);
  });

  it('derives dynamic UI copy for Mainnet, Testnet Live, Testnet Sandbox, and loading states', () => {
    const mainnetCopy = getNetworkCopy('mainnet');
    expect(mainnetCopy.isMainnet).toBe(true);
    expect(mainnetCopy.isTestnet).toBe(false);
    expect(mainnetCopy.isSandbox).toBe(false);
    expect(mainnetCopy.networkShortLabel).toBe('Pi Network Mainnet');
    expect(mainnetCopy.marketplaceAccessSubtitle).toContain('Mainnet marketplace');
    expect(mainnetCopy.marketplaceAccessSubtitle).not.toContain('Testnet');
    expect(mainnetCopy.buyerAccountDescription).toContain('pay with Pi Mainnet');
    expect(mainnetCopy.footerNetworkLine).toContain('Pi Network Mainnet');
    expect(mainnetCopy.storeEnvironment).toBe('MAINNET');
    expect(mainnetCopy.storeEnvironmentLabel).toBe('Mainnet');

    const testnetLiveCopy = getNetworkCopy('testnet_live');
    expect(testnetLiveCopy.isMainnet).toBe(false);
    expect(testnetLiveCopy.isTestnet).toBe(true);
    expect(testnetLiveCopy.isSandbox).toBe(false);
    expect(testnetLiveCopy.marketplaceAccessSubtitle).toContain('Testnet marketplace');
    expect(testnetLiveCopy.buyerAccountDescription).toContain('settle via Pi Testnet');
    expect(testnetLiveCopy.buyerAccountDescription).not.toContain('Sandbox');
    expect(testnetLiveCopy.footerNetworkLine).toContain('Pi Network Testnet');
    expect(testnetLiveCopy.storeEnvironment).toBe('TESTNET');

    const sandboxCopy = getNetworkCopy('testnet_sandbox');
    expect(sandboxCopy.isMainnet).toBe(false);
    expect(sandboxCopy.isTestnet).toBe(true);
    expect(sandboxCopy.isSandbox).toBe(true);
    expect(sandboxCopy.buyerAccountDescription).toContain('Pi Testnet Sandbox');
    expect(sandboxCopy.storeEnvironment).toBe('TESTNET');

    const neutralCopy = getNetworkCopy(null);
    expect(neutralCopy.isMainnet).toBe(false);
    expect(neutralCopy.isTestnet).toBe(false);
    expect(neutralCopy.marketplaceAccessSubtitle).not.toContain('Testnet');
    expect(neutralCopy.footerNetworkLine).not.toContain('Testnet');
  });

  it('fails closed to Mainnet config on Mainnet hostnames when public config fetch falls back', () => {
    (globalThis as { window?: unknown }).window = {
      location: {
        origin: 'https://pi-trade-connect.site',
        hostname: 'pi-trade-connect.site',
      },
    };
    const mainnetFallback = resolveFallbackPublicConfig();
    expect(mainnetFallback.piNetworkMode).toBe('mainnet');
    expect(mainnetFallback.piSdkSandboxMode).toBe(false);
    expect(mainnetFallback.sandboxHarnessActive).toBe(false);
    expect(mainnetFallback.piOauthCallbackUrl).toBe('https://pi-trade-connect.site/signin/callback');

    (globalThis as { window?: unknown }).window = {
      location: {
        origin: 'https://pi-app-mainnet.example.workers.dev',
        hostname: 'pi-app-mainnet.example.workers.dev',
      },
    };
    const workersMainnetFallback = resolveFallbackPublicConfig();
    expect(workersMainnetFallback.piNetworkMode).toBe('mainnet');
    expect(workersMainnetFallback.piSdkSandboxMode).toBe(false);
    expect(workersMainnetFallback.sandboxHarnessActive).toBe(false);

    (globalThis as { window?: unknown }).window = {
      location: {
        origin: 'https://testnet.pi-trade-connect.site',
        hostname: 'testnet.pi-trade-connect.site',
      },
    };
    const testnetFallback = resolveFallbackPublicConfig();
    expect(testnetFallback.piNetworkMode).toBe('testnet_live');
    expect(testnetFallback.piSdkSandboxMode).toBe(true);
    expect(testnetFallback.sandboxHarnessActive).toBe(false);

    (globalThis as { window?: unknown }).window = {
      location: {
        origin: 'http://localhost:3000',
        hostname: 'localhost',
      },
    };
    const localFallback = resolveFallbackPublicConfig();
    expect(localFallback.piNetworkMode).toBe('testnet_sandbox');
    expect(localFallback.piSdkSandboxMode).toBe(true);
    expect(localFallback.sandboxHarnessActive).toBe(true);

    const mainnetSecurityMsg = formatWebAuthnBrowserError(
      { name: 'SecurityError' },
      'https://pi-trade-connect.site'
    );
    expect(mainnetSecurityMsg).toContain('https://pi-trade-connect.site');
    expect(mainnetSecurityMsg).not.toContain('testnet.pi-trade-connect.site');
  });
});
