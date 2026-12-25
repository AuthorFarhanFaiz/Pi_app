/**
 * PI TRADE CONNECT — Official TypeScript / JavaScript Merchant SDK (v1.0.1)
 * Supports custom storefronts, Node.js backends, and browser Pi SDK orchestration.
 */

export interface PtcSdkConfig {
  baseUrl: string;
  apiKey?: string;
}

export interface CreateExternalOrderInput {
  externalOrderId: string;
  externalAmountPi: string;
  externalTitle: string;
  buyerEmail: string;
  storeId?: string;
  sourcePlatform?: string;
  idempotencyKey?: string;
}

export class PiTradeConnectSDK {
  private readonly baseUrl: string;
  private readonly apiKey?: string;

  constructor(config: PtcSdkConfig) {
    this.baseUrl = config.baseUrl.replace(/\/+$/, '');
    this.apiKey = config.apiKey;
  }

  public async createOrder(input: CreateExternalOrderInput) {
    return this.request('POST', '/api/v1/commerce/orders', {
      listingType: 'EXTERNAL_CART',
      ...input,
    }, input.idempotencyKey);
  }

  /**
   * Register a Pi payment against a TRADE CONNECT PI order before server approval.
   * In `testnet_live` and `mainnet`, `payerPiUid` (`authResult.user.uid`) is required and
   * `Pi.createPayment` must set `metadata: { orderId }` matching the order ID.
   */
  public async registerPayment(orderId: string, piPaymentId: string, idempotencyKey?: string, payerPiUid?: string) {
    return this.request('POST', '/api/v1/payments/create', {
      orderId,
      piPaymentId,
      payerPiUid,
      idempotencyKey,
    }, idempotencyKey);
  }

  public async approvePayment(piPaymentId: string) {
    return this.request('POST', '/api/v1/payments/approve', { piPaymentId });
  }

  public async completePayment(piPaymentId: string, txid: string) {
    return this.request('POST', '/api/v1/payments/complete', { piPaymentId, txid });
  }

  public async getPayment(piPaymentId: string) {
    return this.request('GET', `/api/v1/payments/${encodeURIComponent(piPaymentId)}`);
  }

  private async request(method: string, path: string, body?: unknown, idempotencyKey?: string) {
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      Accept: 'application/json',
    };
    if (this.apiKey) {
      headers['Authorization'] = `Bearer ${this.apiKey}`;
    }
    if (idempotencyKey) {
      headers['Idempotency-Key'] = idempotencyKey;
    }

    const res = await fetch(`${this.baseUrl}${path}`, {
      method,
      headers,
      body: body ? JSON.stringify(body) : undefined,
    });

    const data: unknown = await res.json();
    if (!res.ok) {
      const errorBody =
        typeof data === 'object' && data !== null
          ? (data as { message?: unknown; error?: unknown })
          : {};
      const message =
        (typeof errorBody.message === 'string' && errorBody.message) ||
        (typeof errorBody.error === 'string' && errorBody.error) ||
        `HTTP ${res.status}`;
      throw new Error(message);
    }
    return data;
  }
}
