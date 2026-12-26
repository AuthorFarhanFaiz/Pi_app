import type { WorkerEnv } from './types.ts';

const RESEND_ENDPOINT = 'https://api.resend.com/emails';
const SUPPORT_FALLBACK = 'support@pi-trade-connect.site';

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

function buildBrandedEmail(
  env: WorkerEnv,
  options: {
    preheader: string;
    eyebrow: string;
    title: string;
    greeting: string;
    paragraphs: string[];
    actionLabel: string;
    actionUrl: string;
    expiry: string;
    securityNote: string;
  }
): string {
  const appOrigin = new URL(env.APP_URL || 'https://testnet.pi-trade-connect.site').origin;
  const logoUrl = safeAppUrl(env, '/email-logo.jpg');
  const supportEmail = escapeHtml(env.SUPPORT_EMAIL?.trim() || SUPPORT_FALLBACK);
  const paragraphs = options.paragraphs
    .map((paragraph) => `<p style="margin:0 0 14px;color:#475569;font-size:15px;line-height:1.7;">${paragraph}</p>`)
    .join('');

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <meta name="color-scheme" content="light">
  <title>${escapeHtml(options.title)} | TRADE CONNECT PI</title>
</head>
<body style="margin:0;padding:0;background:#f3f6fb;font-family:Arial,Helvetica,sans-serif;color:#14213d;">
  <div style="display:none;max-height:0;overflow:hidden;opacity:0;color:transparent;">${escapeHtml(options.preheader)}</div>
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="background:#f3f6fb;padding:32px 12px;">
    <tr><td align="center">
      <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="max-width:600px;background:#ffffff;border:1px solid #e5eaf2;border-radius:18px;overflow:hidden;">
        <tr><td align="center" style="padding:30px 28px 22px;background:#ffffff;">
          <a href="${escapeHtml(appOrigin)}" style="text-decoration:none;display:inline-block;">
            <img src="${escapeHtml(logoUrl)}" width="112" height="112" alt="TRADE CONNECT PI official shopping bag logo" style="display:block;width:112px;height:112px;max-width:112px;border:0;outline:none;text-decoration:none;object-fit:contain;">
          </a>
          <div style="padding-top:12px;color:#1456c0;font-size:19px;font-weight:700;letter-spacing:1.4px;">TRADE CONNECT PI</div>
          <div style="padding-top:6px;color:#8190a7;font-size:11px;font-weight:700;letter-spacing:1.8px;">GLOBAL PI COMMERCE</div>
        </td></tr>
        <tr><td style="padding:0 34px;"><div style="height:1px;background:#e8edf5;"></div></td></tr>
        <tr><td style="padding:30px 34px 34px;">
          <div style="margin-bottom:12px;color:#2563c9;font-size:11px;font-weight:700;letter-spacing:1.6px;text-transform:uppercase;">${escapeHtml(options.eyebrow)}</div>
          <h1 style="margin:0 0 18px;color:#14213d;font-size:26px;line-height:1.25;font-weight:700;">${escapeHtml(options.title)}</h1>
          <p style="margin:0 0 14px;color:#26364f;font-size:16px;line-height:1.6;">Hello ${escapeHtml(options.greeting)},</p>
          ${paragraphs}
          <table role="presentation" cellspacing="0" cellpadding="0" border="0" style="margin:26px 0 20px;">
            <tr><td align="center" bgcolor="#1764d8" style="border-radius:9px;">
              <a href="${escapeHtml(options.actionUrl)}" style="display:inline-block;padding:15px 25px;color:#ffffff;font-size:15px;font-weight:700;text-decoration:none;border-radius:9px;">${escapeHtml(options.actionLabel)}</a>
            </td></tr>
          </table>
          <p style="margin:0 0 8px;color:#64748b;font-size:13px;line-height:1.65;">${escapeHtml(options.expiry)}</p>
          <div style="margin:22px 0;padding:15px 16px;background:#f5f8fd;border:1px solid #e5edf8;border-radius:10px;">
            <p style="margin:0;color:#475569;font-size:13px;line-height:1.65;">${escapeHtml(options.securityNote)}</p>
          </div>
          <p style="margin:0;color:#64748b;font-size:13px;line-height:1.7;">If the button does not work, copy and paste this link into your browser:</p>
          <p style="margin:8px 0 0;word-break:break-all;font-size:12px;line-height:1.6;"><a href="${escapeHtml(options.actionUrl)}" style="color:#1764d8;">${escapeHtml(options.actionUrl)}</a></p>
        </td></tr>
        <tr><td style="padding:22px 34px;background:#f8fafd;border-top:1px solid #e8edf5;">
          <p style="margin:0 0 7px;color:#334155;font-size:12px;line-height:1.6;font-weight:700;">Need help?</p>
          <p style="margin:0 0 12px;color:#64748b;font-size:12px;line-height:1.6;">Contact <a href="mailto:${supportEmail}" style="color:#1764d8;text-decoration:none;">${supportEmail}</a>.</p>
          <p style="margin:0;color:#94a3b8;font-size:11px;line-height:1.6;">© TRADE CONNECT PI · Global Pi commerce infrastructure</p>
          <p style="margin:5px 0 0;color:#94a3b8;font-size:11px;line-height:1.6;">This is an automated account-security message. Please do not reply directly.</p>
        </td></tr>
      </table>
    </td></tr>
  </table>
</body>
</html>`;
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
      reply_to: env.SUPPORT_EMAIL?.trim() || SUPPORT_FALLBACK,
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
    subject: 'Confirm your email to activate your TRADE CONNECT PI account',
    html: buildBrandedEmail(env, {
      preheader: 'One quick step to activate your TRADE CONNECT PI account.',
      eyebrow: 'Account verification',
      title: 'Verify your email address',
      greeting: safeName,
      paragraphs: [
        'Thanks for creating a TRADE CONNECT PI account. Confirm your email address to activate your account and continue to the marketplace.',
      ],
      actionLabel: 'Verify My Email',
      actionUrl: url,
      expiry: 'For your security, this verification link expires in 30 minutes and can be used only once.',
      securityNote: 'Did not create this account? You can safely ignore this email. Your account will remain unverified.',
    }),
    text: `Hello ${name},

Thanks for creating a TRADE CONNECT PI account. Confirm your email address to activate your account and continue to the marketplace.

Verify your email: ${url}

For your security, this link expires in 30 minutes and can be used only once. If you did not create this account, ignore this email.

Need help? Contact ${env.SUPPORT_EMAIL?.trim() || SUPPORT_FALLBACK}.

TRADE CONNECT PI · Global Pi commerce infrastructure`,
  };
}

export function buildPasswordResetEmail(env: WorkerEnv, token: string, name: string) {
  const url = safeAppUrl(env, `/register#resetPassword=${encodeURIComponent(token)}`);
  const safeName = escapeHtml(name);
  return {
    to: '',
    subject: 'Password reset link for your TRADE CONNECT PI account',
    html: buildBrandedEmail(env, {
      preheader: 'Use the secure link to choose a new TRADE CONNECT PI password.',
      eyebrow: 'Account security',
      title: 'Reset your password',
      greeting: safeName,
      paragraphs: [
        'We received a request to reset the password for your TRADE CONNECT PI account. Use the button below to choose a new password.',
      ],
      actionLabel: 'Reset My Password',
      actionUrl: url,
      expiry: 'This password reset link expires in 30 minutes and can be used only once.',
      securityNote: 'If you did not request a password reset, ignore this email. Your current password will remain unchanged. For your protection, never share this link with anyone.',
    }),
    text: `Hello ${name},

We received a request to reset the password for your TRADE CONNECT PI account. Use the secure link below to choose a new password.

Reset your password: ${url}

This link expires in 30 minutes and can be used only once. If you did not request this reset, ignore this email; your current password will remain unchanged.

Need help? Contact ${env.SUPPORT_EMAIL?.trim() || SUPPORT_FALLBACK}.

TRADE CONNECT PI · Global Pi commerce infrastructure`,
  };
}
