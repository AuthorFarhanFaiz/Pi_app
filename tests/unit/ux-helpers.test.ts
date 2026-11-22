import { describe, expect, it } from 'vitest';
import { ApiError } from '../../src/lib/api.ts';
import { formatUserError } from '../../src/lib/errors.ts';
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

describe('UX Formatting, Error Translation & Friendly Route Aliases', () => {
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

  it('translates known API error codes to helpful user guidance', () => {
    const authErr = new ApiError('INVALID_CREDENTIALS', { status: 401, code: 'INVALID_CREDENTIALS' });
    expect(formatUserError(authErr)).toContain('email or password');

    const stepUpErr = new ApiError('WEBAUTHN_STEP_UP_REQUIRED', { status: 403, code: 'WEBAUTHN_STEP_UP_REQUIRED' });
    expect(formatUserError(stepUpErr)).toContain('100 Pi');

    expect(formatUserError(new Error('Failed to fetch'))).toContain('Network connection interrupted');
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
});
