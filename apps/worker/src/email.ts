import type { WorkerEnv } from './types.ts';

const RESEND_ENDPOINT = 'https://api.resend.com/emails';

export interface TransactionalEmail {
  to: string;
  subject: string;
  html: string;
  text: string;
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (char) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  })[char] || char);
}

function safeAppUrl(env: WorkerEnv, path: string): string {
  const configured = (env.APP_URL || 'https://testnet.pi-trade-connect.site').trim();
  let base: URL;
  try {
    base = new URL(configured);
  } catch {
    throw new Error('EMAIL_APP_URL_MUST_USE_APPROVED_APPLICATION_ORIGIN');
  }

  const isTestnet = base.hostname === 'testnet.pi-trade-connect.site';
  const isMainnet = base.hostname === 'pi-trade-connect.site';
  const isLocal = base.hostname === 'localhost' || base.hostname === '127.0.0.1';
  const isAllowedHost = isTestnet || isMainnet || isLocal;
  const isAllowedProtocol = base.protocol === 'https:' || (isLocal && base.protocol === 'http:');

  // APP_URL must be a bare approved origin. Reject paths, credentials, query,
  // fragments, and arbitrary preview hosts so links cannot be redirected.
  if (
    !isAllowedHost ||
    !isAllowedProtocol ||
    base.username ||
    base.password ||
    (base.pathname !== '/' && base.pathname !== '') ||
    base.search ||
    base.hash
  ) {
    throw new Error('EMAIL_APP_URL_MUST_USE_APPROVED_APPLICATION_ORIGIN');
  }

  return new URL(path, base.origin).toString();
}

export async function sendTransactionalEmail(
  env: WorkerEnv,
  message: TransactionalEmail
): Promise<boolean> {
  const apiKey = env.RESEND_API_KEY?.trim();
  const from = env.EMAIL_FROM?.trim();
  if (!apiKey || !from) return false;

  const response = await fetch(RESEND_ENDPOINT, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      from,
      to: [message.to],
      reply_to: env.SUPPORT_EMAIL?.trim() || 'support@pi-trade-connect.site',
      subject: message.subject,
      html: message.html,
      text: message.text,
    }),
  });

  if (!response.ok) {
    // Provider response bodies may contain recipient or account metadata. Never
    // include them in thrown errors or application logs.
    throw new Error(`RESEND_DELIVERY_FAILED:${response.status}`);
  }
  return true;
}

export function buildVerificationEmail(env: WorkerEnv, token: string, name: string) {
  const url = safeAppUrl(env, `/register#verifyEmail=${encodeURIComponent(token)}`);
  const safeName = escapeHtml(name);
  return {
    to: '',
    subject: 'Verify your TRADE CONNECT PI email',
    html: `<!doctype html><html><body style="font-family:Arial,sans-serif;color:#172033"><h2>Verify your email</h2><p>Hello ${safeName},</p><p>Confirm your email address to activate your TRADE CONNECT PI account.</p><p><a href="${escapeHtml(url)}">Verify email address</a></p><p>This link expires in 30 minutes and can be used once.</p><p>If you did not create this account, ignore this email.</p></body></html>`,
    text: `Hello ${name}, verify your TRADE CONNECT PI email: ${url}\\nThis link expires in 30 minutes and can be used once. If you did not create this account, ignore this email.`,
  };
}

export function buildPasswordResetEmail(env: WorkerEnv, token: string, name: string) {
  const url = safeAppUrl(env, `/register#resetPassword=${encodeURIComponent(token)}`);
  const safeName = escapeHtml(name);
  return {
    to: '',
    subject: 'Reset your TRADE CONNECT PI password',
    html: `<!doctype html><html><body style="font-family:Arial,sans-serif;color:#172033"><h2>Password reset</h2><p>Hello ${safeName},</p><p>A password reset was requested for your account.</p><p><a href="${escapeHtml(url)}">Reset password</a></p><p>This link expires in 30 minutes and can be used once. If you did not request this, ignore this email.</p></body></html>`,
    text: `Hello ${name}, reset your TRADE CONNECT PI password: ${url}\\nThis link expires in 30 minutes and can be used once. If you did not request this, ignore this email.`,
  };
}
