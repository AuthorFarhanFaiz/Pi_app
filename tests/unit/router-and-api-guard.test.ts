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
});
