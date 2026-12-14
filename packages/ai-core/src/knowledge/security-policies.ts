import type { KnowledgeArticle } from './types.ts';

export const SECURITY_POLICIES_ARTICLES: KnowledgeArticle[] = [
  {
    id: 'sec-auth-crypto',
    category: 'security_policies',
    categoryLabel: 'Security Policies',
    title: 'Authentication, Cryptography, WebAuthn Step-Up & AI Read-Only Guardrails',
    sourceDoc: 'apps/worker/src/crypto.ts / apps/worker/src/security.ts',
    audience: ['GUEST', 'BUYER', 'MERCHANT', 'ADMIN'],
    keywords: ['security', 'password', 'pbkdf2', 'aes', 'webauthn', 'passkey', 'csrf', '2fa', 'idor', 'ssrf', 'ai', 'read-only'],
    summary: 'Core platform cryptography, passkey step-up above 100 Pi, CSRF protection, and read-only AI policy.',
    content: [
      'Passwords & Credentials: Passwords use Web Crypto PBKDF2-SHA256 with unique per-user salts. Stored merchant webhook secrets and TOTP secrets are encrypted with AES-256-GCM (CREDENTIAL_ENCRYPTION_KEY) supporting zero-downtime legacy key rotation.',
      'Sessions & CSRF: Cookie sessions (ptc_session) are HttpOnly, Secure, SameSite=None, Partitioned on HTTPS (SameSite=Lax on local HTTP), paired with HMAC-SHA256 signed X-CSRF-Token headers on mutations, automatic idle expiration, and a scoped sessionStorage fallback exclusively for embedded Pi Browser WebViews.',
      'High-Value WebAuthn Step-Up: Signed-in users with registered biometric/hardware passkeys attempting orders >= 100 Pi must pass a recent WebAuthn assertion within 15 minutes.',
      'AI Security Boundary: TRADE CONNECT AI is strictly read-only, runs server-side only, never exposes API keys to browsers, never runs arbitrary SQL, and limits data context strictly to the authenticated caller role and user ID.',
    ].join('\n'),
  },
];
