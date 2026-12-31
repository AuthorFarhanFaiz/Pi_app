import {
  Asset,
  Horizon,
  Keypair,
  Memo,
  Operation,
  TransactionBuilder,
} from '@stellar/stellar-sdk';

export interface CloudflarePiA2uConfig {
  apiKey: string;
  walletPrivateSeed: string;
  piApiBaseUrl?: string;
}

export interface CloudflarePiPayment {
  identifier: string;
  user_uid: string;
  amount: number;
  memo: string;
  metadata: Record<string, unknown>;
  from_address?: string;
  to_address?: string;
  recipient?: string;
  direction: 'app_to_user' | 'user_to_app';
  network: string;
  status: {
    developer_approved: boolean;
    transaction_verified: boolean;
    developer_completed: boolean;
    cancelled: boolean;
    user_cancelled: boolean;
  };
  transaction: null | { txid: string; verified: boolean };
}

const PI_TESTNET_HORIZON = 'https://api.testnet.minepi.com';
const PI_TESTNET_PASSPHRASE = 'Pi Testnet';
const PI_TESTNET_LABEL = 'Pi Testnet';

type NativeA2uHorizon = Pick<
  InstanceType<typeof Horizon.Server>,
  'loadAccount' | 'fetchBaseFee' | 'fetchTimebounds' | 'submitTransaction'
>;

function assertTestnetConfig(config: CloudflarePiA2uConfig): void {
  if (!config.apiKey.trim()) throw new Error('PI_API_KEY is required.');
  if (!/^S[A-Z2-7]{55}$/.test(config.walletPrivateSeed.trim())) {
    throw new Error('PI_TESTNET_WALLET_PRIVATE_SEED must be a valid Stellar secret seed.');
  }
  const base = (config.piApiBaseUrl || 'https://api.minepi.com').replace(/\/+$/, '');
  if (base !== 'https://api.minepi.com' && base !== 'https://api.minepi.com/v2') {
    throw new Error('Cloudflare A2U adapter only permits the official Pi Platform API host.');
  }
}

export class CloudflarePiA2u {
  private readonly apiBaseUrl: string;
  private readonly keypair: ReturnType<typeof Keypair.fromSecret>;
  private readonly horizon: NativeA2uHorizon;
  private readonly fetcher: typeof fetch;

  constructor(
    private readonly config: CloudflarePiA2uConfig,
    fetcher: typeof fetch = globalThis.fetch,
    horizon?: NativeA2uHorizon
  ) {
    assertTestnetConfig(config);
    this.apiBaseUrl = (config.piApiBaseUrl || 'https://api.minepi.com').replace(/\/+$/, '').replace(/\/v2$/, '');
    this.keypair = Keypair.fromSecret(config.walletPrivateSeed.trim());
    this.fetcher = fetcher;
    this.horizon = horizon ?? new Horizon.Server(PI_TESTNET_HORIZON);
  }

  private async piRequest<T>(path: string, init: RequestInit = {}): Promise<T> {
    const response = await this.fetcher(`${this.apiBaseUrl}${path}`, {
      ...init,
      headers: {
        Authorization: `Key ${this.config.apiKey}`,
        'Content-Type': 'application/json',
        ...(init.headers || {}),
      },
      signal: init.signal || AbortSignal.timeout(20_000),
    });
    const body = await response.json().catch(() => null);
    if (!response.ok) {
      const message =
        body && typeof body === 'object' && 'error' in body
          ? String((body as { error: unknown }).error)
          : `Pi Platform API returned HTTP ${response.status}.`;
      throw new Error(message.slice(0, 300));
    }
    return body as T;
  }

  async createPayment(input: {
    amount: number;
    memo: string;
    metadata: Record<string, unknown>;
    uid: string;
  }): Promise<CloudflarePiPayment> {
    if (!Number.isFinite(input.amount) || input.amount <= 0) throw new Error('Invalid A2U amount.');
    if (!input.uid.trim()) throw new Error('Recipient Pi UID is required.');
    const payment = await this.piRequest<CloudflarePiPayment>('/v2/payments', {
      method: 'POST',
      body: JSON.stringify({ payment: input }),
    });
    this.assertPayment(payment, input.uid, input.amount);
    // Persist the Pi payment identifier even if the response omits its recipient address.
    // The submit path re-fetches and validates the recipient before signing, allowing safe recovery.
    payment.to_address = payment.to_address || payment.recipient;
    return payment;
  }

  async getPayment(paymentId: string): Promise<CloudflarePiPayment> {
    const payment = await this.piRequest<CloudflarePiPayment>(
      `/v2/payments/${encodeURIComponent(paymentId)}`
    );
    payment.to_address = payment.to_address || payment.recipient;
    return payment;
  }

