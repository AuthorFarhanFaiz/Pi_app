export const PI_BLOCK_EXPLORER_HOME = 'https://blockexplorer.minepi.com/';

export type NormalizedPiNetwork = 'TESTNET' | 'MAINNET';

const SAFE_TXID_REGEX = /^[A-Za-z0-9_-]{12,128}$/;

export function isSafePiTxid(txid: string | null | undefined): boolean {
  if (!txid || typeof txid !== 'string') return false;
  return SAFE_TXID_REGEX.test(txid.trim());
}

export function normalizePiNetwork(network: string | null | undefined): NormalizedPiNetwork | null {
  if (!network || typeof network !== 'string') return null;
  const norm = network.trim().toUpperCase();
  if (norm === 'TESTNET' || norm === 'PI TESTNET' || norm === 'TESTNET_LIVE' || norm === 'TESTNET_SANDBOX') {
    return 'TESTNET';
  }
  if (norm === 'MAINNET' || norm === 'PI NETWORK' || norm === 'PI MAINNET') {
    return 'MAINNET';
  }
  return null;
}

/**
 * Builds an official Pi Block Explorer transaction URL strictly scoped to the verified network.
 * Never returns a Mainnet URL for a Testnet transaction or vice versa, and rejects unsafe txids.
 */
export function buildPiBlockExplorerTxUrl(
  txid: string | null | undefined,
  network: string | null | undefined
): string | null {
  if (!isSafePiTxid(txid)) return null;
  const resolvedNet = normalizePiNetwork(network);
  if (!resolvedNet) return null;
  const encoded = encodeURIComponent(txid!.trim());
  if (resolvedNet === 'TESTNET') {
    return `https://blockexplorer.minepi.com/testnet/tx/${encoded}`;
  }
  return `https://blockexplorer.minepi.com/tx/${encoded}`;
}

export function getPiNetworkDisplayLabel(network: string | null | undefined): string {
  const resolved = normalizePiNetwork(network);
  if (resolved === 'TESTNET') return 'Pi Testnet';
  if (resolved === 'MAINNET') return 'Pi Mainnet';
  return 'Unknown Network';
}
