import { Keypair } from '@stellar/stellar-sdk';
import { describe, expect, it } from 'vitest';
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
