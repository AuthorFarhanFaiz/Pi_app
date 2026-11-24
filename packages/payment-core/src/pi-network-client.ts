import crypto from 'node:crypto';
import { OFFICIAL_PI_API_BASE_URL } from '../../shared/src/pi-constants.ts';
import { isPlaceholderSecretValue } from '../../security/src/crypto.ts';
import { PiPaymentDTO } from '../../shared/src/types.ts';

export type PiNetworkMode = 'testnet_sandbox' | 'testnet_live' | 'mainnet';

export interface PiClientConfig {
  mode: PiNetworkMode;
  apiBaseUrl: string;
  apiKey?: string;
}

export interface PiUserMeResponse {
  uid: string;
  username: string;
  wallet_address?: string;
  credentials?: {
    scopes?: string[];
  };
}

/**
 * Official Pi Network Platform API v2 client.
 * - Uses official endpoints:
 *   GET  /v2/me
 *   GET  /v2/payments/{payment_id}
 *   POST /v2/payments/{payment_id}/approve
 *   POST /v2/payments/{payment_id}/complete
 *   POST /v2/payments/{payment_id}/cancel
 * - STRICT SEPARATION:
 *   - `testnet_sandbox` (with no PI_API_KEY): uses deterministic Testnet Sandbox harness.
 *   - `testnet_live`: STRICTLY requires real Pi Developer Portal Server `PI_API_KEY` targeting Testnet; NEVER falls back to sandbox harness.
 *   - `mainnet`: STRICTLY requires real approved Mainnet `PI_API_KEY` targeting Pi Mainnet; NEVER falls back to sandbox harness.
 */
export class PiNetworkClient {
  private readonly config: PiClientConfig;

  constructor(config?: Partial<PiClientConfig>) {
    const rawMode = config?.mode ?? process.env.PI_NETWORK_MODE ?? 'testnet_sandbox';
    const mode: PiNetworkMode =
      rawMode === 'testnet_live' || rawMode === 'mainnet' || rawMode === 'testnet_sandbox'
        ? rawMode
        : 'testnet_sandbox';

    const rawApiKey = (config?.apiKey ?? process.env.PI_API_KEY ?? '').trim();
    const apiKey = rawApiKey && !isPlaceholderSecretValue(rawApiKey) ? rawApiKey : '';

    this.config = {
      mode,
      apiBaseUrl: (config?.apiBaseUrl ?? process.env.PI_API_BASE_URL ?? OFFICIAL_PI_API_BASE_URL).replace(/\/+$/, ''),
      apiKey,
    };
  }

  public isSandboxHarnessActive(): boolean {
    return this.config.mode === 'testnet_sandbox' && !this.config.apiKey;
  }

  public getMode(): PiNetworkMode {
    return this.config.mode;
  }

  public getApiBaseUrl(): string {
    return this.config.apiBaseUrl;
  }

  public hasApiKeyConfigured(): boolean {
    return Boolean(this.config.apiKey);
  }

  private assertLiveCredentials(): string {
    if (!this.config.apiKey) {
      throw new Error(
        `PI_API_KEY is required when operating in "${this.config.mode}" mode (sandbox harness fallback is disabled).`
      );
    }
    return this.config.apiKey;
  }

  private assertNonSandboxPaymentId(paymentId: string): void {
    if (this.config.mode !== 'testnet_sandbox' && paymentId.startsWith('pi_sandbox_')) {
      throw new Error(
        `Sandbox payment ID "${paymentId}" is strictly rejected in "${this.config.mode}" mode.`
      );
    }
  }

