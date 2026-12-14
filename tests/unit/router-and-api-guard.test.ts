import { afterEach, describe, expect, it, vi } from 'vitest';
import http from 'node:http';
import { openConfiguredDatabase } from '../../packages/payment-core/src/db.ts';
import { createApiApp } from '../../apps/api/src/app.ts';
import { parsePathToRoute, routeToPath } from '../../src/lib/router.ts';
import { ApiError, apiRequest, asArray } from '../../src/lib/api.ts';

describe('SPA Router & Black-Screen Prevention Guards', () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it('maps canonical routes, aliases, subTabs, and 404 fallbacks accurately', () => {
    expect(parsePathToRoute('/')).toEqual({ page: 'home' });
    expect(parsePathToRoute('/explore')).toEqual({ page: 'explore' });
    expect(parsePathToRoute('/marketplace')).toEqual({ page: 'listings', subTab: 'catalog' });
    expect(parsePathToRoute('/live-catalog')).toEqual({ page: 'listings', subTab: 'catalog' });
    expect(parsePathToRoute('/marketplace', '?tab=matching')).toEqual({ page: 'listings', subTab: 'matching' });
    expect(parsePathToRoute('/woocommerce')).toEqual({ page: 'woocommerce' });
    expect(parsePathToRoute('/developers')).toEqual({ page: 'api-docs' });
    expect(parsePathToRoute('/docs')).toEqual({ page: 'api-docs' });
    expect(parsePathToRoute('/pricing')).toEqual({ page: 'pricing' });
    expect(parsePathToRoute('/login')).toEqual({ page: 'register', subTab: 'login' });
    expect(parsePathToRoute('/transactions/disputes')).toEqual({ page: 'transactions', subTab: 'disputes' });
    expect(parsePathToRoute('/transactions/favorites')).toEqual({ page: 'transactions', subTab: 'favorites' });
    expect(parsePathToRoute('/transactions/invoices')).toEqual({ page: 'transactions', subTab: 'invoices' });
    expect(parsePathToRoute('/merchant-dashboard')).toEqual({ page: 'merchant-dashboard', subTab: undefined });
    expect(parsePathToRoute('/admin')).toEqual({ page: 'admin' });
    expect(parsePathToRoute('/security')).toEqual({ page: 'security' });
    expect(parsePathToRoute('/help')).toEqual({ page: 'help' });
    expect(parsePathToRoute('/privacy')).toEqual({ page: 'privacy' });
    expect(parsePathToRoute('/terms')).toEqual({ page: 'terms' });
    expect(parsePathToRoute('/contact')).toEqual({ page: 'contact' });
    expect(parsePathToRoute('/some-unknown-page')).toEqual({ page: 'not-found' });

    expect(routeToPath('explore')).toBe('/explore');
    expect(routeToPath('listings', 'matching')).toBe('/marketplace?tab=matching');
    expect(routeToPath('transactions', 'disputes')).toBe('/transactions/disputes');
  });

  it('rejects HTTP 200 HTML SPA fallback responses with API_BACKEND_UNREACHABLE instead of returning corrupt objects', async () => {
    globalThis.fetch = vi.fn().mockResolvedValue(
      new Response('<!doctype html><html><body>SPA shell</body></html>', {
        status: 200,
        headers: { 'content-type': 'text/html; charset=utf-8' },
      })
    );

    await expect(apiRequest('/api/v1/plans')).rejects.toMatchObject({
      name: 'ApiError',
      code: 'API_BACKEND_UNREACHABLE',
      status: 503,
    });
  });

  it('guarantees asArray safely normalizes non-array values without throwing', () => {
    expect(asArray(undefined)).toEqual([]);
    expect(asArray(null)).toEqual([]);
    expect(asArray({ message: '<!doctype html>' })).toEqual([]);
    expect(asArray([1, 2])).toEqual([1, 2]);
  });

  it('returns structured JSON 404 from Express for unmapped /api endpoints', async () => {
    const db = openConfiguredDatabase(':memory:');
    const { app } = createApiApp({ db });
    const server = await new Promise<http.Server>((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    const addr = server.address() as { port: number };
    try {
      const res = await fetch(`http://127.0.0.1:${addr.port}/api/v1/nonexistent-endpoint`);
      expect(res.status).toBe(404);
      expect(res.headers.get('content-type')).toContain('application/json');
      const body = (await res.json()) as { error: string };
      expect(body.error).toBe('API_ENDPOINT_NOT_FOUND');
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      db.close();
    }
  });

  it('clears CSRF token and emits onAuthInvalidation on 401 UNAUTHORIZED/SESSION_IDLE_EXPIRED but skips login and 503', async () => {
    const apiMod = await import('../../src/lib/api.ts');
    const events: Array<{ code: string; status: number; path: string }> = [];
    const unsubscribe = apiMod.onAuthInvalidation((evt) => events.push(evt));

    try {
      apiMod.setCsrfToken('active-csrf-token-123');
      globalThis.fetch = vi.fn().mockResolvedValue(
        new Response(JSON.stringify({ error: 'SESSION_IDLE_EXPIRED', message: 'Expired' }), {
          status: 401,
          headers: { 'content-type': 'application/json' },
        })
      );

      await expect(apiMod.apiRequest('/api/v1/merchants/dashboard')).rejects.toMatchObject({
        code: 'SESSION_IDLE_EXPIRED',
        status: 401,
      });
      expect(apiMod.getCsrfToken()).toBe('');
      expect(events).toEqual([
        { code: 'SESSION_IDLE_EXPIRED', status: 401, path: '/api/v1/merchants/dashboard' },
      ]);

      // 503 AUTH_SERVICE_UNAVAILABLE must NOT invalidate local CSRF/session state
      apiMod.setCsrfToken('active-csrf-token-456');
      globalThis.fetch = vi.fn().mockResolvedValue(
        new Response(JSON.stringify({ error: 'AUTH_SERVICE_UNAVAILABLE', message: 'DB timeout' }), {
          status: 503,
          headers: { 'content-type': 'application/json' },
        })
      );
      await expect(apiMod.apiRequest('/api/v1/auth/sessions')).rejects.toMatchObject({
        code: 'AUTH_SERVICE_UNAVAILABLE',
        status: 503,
      });
      expect(apiMod.getCsrfToken()).toBe('active-csrf-token-456');
      expect(events.length).toBe(1);

      // Failed /login 401 should NOT trigger global auth invalidation banner
      globalThis.fetch = vi.fn().mockResolvedValue(
        new Response(JSON.stringify({ error: 'UNAUTHORIZED', message: 'Bad login' }), {
          status: 401,
          headers: { 'content-type': 'application/json' },
        })
      );
      await expect(
        apiMod.apiRequest('/api/v1/auth/login', { method: 'POST', body: JSON.stringify({}) })
      ).rejects.toMatchObject({ status: 401 });
      expect(events.length).toBe(1);
    } finally {
      unsubscribe();
      apiMod.setCsrfToken('');
    }
  });

  it('attaches X-Session-Token for embedded WebView sessions, clears it on 401, and preserves it on 503', async () => {
    const apiMod = await import('../../src/lib/api.ts');
    let capturedSessionHeader: string | null = null;

    try {
      apiMod.setCsrfToken('wv-csrf-1');
      apiMod.setWebViewSessionToken('ptc_ses_webview_regression_token');

      globalThis.fetch = vi.fn().mockImplementation(async (_url, init?: RequestInit) => {
        capturedSessionHeader = new Headers(init?.headers).get('X-Session-Token');
        return new Response(JSON.stringify({ authenticated: true }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      });

      const okRes = await apiMod.apiRequest<{ authenticated: boolean }>('/api/v1/auth/me');
      expect(okRes.authenticated).toBe(true);
      expect(capturedSessionHeader).toBe('ptc_ses_webview_regression_token');

      // 503 must preserve the WebView session token
      globalThis.fetch = vi.fn().mockResolvedValue(
        new Response(JSON.stringify({ error: 'AUTH_SERVICE_UNAVAILABLE', message: 'Temporary D1 issue' }), {
          status: 503,
          headers: { 'content-type': 'application/json' },
        })
      );
      await expect(apiMod.apiRequest('/api/v1/merchants/dashboard')).rejects.toMatchObject({ status: 503 });
      expect(apiMod.getWebViewSessionToken()).toBe('ptc_ses_webview_regression_token');

      // 401 UNAUTHORIZED on a passive request (e.g., guest Pi checkout optional /pi-verify or incomplete-payment reconcile) must NOT clear tokens or trigger global logout
      const passiveEvents: Array<{ code: string; status: number; path: string }> = [];
      const unsubPassive = apiMod.onAuthInvalidation((evt) => passiveEvents.push(evt));
      try {
        globalThis.fetch = vi.fn().mockResolvedValue(
          new Response(JSON.stringify({ error: 'UNAUTHORIZED', message: 'Guest session' }), {
            status: 401,
            headers: { 'content-type': 'application/json' },
          })
        );
        await expect(
          apiMod.apiRequest('/api/v1/auth/pi-verify', {
            method: 'POST',
            headers: { 'X-Session-Passive': '1' },
            body: JSON.stringify({ accessToken: 'tok_guest' }),
          })
        ).rejects.toMatchObject({ status: 401 });
        expect(passiveEvents.length).toBe(0);
        expect(apiMod.getWebViewSessionToken()).toBe('ptc_ses_webview_regression_token');
        expect(apiMod.getCsrfToken()).toBe('wv-csrf-1');
      } finally {
        unsubPassive();
      }

      // 401 UNAUTHORIZED on protected non-passive endpoint must clear both CSRF and WebView session tokens
      globalThis.fetch = vi.fn().mockResolvedValue(
        new Response(JSON.stringify({ error: 'UNAUTHORIZED', message: 'Revoked' }), {
          status: 401,
          headers: { 'content-type': 'application/json' },
        })
      );
      await expect(apiMod.apiRequest('/api/v1/merchants/dashboard')).rejects.toMatchObject({ status: 401 });
      expect(apiMod.getWebViewSessionToken()).toBe('');
      expect(apiMod.getCsrfToken()).toBe('');
    } finally {
      apiMod.setWebViewSessionToken('');
      apiMod.setCsrfToken('');
    }
  });
});