  async submitPayment(
    paymentId: string,
    expected: { uid: string; amount: number; walletAddress?: string | null }
  ): Promise<string> {
    const payment = await this.getPayment(paymentId);
    if (payment.identifier !== paymentId) {
      throw new Error('Pi Platform returned a mismatched A2U payment identifier.');
    }
    this.assertPayment(payment, expected.uid, expected.amount);
    if (expected.walletAddress && payment.to_address !== expected.walletAddress) {
      throw new Error('Pi Platform A2U recipient wallet does not match the verified local wallet.');
    }
    // Reuse a transaction already recorded by Pi during recovery; never spend a second sequence.
    if (payment.transaction?.txid) return payment.transaction.txid;
    if (
      payment.network !== PI_TESTNET_LABEL ||
      payment.direction !== 'app_to_user' ||
      !payment.status?.developer_approved
    ) {
      throw new Error('Refusing to submit a non-Testnet or non-A2U payment.');
    }
    if (!payment.to_address) throw new Error('Pi Platform response is missing the recipient wallet address.');

    // Re-load both accounts immediately before signing. Pi explicitly recommends checking
    // the current recipient account because a user's active wallet may have changed or
    // the previous account may have been removed. Never submit if the destination is absent.
    const [, account, baseFee, timebounds] = await Promise.all([
      this.horizon.loadAccount(payment.to_address),
      this.horizon.loadAccount(this.keypair.publicKey()),
      this.horizon.fetchBaseFee(),
      this.horizon.fetchTimebounds(180),
    ]);
    const transaction = new TransactionBuilder(account, {
      fee: String(baseFee),
      networkPassphrase: PI_TESTNET_PASSPHRASE,
      timebounds,
    })
      .addOperation(
        Operation.payment({
          destination: payment.to_address,
          asset: Asset.native(),
          amount: payment.amount.toString(),
        })
      )
      .addMemo(Memo.text(payment.identifier))
      .build();

    transaction.sign(this.keypair);
    const result = await this.horizon.submitTransaction(transaction);
    if (!result.hash || typeof result.hash !== 'string') {
      throw new Error('Pi Testnet Horizon returned no transaction hash.');
    }
    return result.hash;
  }

  async completePayment(paymentId: string, txid: string): Promise<CloudflarePiPayment> {
    if (!txid.trim()) throw new Error('Transaction ID is required.');
    const payment = await this.piRequest<CloudflarePiPayment>(
      `/v2/payments/${encodeURIComponent(paymentId)}/complete`,
      { method: 'POST', body: JSON.stringify({ txid }) }
    );
    if (
      payment.identifier !== paymentId ||
      payment.network !== PI_TESTNET_LABEL ||
      payment.direction !== 'app_to_user' ||
      payment.transaction?.txid !== txid ||
      !payment.status?.developer_completed ||
      !payment.status?.transaction_verified
    ) {
      throw new Error('Pi Platform completion response failed Testnet A2U verification.');
    }
    return payment;
  }

  async cancelPayment(paymentId: string): Promise<CloudflarePiPayment> {
    const payment = await this.piRequest<CloudflarePiPayment>(
      `/v2/payments/${encodeURIComponent(paymentId)}/cancel`,
      { method: 'POST', body: JSON.stringify({}) }
    );
    if (
      payment.identifier !== paymentId ||
      payment.network !== PI_TESTNET_LABEL ||
      payment.direction !== 'app_to_user' ||
      (!payment.status?.cancelled && !payment.status?.user_cancelled) ||
      Boolean(payment.transaction?.txid)
    ) {
      throw new Error('Pi Platform cancellation response failed Testnet A2U verification.');
    }
    return payment;
  }

  async getIncompleteServerPayments(): Promise<CloudflarePiPayment[]> {
    const response = await this.piRequest<{ incomplete_server_payments: CloudflarePiPayment[] }>(
      '/v2/payments/incomplete_server_payments'
    );
    if (!Array.isArray(response?.incomplete_server_payments)) {
      throw new Error('Pi Platform returned an invalid incomplete server payments response.');
    }
    return response.incomplete_server_payments;
  }

  private assertPayment(
    payment: CloudflarePiPayment,
    expectedUid: string,
    expectedAmount: number
  ): void {
    if (!payment?.identifier || payment.user_uid !== expectedUid) {
      throw new Error('Pi Platform returned a mismatched A2U payment identity.');
    }
    if (
      payment.network !== PI_TESTNET_LABEL ||
      payment.direction !== 'app_to_user' ||
      payment.amount !== expectedAmount ||
      payment.status?.cancelled ||
      payment.status?.user_cancelled
    ) {
      throw new Error('Pi Platform returned an invalid, cancelled, or non-Testnet A2U payment.');
    }
  }
}
