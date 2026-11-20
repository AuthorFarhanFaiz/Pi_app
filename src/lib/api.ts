let csrfTokenStore = '';

export function setCsrfToken(token: string) {
  csrfTokenStore = token || '';
}

export function getCsrfToken(): string {
  return csrfTokenStore;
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

  const res = await fetch(path, {
    ...options,
    headers,
    credentials: 'include',
  });

  const text = await res.text();
  let data: unknown = null;
  try {
    data = text ? JSON.parse(text) : {};
  } catch {
    data = { message: text };
  }

  if (!res.ok) {
    const errObj = data as { message?: string; error?: string; reasons?: string[] };
    const msg =
      (errObj.reasons && errObj.reasons.join('; ')) ||
      errObj.message ||
      errObj.error ||
      `Request failed (${res.status})`;
    throw new ApiError(msg, {
      code: errObj.error,
      status: res.status,
      payload: errObj as Record<string, unknown>,
    });
  }

  return data as T;
}

export interface AuthUser {
  id: string;
  email: string;
  fullName: string;
  role: 'BUYER' | 'MERCHANT' | 'ADMIN' | 'SUPER_ADMIN';
  emailVerified: boolean;
  mfaEnabled?: boolean;
  mfaSetupRequired?: boolean;
  piUid?: string | null;
  piUsername?: string | null;
  merchantId?: string;
  businessName?: string;
  merchantVerificationStatus?: string;
  planTier?: string;
}

export type PageRoute =
  | 'home'
  | 'how-it-works'
  | 'register'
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
  | 'admin';
