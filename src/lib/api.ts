let csrfTokenStore = '';

export function setCsrfToken(token: string) {
  csrfTokenStore = token || '';
}

export function getCsrfToken(): string {
  return csrfTokenStore;
}

export interface AuthInvalidationEvent {
  code: 'UNAUTHORIZED' | 'SESSION_IDLE_EXPIRED';
  status: number;
  path: string;
}

type AuthInvalidationListener = (event: AuthInvalidationEvent) => void;
const authInvalidationListeners = new Set<AuthInvalidationListener>();

export function onAuthInvalidation(listener: AuthInvalidationListener): () => void {
  authInvalidationListeners.add(listener);
  return () => {
    authInvalidationListeners.delete(listener);
  };
}

function isPublicOrLoginAuthPath(path: string): boolean {
  const clean = path.split('?')[0];
  return (
    clean === '/api/v1/auth/login' ||
    clean === '/api/v1/auth/register' ||
    clean === '/api/v1/auth/pi-sdk' ||
    clean === '/api/v1/auth/pi-oauth/complete' ||
    clean === '/api/v1/auth/passkey/authenticate' ||
    clean === '/api/v1/auth/logout'
  );
}


const RAW_API_BASE =
  typeof import.meta !== 'undefined' && import.meta.env && typeof import.meta.env.VITE_API_BASE_URL === 'string'
    ? import.meta.env.VITE_API_BASE_URL.trim().replace(/\/+$/, '')
    : '';

export function resolveApiUrl(path: string): string {
  if (/^https?:\/\//i.test(path)) return path;
  if (RAW_API_BASE && path.startsWith('/')) {
    return `${RAW_API_BASE}${path}`;
  }
  return path;
}

export function asArray<T = unknown>(value: unknown): T[] {
  return Array.isArray(value) ? (value as T[]) : [];
}

export class ApiError extends Error {
  code?: string;
  status?: number;
  payload?: Record<string, unknown>;

  constructor(message: string, opts?: { code?: string; status?: number; payload?: Record<string, unknown> }) {
    super(message);
    this.name = 'ApiError';
    this.code = opts?.code;
    this.status = opts?.status;
    this.payload = opts?.payload;
  }
}

export async function apiRequest<T = unknown>(
  path: string,
  options: RequestInit = {}
): Promise<T> {
  const headers = new Headers(options.headers || {});
  if (!headers.has('Content-Type') && options.body) {
    headers.set('Content-Type', 'application/json');
  }
  headers.set('Accept', 'application/json');
  if (csrfTokenStore && options.method && !['GET', 'HEAD', 'OPTIONS'].includes(options.method.toUpperCase())) {
    headers.set('X-CSRF-Token', csrfTokenStore);
  }

  let res: Response;
  try {
    res = await fetch(resolveApiUrl(path), {
      ...options,
      headers,
      credentials: 'include',
    });
  } catch (networkErr) {
    throw new ApiError(
      networkErr instanceof Error && networkErr.message
        ? `Network error reaching API backend: ${networkErr.message}`
        : 'Network error reaching API backend.',
      { code: 'API_NETWORK_ERROR', status: 0 }
    );
  }

  const contentType = (res.headers.get('content-type') || '').toLowerCase();
  const text = await res.text();
  const trimmed = text.trim();
  const looksLikeHtml =
    contentType.includes('text/html') ||
    trimmed.startsWith('<!doctype') ||
    trimmed.startsWith('<!DOCTYPE') ||
    trimmed.startsWith('<html');

  if (looksLikeHtml) {
    throw new ApiError(
      'Backend API service is unavailable at this origin (received HTML page instead of JSON). Verify your Cloudflare Worker + D1 deployment or local server.',
      {
        code: 'API_BACKEND_UNREACHABLE',
        status: res.ok ? 503 : res.status,
      }
    );
  }

  let data: unknown = null;
  try {
    data = trimmed ? JSON.parse(trimmed) : {};
  } catch {
    throw new ApiError(
      `Invalid JSON response received from API (${res.status}).`,
      {
        code: 'API_INVALID_JSON',
        status: res.status,
      }
    );
  }

  if (!res.ok) {
    const errObj = (data && typeof data === 'object' ? data : {}) as {
      message?: string;
      error?: string;
      reasons?: string[];
    };
    if (
      res.status === 401 &&
      (errObj.error === 'UNAUTHORIZED' || errObj.error === 'SESSION_IDLE_EXPIRED') &&
      !isPublicOrLoginAuthPath(path)
    ) {
      setCsrfToken('');
      for (const listener of authInvalidationListeners) {
        try {
          listener({ code: errObj.error, status: res.status, path });
        } catch {
          // ignore listener errors
        }
      }
    }
    const msg =
      (Array.isArray(errObj.reasons) && errObj.reasons.join('; ')) ||
      errObj.message ||
      errObj.error ||
      `Request failed (${res.status})`;
    throw new ApiError(msg, {
      code: errObj.error,
      status: res.status,
      payload: errObj as Record<string, unknown>,
    });
  }

  return (data ?? {}) as T;
}

export async function triggerVerifiedDownload(
  downloadPath: string,
  filename: string
): Promise<{ ok: boolean; error?: string }> {
  try {
    const res = await fetch(resolveApiUrl(downloadPath), { credentials: 'include' });
    const contentType = (res.headers.get('content-type') || '').toLowerCase();
    if (!res.ok || contentType.includes('text/html') || contentType.includes('application/json')) {
      let reason = `Archive ${filename} is not served on this origin yet (upload deliverables to Cloudflare R2 STORAGE_BUCKET or run npm run package:zips locally).`;
      if (contentType.includes('application/json')) {
        const json = (await res.json().catch(() => null)) as { message?: string } | null;
        if (json?.message) reason = json.message;
      }
      return { ok: false, error: reason };
    }
    const blob = await res.blob();
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = filename;
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    return { ok: true };
  } catch (err) {
    return { ok: false, error: (err as Error).message || 'Download failed.' };
  }
}

export interface AuthUser {
  id: string;
  email: string | null;
  fullName: string;
  role: 'BUYER' | 'MERCHANT' | 'ADMIN' | 'SUPER_ADMIN';
  emailVerified: boolean;
  hasPassword?: boolean;
  mfaEnabled?: boolean;
  mfaSetupRequired?: boolean;
  recoveryCodesRemaining?: number;
  piUid?: string | null;
  piUsername?: string | null;
  piWalletAddress?: string | null;
  piLinkedAt?: string | null;
  merchantId?: string;
  businessName?: string;
  merchantVerificationStatus?: string;
  planTier?: string;
}

export type PageRoute =
  | 'home'
  | 'ai'
  | 'explore'
  | 'how-it-works'
  | 'register'
  | 'signin-callback'
  | 'listings'
  | 'checkout'
  | 'confirmation'
  | 'transactions'
  | 'merchant-dashboard'
  | 'woocommerce'
  | 'api-docs'
  | 'pricing'
  | 'help'
  | 'security'
  | 'privacy'
  | 'terms'
  | 'contact'
  | 'not-found'
  | 'admin';