  private async fetchWithRetry(
    url: string,
    init: RequestInit,
    timeoutMs: number,
    maxAttempts = 3
  ): Promise<Response> {
    let lastError: unknown;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        const res = await fetch(url, {
          ...init,
          signal: AbortSignal.timeout(timeoutMs),
        });
        // Retry only on 429 or transient 5xx responses
        if ((res.status === 429 || res.status >= 500) && attempt < maxAttempts) {
          const backoffMs = Math.min(2000, 150 * Math.pow(2, attempt - 1)) + Math.floor(Math.random() * 75);
          await new Promise((r) => setTimeout(r, backoffMs));
          continue;
        }
        return res;
      } catch (err) {
        lastError = err;
        if (attempt < maxAttempts) {
          const backoffMs = Math.min(2000, 150 * Math.pow(2, attempt - 1)) + Math.floor(Math.random() * 75);
          await new Promise((r) => setTimeout(r, backoffMs));
          continue;
        }
      }
    }
    throw lastError instanceof Error ? lastError : new Error('Pi Network API request failed after retries');
  }

  public async verifyUserAccessToken(accessToken: string): Promise<PiUserMeResponse> {
    if (!accessToken || accessToken.length < 10) {
      throw new Error('Invalid Pi access token');
    }

    if (this.config.mode !== 'testnet_sandbox' && accessToken.startsWith('pi_sandbox_token_')) {
      throw new Error(`Sandbox Pi user tokens are rejected when PI_NETWORK_MODE="${this.config.mode}".`);
    }

    if (this.isSandboxHarnessActive() && accessToken.startsWith('pi_sandbox_token_')) {
      const uidHash = crypto.createHash('sha256').update(accessToken).digest('hex').slice(0, 16);
      return {
        uid: `sandbox_uid_${uidHash}`,
        username: `pioneer_${uidHash.slice(0, 8)}`,
        credentials: { scopes: ['username', 'payments'] },
      };
    }

    const res = await this.fetchWithRetry(
      `${this.config.apiBaseUrl}/me`,
      {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          Accept: 'application/json',
        },
      },
      10_000
    );

    if (!res.ok) {
      const body = await res.text();
      throw new Error(`Pi /v2/me verification failed (${res.status}): ${body.slice(0, 200)}`);
    }

    return (await res.json()) as PiUserMeResponse;
  }

  public async getPayment(paymentId: string): Promise<PiPaymentDTO> {
    this.assertNonSandboxPaymentId(paymentId);

    if (this.isSandboxHarnessActive()) {
      return this.buildSandboxPaymentDto(paymentId, {
        approved: true,
        verified: true,
        completed: false,
      });
    }

    const apiKey = this.assertLiveCredentials();
    const res = await this.fetchWithRetry(
      `${this.config.apiBaseUrl}/payments/${encodeURIComponent(paymentId)}`,
      {
        method: 'GET',
        headers: {
          Authorization: `Key ${apiKey}`,
          Accept: 'application/json',
        },
      },
      10_000
    );

    if (!res.ok) {
      const body = await res.text();
      throw new Error(`Pi GET payment failed (${res.status}): ${body.slice(0, 200)}`);
    }

    return (await res.json()) as PiPaymentDTO;
  }

  public async approvePayment(paymentId: string): Promise<PiPaymentDTO> {
    if (!paymentId || paymentId.length < 6) {
      throw new Error('Invalid Pi paymentId');
    }
    this.assertNonSandboxPaymentId(paymentId);

    if (this.isSandboxHarnessActive()) {
      return this.buildSandboxPaymentDto(paymentId, {
        approved: true,
        verified: false,
        completed: false,
      });
    }

    const apiKey = this.assertLiveCredentials();
    const res = await this.fetchWithRetry(
      `${this.config.apiBaseUrl}/payments/${encodeURIComponent(paymentId)}/approve`,
      {
        method: 'POST',
        headers: {
          Authorization: `Key ${apiKey}`,
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
      },
      15_000
    );

    if (!res.ok) {
      const body = await res.text();
      throw new Error(`Pi /approve failed (${res.status}): ${body.slice(0, 200)}`);
    }

    return (await res.json()) as PiPaymentDTO;
  }

  public async completePayment(paymentId: string, txid: string): Promise<PiPaymentDTO> {
    if (!paymentId || !txid || txid.length < 12) {
      throw new Error('Both paymentId and valid blockchain txid are required for completion');
    }
    this.assertNonSandboxPaymentId(paymentId);

    if (this.isSandboxHarnessActive()) {
      return this.buildSandboxPaymentDto(
        paymentId,
        {
          approved: true,
          verified: true,
          completed: true,
        },
        txid
      );
    }

    const apiKey = this.assertLiveCredentials();
    const res = await this.fetchWithRetry(
      `${this.config.apiBaseUrl}/payments/${encodeURIComponent(paymentId)}/complete`,
      {
        method: 'POST',
        headers: {
          Authorization: `Key ${apiKey}`,
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: JSON.stringify({ txid }),
      },
      15_000
    );

    if (!res.ok) {
      const body = await res.text();
      throw new Error(`Pi /complete failed (${res.status}): ${body.slice(0, 200)}`);
    }

    return (await res.json()) as PiPaymentDTO;
  }

  public async cancelPayment(paymentId: string): Promise<PiPaymentDTO> {
    this.assertNonSandboxPaymentId(paymentId);
    if (this.isSandboxHarnessActive()) {
      return this.buildSandboxPaymentDto(paymentId, {
        approved: false,
        verified: false,
        completed: false,
        cancelled: true,
      });
    }

    const apiKey = this.assertLiveCredentials();
    const res = await this.fetchWithRetry(
      `${this.config.apiBaseUrl}/payments/${encodeURIComponent(paymentId)}/cancel`,
      {
        method: 'POST',
        headers: {
          Authorization: `Key ${apiKey}`,
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
      },
      10_000
    );

    if (!res.ok) {
      const body = await res.text();
      throw new Error(`Pi /cancel failed (${res.status}): ${body.slice(0, 200)}`);
    }

    return (await res.json()) as PiPaymentDTO;
  }

  private buildSandboxPaymentDto(
    paymentId: string,
    flags: { approved: boolean; verified: boolean; completed: boolean; cancelled?: boolean },
    txid?: string
  ): PiPaymentDTO {
    return {
      identifier: paymentId,
      user_uid: 'testnet_sandbox_user',
      amount: 0, // Authoritative amount always verified against server DB order record
      memo: 'PI TRADE CONNECT Testnet Sandbox',
      metadata: { sandbox: true },
      from_address: 'G_TESTNET_SANDBOX_BUYER_ADDRESS',
      to_address: 'G_TESTNET_SANDBOX_APP_ADDRESS',
      direction: 'user_to_app',
      created_at: new Date().toISOString(),
      network: 'Pi Testnet',
      status: {
        developer_approved: flags.approved,
        transaction_verified: flags.verified,
        developer_completed: flags.completed,
        cancelled: Boolean(flags.cancelled),
        user_cancelled: false,
      },
      transaction: txid
        ? {
            txid,
            verified: flags.verified,
            _link: `https://api.testnet.minepi.com/transactions/${txid}`,
          }
        : null,
    };
  }
}
