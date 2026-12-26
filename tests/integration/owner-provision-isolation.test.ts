import { describe, expect, it } from 'vitest';
import workerEntry from '../../apps/worker/src/index.ts';
import type { WorkerEnv } from '../../apps/worker/src/types.ts';

describe('owner provisioning route isolation', () => {
  it('is unavailable in a Mainnet Worker even when a token is configured', async () => {
    const env = {
      DB: {} as D1Database,
      APP_URL: 'https://pi-trade-connect.site',
      PI_APP_ID: 'trade-connect-pi-zq2q',
      PI_NETWORK_MODE: 'mainnet',
      TESTNET_OWNER_PROVISIONING_TOKEN: 'x'.repeat(48),
    } as WorkerEnv;
    const response = await workerEntry.fetch(
      new Request('https://pi-trade-connect.site/api/v1/internal/owner-provision', {
        method: 'POST',
        headers: { Authorization: `Bearer ${'x'.repeat(48)}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ mfaCode: '123456' }),
      }),
      env,
      {} as ExecutionContext
    );
    expect(response.status).toBe(404);
  });

  it('keeps the route unavailable until a Testnet-only token is provisioned', async () => {
    const env = {
      DB: {} as D1Database,
      APP_URL: 'https://testnet.pi-trade-connect.site',
      PI_APP_ID: 'trade-connect-pi-bcay',
      PI_NETWORK_MODE: 'testnet_live',
    } as WorkerEnv;
    const response = await workerEntry.fetch(
      new Request('https://testnet.pi-trade-connect.site/api/v1/internal/owner-provision', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mfaCode: '123456' }),
      }),
      env,
      {} as ExecutionContext
    );
    expect(response.status).toBe(404);
  });
});
