import { useState } from 'react';
import { apiRequest } from '../lib/api';
import {
  ensurePiSdkInitialized,
  fetchPublicPiConfig,
  getWindowPi,
  isPiBrowserEnvironment,
  waitForWindowPi,
} from '../lib/pi-sdk';
import { Button } from '../components/ui';

export function PiRecipientClaimPage({ token }: { token: string }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [success, setSuccess] = useState<{ username: string; wallet: string } | null>(null);

  const handleClaim = async () => {
    setBusy(true);
    setError('');
    try {
      if (!token || token.length < 32) throw new Error('This recipient claim link is invalid.');
      if (!isPiBrowserEnvironment()) throw new Error('Open this one-time claim link inside Pi Browser.');
      const config = await fetchPublicPiConfig();
      if (config.piNetworkMode !== 'testnet_live') {
        throw new Error('Recipient claims are available only on the isolated Pi Testnet application.');
      }
      const pi = getWindowPi() ?? (await waitForWindowPi(6000));
      if (!pi) throw new Error('Pi Browser SDK is unavailable. Reload this page inside Pi Browser.');
      ensurePiSdkInitialized(config);
      const auth = await pi.authenticate(['username', 'wallet_address']);
      if (!auth?.accessToken) throw new Error('Pi authentication did not return an access token.');
      const result = await apiRequest<{ claimed: boolean; piUsername: string; walletAddress: string }>(
        '/api/v1/auth/recipient-claims/redeem',
        { method: 'POST', body: JSON.stringify({ token, accessToken: auth.accessToken }) }
      );
      setSuccess({ username: result.piUsername, wallet: result.walletAddress });
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to verify this Pi recipient.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="mx-auto flex min-h-[65vh] max-w-xl items-center px-4 py-12">
      <div className="w-full rounded-2xl border border-line bg-surface p-6 shadow-sm sm:p-8">
        <p className="text-xs font-semibold uppercase tracking-[0.18em] text-accent">TRADE CONNECT PI · TESTNET</p>
        <h1 className="mt-3 text-2xl font-bold text-ink">Verify recipient wallet</h1>
        <p className="mt-3 text-sm leading-6 text-muted">
          Sign in to your existing TRADE CONNECT PI account first, then open this link inside Pi Browser. The single-use claim verifies that your authenticated account controls the exact Pi wallet selected by the issuer. It expires after 30 minutes.
        </p>
        {success ? (
          <div className="mt-6 rounded-xl border border-emerald-500/30 bg-emerald-500/10 p-4">
            <p className="font-semibold text-ink">Pi recipient verified</p>
            <p className="mt-1 text-sm text-muted">@{success.username}</p>
            <p className="mt-1 break-all font-mono text-xs text-muted">{success.wallet}</p>
          </div>
        ) : (
          <Button className="mt-6 w-full" onClick={handleClaim} disabled={busy || !token}>
            {busy ? 'Verifying with Pi Network…' : 'Authenticate with Pi Browser'}
          </Button>
        )}
        {error && <p role="alert" className="mt-4 text-sm text-red-500">{error}</p>}
        <p className="mt-5 text-xs leading-5 text-muted">
          Never share your Pi password or wallet private key. Authentication is handled by the official Pi Browser SDK.
        </p>
      </div>
    </section>
  );
}
