import { describe, expect, it } from 'vitest';
import { getNetworkCopy, resolveDisplayNetworkMode } from '../../src/lib/pi-sdk';

describe('canonical host network labels', () => {
  it('keeps the production domain labeled Mainnet even when cached config says Testnet', () => {
    const mode = resolveDisplayNetworkMode('testnet_live', 'pi-trade-connect.site');
    expect(mode).toBe('mainnet');
    expect(getNetworkCopy(mode).footerNetworkLine).toBe(
      'Pi Network Mainnet · Non-custodial commerce infrastructure.'
    );
  });

  it('keeps the isolated Testnet domain labeled Testnet even when config says Mainnet', () => {
    const mode = resolveDisplayNetworkMode('mainnet', 'testnet.pi-trade-connect.site');
    expect(mode).toBe('testnet_live');
    expect(getNetworkCopy(mode).footerNetworkLine).toBe(
      'Pi Network Testnet · Non-custodial commerce infrastructure.'
    );
  });

  it('uses the server-provided mode on unrecognized custom hosts', () => {
    expect(resolveDisplayNetworkMode('mainnet', 'preview.example.com')).toBe('mainnet');
    expect(resolveDisplayNetworkMode(undefined, 'preview.example.com')).toBeUndefined();
  });
});
