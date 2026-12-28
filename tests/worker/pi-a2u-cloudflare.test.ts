import { Keypair } from '@stellar/stellar-sdk';
import { describe, expect, it, vi } from 'vitest';
import { loadWorkerConfig } from '../../apps/worker/src/config.ts';
import { CloudflarePiA2u } from '../../apps/worker/src/pi-a2u-cloudflare.ts';

describe('Cloudflare Pi Testnet A2U adapter', () => {
  it('rejects missing Pi API credentials', () => {
    const seed = Keypair.random().secret();
    expect(() => new CloudflarePiA2u({ apiKey: ' ', walletPrivateSeed: seed })).toThrow(
      'PI_API_KEY is required.'
    );
  });

  it('rejects invalid Stellar wallet seeds before constructing an executor', () => {
    expect(() =>
      new CloudflarePiA2u({ apiKey: 'test-api-key', walletPrivateSeed: 'not-a-secret-seed' })
    ).toThrow('PI_TESTNET_WALLET_PRIVATE_SEED must be a valid Stellar secret seed.');
  });

  it('rejects any Pi API host other than the official Platform API', () => {
    const seed = Keypair.random().secret();
    expect(() =>
      new CloudflarePiA2u({
        apiKey: 'test-api-key',
        walletPrivateSeed: seed,
        piApiBaseUrl: 'https://attacker.example',
      })
    ).toThrow('Cloudflare A2U adapter only permits the official Pi Platform API host.');
  });

  it('accepts the configured official Pi API base including its /v2 suffix', () => {
    const seed = Keypair.random().secret();
    expect(
      () =>
        new CloudflarePiA2u({
          apiKey: 'test-api-key',
          walletPrivateSeed: seed,
          piApiBaseUrl: 'https://api.minepi.com/v2',
        })
    ).not.toThrow();
  });

  it('wraps A2U creation data in the official payment request envelope', async () => {
    const seed = Keypair.random().secret();
    const dto = {
      identifier: 'test-payment-identifier',
      user_uid: 'verified-pi-uid',
      amount: 0.01,
      memo: 'Testnet eligibility',
      metadata: { purpose: 'test' },
      from_address: 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF',
      recipient: 'GBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB',
      direction: 'app_to_user',
      network: 'Pi Testnet',
      status: {
        developer_approved: true,
        transaction_verified: false,
        developer_completed: false,
        cancelled: false,
        user_cancelled: false,
      },
      transaction: null,
    };
    const fetcher = vi.fn().mockResolvedValue(new Response(JSON.stringify(dto), { status: 201 }));
    const executor = new CloudflarePiA2u({ apiKey: 'test-api-key', walletPrivateSeed: seed }, fetcher);

    const payment = await executor.createPayment({
      amount: 0.01,
      memo: 'Testnet eligibility',
      metadata: { purpose: 'test' },
      uid: 'verified-pi-uid',
    });

    expect(payment.identifier).toBe(dto.identifier);
    expect(payment.to_address).toBe(dto.recipient);
    expect(fetcher).toHaveBeenCalledOnce();
    const [url, init] = fetcher.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('https://api.minepi.com/v2/payments');
    expect((init.headers as Record<string, string>).Authorization).toBe('Key test-api-key');
    expect(JSON.parse(String(init.body))).toEqual({
      payment: {
        amount: 0.01,
        memo: 'Testnet eligibility',
        metadata: { purpose: 'test' },
        uid: 'verified-pi-uid',
      },
    });
  });

  it('returns a created payment ID even when the create response omits the recipient address', async () => {
    const seed = Keypair.random().secret();
    const dto = {
      identifier: 'created-payment-without-address',
      user_uid: 'verified-pi-uid',
      amount: 0.01,
      memo: 'Testnet eligibility',
      metadata: {},
      direction: 'app_to_user',
      network: 'Pi Testnet',
      status: {
        developer_approved: true,
        transaction_verified: false,
        developer_completed: false,
        cancelled: false,
        user_cancelled: false,
      },
      transaction: null,
    };
    const fetcher = vi.fn().mockResolvedValue(new Response(JSON.stringify(dto), { status: 201 }));
    const executor = new CloudflarePiA2u({ apiKey: 'test-api-key', walletPrivateSeed: seed }, fetcher);

    await expect(
      executor.createPayment({
        amount: 0.01,
        memo: 'Testnet eligibility',
        metadata: {},
        uid: 'verified-pi-uid',
      })
    ).resolves.toMatchObject({ identifier: dto.identifier, to_address: undefined });
  });

  it('rejects a fetched payment whose identifier differs from the requested submit ID', async () => {
    const seed = Keypair.random().secret();
    const dto = {
      identifier: 'different-payment-id',
      user_uid: 'verified-pi-uid',
      amount: 0.01,
      memo: 'Testnet eligibility',
      metadata: {},
      to_address: 'GBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB',
      direction: 'app_to_user',
      network: 'Pi Testnet',
      status: {
        developer_approved: true,
        transaction_verified: false,
        developer_completed: false,
        cancelled: false,
        user_cancelled: false,
      },
      transaction: null,
    };
    const fetcher = vi.fn().mockResolvedValue(new Response(JSON.stringify(dto), { status: 200 }));
    const executor = new CloudflarePiA2u({ apiKey: 'test-api-key', walletPrivateSeed: seed }, fetcher);

    await expect(
      executor.submitPayment('requested-payment-id', {
        uid: 'verified-pi-uid',
        amount: 0.01,
        walletAddress: dto.to_address,
      })
    ).rejects.toThrow('Pi Platform returned a mismatched A2U payment identifier.');
  });

  it('uses the official incomplete server payments endpoint and response envelope', async () => {
    const seed = Keypair.random().secret();
    const fetcher = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ incomplete_server_payments: [] }), { status: 200 })
    );
    const executor = new CloudflarePiA2u({ apiKey: 'test-api-key', walletPrivateSeed: seed }, fetcher);

    await expect(executor.getIncompleteServerPayments()).resolves.toEqual([]);
    expect(fetcher).toHaveBeenCalledOnce();
    const [url, init] = fetcher.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('https://api.minepi.com/v2/payments/incomplete_server_payments');
    expect(init.method).toBeUndefined();
  });

  it('keeps the Testnet signing seed out of Mainnet runtime config', () => {
    const seed = Keypair.random().secret();
    const mainnet = loadWorkerConfig({
      PI_NETWORK_MODE: 'mainnet',
      PI_TESTNET_WALLET_PRIVATE_SEED: seed,
    });
    const testnet = loadWorkerConfig({
      PI_NETWORK_MODE: 'testnet_live',
      PI_TESTNET_WALLET_PRIVATE_SEED: seed,
    });

    expect(mainnet.piA2uWalletPrivateSeed).toBe('');
    expect(testnet.piA2uWalletPrivateSeed).toBe(seed);
  });

  it('accepts the official Pi API host with a valid Stellar seed', () => {
    const seed = Keypair.random().secret();
    expect(
      () =>
        new CloudflarePiA2u({
          apiKey: 'test-api-key',
          walletPrivateSeed: seed,
          piApiBaseUrl: 'https://api.minepi.com',
        })
    ).not.toThrow();
  });
});
