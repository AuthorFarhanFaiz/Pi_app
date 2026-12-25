import type { WorkerEnv } from '../../apps/worker/src/types.ts';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  buildPasswordResetEmail,
  buildVerificationEmail,
  sendTransactionalEmail,
} from '../../apps/worker/src/email.ts';

const baseEnv = {
  APP_URL: 'https://testnet.pi-trade-connect.site',
  EMAIL_FROM: 'TRADE CONNECT PI <no-reply@pi-trade-connect.site>',
  SUPPORT_EMAIL: 'support@pi-trade-connect.site',
  RESEND_API_KEY: 'test_resend_key',
} as unknown as WorkerEnv;

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('transactional email delivery', () => {
  it('builds an expiring verification link on the Testnet application origin', () => {
    const email = buildVerificationEmail(baseEnv, 'opaque-token', '<Farhan>');
    expect(email.subject).toContain('Verify');
    expect(email.text).toContain('https://testnet.pi-trade-connect.site/register#verifyEmail=opaque-token');
    expect(email.html).toContain('&lt;Farhan&gt;');
    expect(email.html).not.toContain('<p>Hello <Farhan>');
  });

  it('builds verification and password reset links on the exact Mainnet application origin', () => {
    const mainnetEnv = { ...baseEnv, APP_URL: 'https://pi-trade-connect.site' } as WorkerEnv;
    const verification = buildVerificationEmail(mainnetEnv, 'opaque-token', 'Account owner');
    const reset = buildPasswordResetEmail(mainnetEnv, 'reset-token', 'Account owner');

    expect(verification.text).toContain('https://pi-trade-connect.site/register#verifyEmail=opaque-token');
    expect(reset.text).toContain('https://pi-trade-connect.site/register#resetPassword=reset-token');
  });

  it('rejects arbitrary Workers preview hosts for authentication links', () => {
    expect(() =>
      buildVerificationEmail(
        { ...baseEnv, APP_URL: 'https://attacker.workers.dev' } as WorkerEnv,
        'opaque-token',
        'Account owner'
      )
    ).toThrow('EMAIL_APP_URL_MUST_USE_APPROVED_APPLICATION_ORIGIN');
  });

  it('rejects approved hostnames when APP_URL contains a path or query', () => {
    for (const APP_URL of [
      'https://pi-trade-connect.site/untrusted-path',
      'https://testnet.pi-trade-connect.site/?next=https://attacker.example',
    ]) {
      expect(() =>
        buildVerificationEmail({ ...baseEnv, APP_URL } as WorkerEnv, 'opaque-token', 'Account owner')
      ).toThrow('EMAIL_APP_URL_MUST_USE_APPROVED_APPLICATION_ORIGIN');
    }
  });

  it('builds a password reset link without exposing a token outside the link', () => {
    const email = buildPasswordResetEmail(baseEnv, 'reset-token', 'Account owner');
    expect(email.text).toContain('https://testnet.pi-trade-connect.site/register#resetPassword=reset-token');
    expect(email.subject).toContain('Reset');
  });

  it('does not call Resend when required configuration is missing', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const configured = await sendTransactionalEmail(
      ({ APP_URL: baseEnv.APP_URL } as unknown as WorkerEnv),
      { to: 'user@example.com', subject: 'Test', html: '<p>Test</p>', text: 'Test' }
    );
    expect(configured).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('sends mail through the Resend API with the configured sender and reply-to', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({ id: 'email_test_123' }), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    const sent = await sendTransactionalEmail(baseEnv, {
      to: 'user@example.com',
      subject: 'Verify account',
      html: '<p>Verify</p>',
      text: 'Verify',
    });
    expect(sent).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('https://api.resend.com/emails');
    expect((init.headers as Record<string, string>).Authorization).toBe('Bearer test_resend_key');
    const payload = JSON.parse(String(init.body));
    expect(payload.from).toBe(baseEnv.EMAIL_FROM);
    expect(payload.reply_to).toBe(baseEnv.SUPPORT_EMAIL);
    expect(payload.to).toEqual(['user@example.com']);
  });

  it('rejects unsuccessful Resend responses without exposing provider response bodies', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('sensitive provider metadata', { status: 500 })));
    const error = await sendTransactionalEmail(baseEnv, {
      to: 'user@example.com',
      subject: 'Test',
      html: '<p>Test</p>',
      text: 'Test',
    }).catch((err: unknown) => String(err));
    expect(error).toContain('RESEND_DELIVERY_FAILED:500');
    expect(error).not.toContain('sensitive provider metadata');
  });
});
