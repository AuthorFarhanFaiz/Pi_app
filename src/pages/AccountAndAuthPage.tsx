import { useEffect, useRef, useState } from 'react';
import {
  Fingerprint,
  Lock,
  LogOut,
  Shield,
  ShoppingBag,
  Store,
} from 'lucide-react';
import {
  browserSupportsWebAuthn,
  startAuthentication,
  startRegistration,
} from '@simplewebauthn/browser';
import { apiRequest, asArray, setCsrfToken, type AuthUser, type PageRoute } from '../lib/api';
import { formatUserError } from '../lib/errors';
import { formatShortDate, humanizeRole } from '../lib/format';
import { ensurePiSdkInitialized, fetchPublicPiConfig, getWindowPi, type PublicPiConfig } from '../lib/pi-sdk';
import type { ActiveSessionItem, WebAuthnCredentialItem } from '../lib/portal-types';
import { IdleTimeoutPreferenceControl, type IdlePolicy } from '../components/IdleSessionManager';
import {
  AlertBanner,
  Button,
  Card,
  InputField,
  PageHeader,
  SegmentedTabs,
  SelectField,
  StatusText,
} from '../components/ui';

export function AuthRegisterPage({
  user,
  onAuthChange,
  onNavigate,
  idlePolicy = { timeoutSeconds: 900, warningSeconds: 60 },
  sessionNotice = '',
  onClearSessionNotice,
  initialTab,
}: {
  user: AuthUser | null;
  onAuthChange: (u: AuthUser | null) => void;
  onNavigate: (p: PageRoute, subTab?: string) => void;
  idlePolicy?: IdlePolicy;
  sessionNotice?: string;
  onClearSessionNotice?: () => void;
  initialTab?: string;
}) {
  const [tab, setTab] = useState<'login' | 'register'>(initialTab === 'login' ? 'login' : 'register');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [fullName, setFullName] = useState('');
  const [accountType, setAccountType] = useState<'MERCHANT' | 'BUYER'>('BUYER');
  const [businessName, setBusinessName] = useState('');
  const [legalEntityType, setLegalEntityType] = useState('LLC');
  const [country, setCountry] = useState('US');
  const [mfaCode, setMfaCode] = useState('');
  const [verifyToken, setVerifyToken] = useState('');
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [sessions, setSessions] = useState<ActiveSessionItem[]>([]);
  const [webauthnCreds, setWebauthnCreds] = useState<WebAuthnCredentialItem[]>([]);
  const [stepUpActive, setStepUpActive] = useState(false);
  const [deviceLabel, setDeviceLabel] = useState('TouchID / FaceID Passkey');
  const [biometricBusy, setBiometricBusy] = useState(false);
  const [piOauthBusy, setPiOauthBusy] = useState(false);
  const [currentPw, setCurrentPw] = useState('');
  const [newPw, setNewPw] = useState('');

  useEffect(() => {
    if (initialTab === 'login' || initialTab === 'register') {
      setTab(initialTab);
    } else if (initialTab === 'merchant') {
      setTab('register');
      setAccountType('MERCHANT');
    }
  }, [initialTab]);

  const loadSessions = async () => {
    try {
      const [sessRes, waRes] = await Promise.all([
        apiRequest<{ sessions?: ActiveSessionItem[] }>('/api/v1/auth/sessions'),
        apiRequest<{ credentials?: WebAuthnCredentialItem[]; stepUpActive?: boolean }>('/api/v1/auth/webauthn/credentials').catch(() => ({
          credentials: [],
          stepUpActive: false,
        })),
      ]);
      setSessions(asArray<ActiveSessionItem>(sessRes.sessions));
      setWebauthnCreds(asArray<WebAuthnCredentialItem>(waRes.credentials));
      setStepUpActive(Boolean(waRes.stepUpActive));
    } catch {
      setSessions([]);
      setWebauthnCreds([]);
    }
  };

  useEffect(() => {
    if (user) {
      void loadSessions();
    } else {
      setSessions([]);
      setWebauthnCreds([]);
      setStepUpActive(false);
    }
  }, [user]);

  const handleRegister = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    setMessage('');
    setSubmitting(true);
    try {
      const res = await apiRequest<{
        user: AuthUser;
        csrfToken: string;
        verificationTokenPreview?: string;
      }>('/api/v1/auth/register', {
        method: 'POST',
        body: JSON.stringify({
          email,
          password,
          fullName,
          accountType,
          businessName: accountType === 'MERCHANT' ? businessName : undefined,
          legalEntityType: accountType === 'MERCHANT' ? legalEntityType : undefined,
          country,
        }),
      });
      setCsrfToken(res.csrfToken);
      onAuthChange(res.user);
      if (res.verificationTokenPreview) {
        setVerifyToken(res.verificationTokenPreview);
        setMessage('Account created. Confirm your email address below to complete setup.');
      } else {
        setMessage('Account created successfully.');
      }
    } catch (e) {
      setError(formatUserError(e));
    } finally {
      setSubmitting(false);
    }
  };

  const handleLogin = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    setMessage('');
    setSubmitting(true);
    try {
      const res = await apiRequest<{ user: AuthUser; csrfToken: string }>('/api/v1/auth/login', {
        method: 'POST',
        body: JSON.stringify({ email, password, mfaCode: mfaCode || undefined }),
      });
      setCsrfToken(res.csrfToken);
      onAuthChange(res.user);
      onNavigate(
        res.user.role === 'ADMIN' || res.user.role === 'SUPER_ADMIN'
          ? 'admin'
          : res.user.role === 'MERCHANT'
            ? 'merchant-dashboard'
            : 'listings'
      );
    } catch (e) {
      setError(formatUserError(e));
    } finally {
      setSubmitting(false);
    }
  };

  const handleWebAuthnLogin = async () => {
    setError('');
    setMessage('');
    if (!browserSupportsWebAuthn()) {
      setError('Hardware biometric passkeys are not supported in this browser.');
      return;
    }
    setBiometricBusy(true);
    try {
      const optRes = await apiRequest<{
        challengeId: string;
        options: Parameters<typeof startAuthentication>[0]['optionsJSON'];
      }>('/api/v1/auth/webauthn/login/options', {
        method: 'POST',
        body: JSON.stringify({ email: email.trim() || '' }),
      });
      const assertion = await startAuthentication({ optionsJSON: optRes.options });
      const verifyRes = await apiRequest<{ user: AuthUser; csrfToken: string }>(
        '/api/v1/auth/webauthn/login/verify',
        {
          method: 'POST',
          body: JSON.stringify({ challengeId: optRes.challengeId, response: assertion }),
        }
      );
      setCsrfToken(verifyRes.csrfToken);
      onAuthChange(verifyRes.user);
      onNavigate(
        verifyRes.user.role === 'ADMIN' || verifyRes.user.role === 'SUPER_ADMIN'
          ? 'admin'
          : verifyRes.user.role === 'MERCHANT'
            ? 'merchant-dashboard'
            : 'listings'
      );
    } catch (e) {
      setError(formatUserError(e, 'Biometric passkey sign-in failed.'));
    } finally {
      setBiometricBusy(false);
    }
  };

  const handleVerifyEmail = async () => {
    setError('');
    try {
      await apiRequest('/api/v1/auth/verify-email', {
        method: 'POST',
        body: JSON.stringify({ token: verifyToken }),
      });
      const me = await apiRequest<{ authenticated: boolean; user: AuthUser | null; csrfToken?: string }>('/api/v1/auth/me');
      if (me.csrfToken) setCsrfToken(me.csrfToken);
      onAuthChange(me.user);
      setMessage('Email address verified.');
    } catch (e) {
      setError(formatUserError(e));
    }
  };

  const handleLogout = async () => {
    try {
      await apiRequest('/api/v1/auth/logout', { method: 'POST' });
    } catch {
      // Clear client state even if offline
    }
    setCsrfToken('');
    onAuthChange(null);
  };

  const handleLogoutAll = async () => {
    setError('');
    setMessage('');
    try {
      await apiRequest('/api/v1/auth/logout-all', { method: 'POST' });
      setCsrfToken('');
      onAuthChange(null);
    } catch (e) {
      setError(formatUserError(e));
    }
  };

  const handleRevokeSession = async (sessionId: string) => {
    setError('');
    setMessage('');
    try {
      const r = await apiRequest<{ revokedCurrent: boolean }>(`/api/v1/auth/sessions/${encodeURIComponent(sessionId)}`, {
        method: 'DELETE',
      });
      if (r.revokedCurrent) {
        setCsrfToken('');
        onAuthChange(null);
      } else {
        setMessage('Device session signed out.');
        await loadSessions();
      }
    } catch (e) {
      setError(formatUserError(e));
    }
  };

  const handlePiOAuthSignIn = async () => {
    setError('');
    setMessage('');
    setPiOauthBusy(true);
    try {
      const startRes = await apiRequest<{
        authorizeUrl: string;
        state: string;
        redirectUri: string;
      }>('/api/v1/auth/pi-oauth/start', {
        method: 'POST',
        body: JSON.stringify({}),
      });

      const isSandboxClient = startRes.authorizeUrl.includes('client_id=sandbox_trade_connect_pi');
      const windowPi = getWindowPi();
      if (isSandboxClient && windowPi) {
        const cfg: PublicPiConfig = await fetchPublicPiConfig();
        const pi = ensurePiSdkInitialized(cfg);
        const piAuth = await pi.authenticate(['username', 'wallet_address']);
        const callbackRes = await apiRequest<{ user: AuthUser; csrfToken: string }>('/api/v1/auth/pi-oauth/callback', {
          method: 'POST',
          body: JSON.stringify({ accessToken: piAuth.accessToken, state: startRes.state }),
        });
        setCsrfToken(callbackRes.csrfToken);
        onAuthChange(callbackRes.user);
        onNavigate(
          callbackRes.user.role === 'ADMIN' || callbackRes.user.role === 'SUPER_ADMIN'
            ? 'admin'
            : callbackRes.user.role === 'MERCHANT'
              ? 'merchant-dashboard'
              : 'listings'
        );
        return;
      }

      window.location.assign(startRes.authorizeUrl);
    } catch (e) {
      setError(formatUserError(e, 'Unable to start Pi Network sign-in right now.'));
      setPiOauthBusy(false);
    }
  };

  const handleChangePassword = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    setMessage('');
    try {
      const needsCurrentPassword = user?.hasPassword !== false;
      const r = await apiRequest<{ revokedOtherSessions: number; passwordSetInitially?: boolean }>(
        '/api/v1/auth/change-password',
        {
          method: 'POST',
          body: JSON.stringify({
            ...(needsCurrentPassword ? { currentPassword: currentPw } : {}),
            newPassword: newPw,
          }),
        }
      );
      setCurrentPw('');
      setNewPw('');
      if (user && user.hasPassword === false) {
        onAuthChange({ ...user, hasPassword: true });
      }
      setMessage(
        r.passwordSetInitially
          ? `Account password set. ${r.revokedOtherSessions} other active session(s) signed out for safety.`
          : `Password updated. ${r.revokedOtherSessions} other active session(s) signed out for safety.`
      );
      await loadSessions();
    } catch (e) {
      setError(formatUserError(e));
    }
  };

  const handleEnrollWebAuthn = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    setMessage('');
    if (!browserSupportsWebAuthn()) {
      setError('This browser does not support WebAuthn biometric passkeys.');
      return;
    }
    setBiometricBusy(true);
    try {
      const optRes = await apiRequest<{
        challengeId: string;
        options: Parameters<typeof startRegistration>[0]['optionsJSON'];
      }>('/api/v1/auth/webauthn/register/options', {
        method: 'POST',
        body: JSON.stringify({}),
      });
      const attestation = await startRegistration({ optionsJSON: optRes.options });
      await apiRequest('/api/v1/auth/webauthn/register/verify', {
        method: 'POST',
        body: JSON.stringify({
          challengeId: optRes.challengeId,
          deviceLabel: deviceLabel.trim() || 'Biometric Passkey',
          response: attestation,
        }),
      });
      setMessage('Passkey registered! Orders of 100 Pi or more can now be confirmed via biometrics.');
      await loadSessions();
    } catch (e) {
      setError(formatUserError(e, 'Failed to register passkey.'));
    } finally {
      setBiometricBusy(false);
    }
  };

  const handleTriggerStepUp = async () => {
    setError('');
    setMessage('');
    setBiometricBusy(true);
    try {
      const optRes = await apiRequest<{
        challengeId: string;
        options: Parameters<typeof startAuthentication>[0]['optionsJSON'];
      }>('/api/v1/auth/webauthn/step-up/options', {
        method: 'POST',
        body: JSON.stringify({}),
      });
      const assertion = await startAuthentication({ optionsJSON: optRes.options });
      await apiRequest('/api/v1/auth/webauthn/step-up/verify', {
        method: 'POST',
        body: JSON.stringify({ challengeId: optRes.challengeId, response: assertion }),
      });
      setStepUpActive(true);
      setMessage('Biometric confirmation active for 15 minutes.');
      await loadSessions();
    } catch (e) {
      setError(formatUserError(e, 'Biometric confirmation failed.'));
    } finally {
      setBiometricBusy(false);
    }
  };

  const handleDeleteWebAuthn = async (credId: string) => {
    setError('');
    setMessage('');
    try {
      await apiRequest(`/api/v1/auth/webauthn/credentials/${encodeURIComponent(credId)}`, {
        method: 'DELETE',
      });
      setMessage('Passkey removed from account.');
      await loadSessions();
    } catch (e) {
      setError(formatUserError(e));
    }
  };

  if (user) {
    return (
      <div className="mx-auto max-w-4xl px-4 sm:px-6 py-8 sm:py-12 space-y-6">
        <PageHeader
          eyebrow={`${humanizeRole(user.role)} Account`}
          title={user.fullName}
          subtitle={`${
            user.email
              ? `${user.email} · Email: ${user.emailVerified ? 'Verified' : 'Unverified'}`
              : user.piUsername
                ? `@${user.piUsername} · Pi OAuth Authenticated`
                : 'Pi Pioneer Account'
          } · Two-Factor Auth: ${
            user.mfaEnabled ? 'Active' : user.role === 'MERCHANT' ? 'Setup Required' : 'Off'
          }`}
          breadcrumbs={[
            { label: 'Home', page: 'home' },
            { label: 'Account' },
          ]}
          onNavigate={onNavigate}
          actions={
            <>
              <Button type="button" variant="secondary" size="sm" onClick={handleLogout}>
                <LogOut className="h-3.5 w-3.5" />
                <span>Sign Out</span>
              </Button>
              <Button type="button" variant="danger" size="sm" onClick={handleLogoutAll}>
                Sign Out All Devices
              </Button>
            </>
          }
        />

        {error && <AlertBanner variant="error" message={error} onDismiss={() => setError('')} />}
        {message && <AlertBanner variant="success" message={message} onDismiss={() => setMessage('')} />}

        <Card highlight>
          <div className="space-y-4">
            {!user.emailVerified && verifyToken && (
              <div className="rounded-md border border-[#D4AF37]/30 bg-[#0B0D12] p-4 space-y-2.5">
                <div className="text-xs font-semibold text-[#F1F3F7]">Confirm Your Email Address</div>
                <div className="flex flex-col sm:flex-row gap-2">
                  <input
                    value={verifyToken}
                    onChange={(e) => setVerifyToken(e.target.value)}
                    className="flex-1 min-h-[40px] rounded-md border border-white/15 bg-[#121620] px-3 py-1.5 font-mono text-xs text-[#F1F3F7]"
                  />
                  <Button type="button" size="sm" onClick={handleVerifyEmail}>
                    Verify Email Now
                  </Button>
                </div>
              </div>
            )}

            <div className="flex flex-wrap gap-3">
              {user.role === 'MERCHANT' && (
                <Button type="button" onClick={() => onNavigate('merchant-dashboard')}>
                  Open Merchant Workspace
                </Button>
              )}
              {(user.role === 'ADMIN' || user.role === 'SUPER_ADMIN') && (
                <Button type="button" onClick={() => onNavigate('admin')}>
                  Open Admin Console
                </Button>
              )}
              <Button
                type="button"
                variant="secondary"
                onClick={async () => {
                  setError('');
                  setMessage('');
                  try {
                    const cfg: PublicPiConfig = await fetchPublicPiConfig();
                    const pi = ensurePiSdkInitialized(cfg);
                    const auth = await pi.authenticate(['username', 'wallet_address']);
                    const res = await apiRequest<{ piUsername: string; piUid: string }>('/api/v1/auth/pi-verify', {
                      method: 'POST',
                      body: JSON.stringify({ accessToken: auth.accessToken }),
                    });
                    onAuthChange({ ...user, piUsername: res.piUsername, piUid: res.piUid });
                    setMessage(`Linked Pi username @${res.piUsername}.`);
                  } catch (err) {
                    setError(formatUserError(err));
                  }
                }}
              >
                {user.piUsername ? `Pi Linked: @${user.piUsername}` : 'Link Pi Browser Account'}
              </Button>
              <Button type="button" variant="secondary" onClick={() => onNavigate('transactions')}>
                My Orders &amp; Receipts
              </Button>
              <Button type="button" variant="secondary" onClick={() => onNavigate('listings')}>
                Browse Marketplace
              </Button>
            </div>
          </div>
        </Card>

        <div className="grid grid-cols-1 gap-6 md:grid-cols-2">
          <Card>
            <form onSubmit={handleChangePassword} className="space-y-3">
              <div className="flex items-center gap-2 text-sm font-semibold text-[#F1F3F7]">
                <Lock className="h-4 w-4 text-[#D4AF37]" />
                <span>{user.hasPassword === false ? 'Set Account Password' : 'Update Password'}</span>
              </div>
              <p className="text-xs text-[#9AA3B5]">
                {user.hasPassword === false
                  ? 'You signed in with Pi OAuth. Optionally set a local password for backup recovery.'
                  : 'Changing your password automatically signs out all other logged-in devices.'}
              </p>
              {user.hasPassword !== false && (
                <InputField
                  required
                  type="password"
                  label="Current Password"
                  value={currentPw}
                  onChange={(e) => setCurrentPw(e.target.value)}
                />
              )}
              <InputField
                required
                type="password"
                minLength={8}
                label="New Password"
                hint="Minimum 8 characters with uppercase, lowercase, and a number."
                value={newPw}
                onChange={(e) => setNewPw(e.target.value)}
              />
              <Button type="submit">{user.hasPassword === false ? 'Set Password' : 'Update Password'}</Button>
            </form>
          </Card>

          <Card>
            <div className="space-y-3">
              <div className="flex items-center justify-between">
                <div className="flex items-center gap-2 text-sm font-semibold text-[#F1F3F7]">
                  <Shield className="h-4 w-4 text-[#D4AF37]" />
                  <span>Active Sessions</span>
                </div>
                <span className="font-mono text-xs text-[#9AA3B5] tabular-nums">{sessions.length} active</span>
              </div>
              <div className="divide-y divide-white/5 text-xs max-h-60 overflow-y-auto">
                {sessions.length === 0 ? (
                  <p className="text-[#9AA3B5] py-2">No active sessions found.</p>
                ) : (
                  sessions.map((s) => (
                    <div key={s.id} className="flex items-center justify-between gap-2 py-2.5">
                      <div className="min-w-0 space-y-0.5">
                        <div className="flex items-center gap-2">
                          <span className="font-mono text-[#F1F3F7] truncate">{s.ipAddress}</span>
                          {s.isCurrent && <StatusText tone="good">CURRENT</StatusText>}
                        </div>
                        <div className="text-[11px] text-[#7E8799] truncate">{s.userAgent}</div>
                      </div>
                      <Button type="button" variant="ghost" size="sm" onClick={() => handleRevokeSession(s.id)}>
                        Revoke
                      </Button>
                    </div>
                  ))
                )}
              </div>
            </div>
          </Card>
        </div>

        <Card>
          <div className="space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="flex items-center gap-2 text-sm font-semibold text-[#F1F3F7]">
                <Fingerprint className="h-4 w-4 text-[#D4AF37]" />
                <span>Biometric Passkeys (TouchID / FaceID)</span>
              </div>
              {webauthnCreds.length > 0 && (
                <div className="flex items-center gap-2">
                  <StatusText tone={stepUpActive ? 'good' : 'warn'}>
                    {stepUpActive ? 'HIGH-VALUE APPROVAL ACTIVE' : 'STEP-UP REQUIRED FOR >=100 PI'}
                  </StatusText>
                  {!stepUpActive && (
                    <Button type="button" size="sm" variant="secondary" disabled={biometricBusy} onClick={handleTriggerStepUp}>
                      Verify Now
                    </Button>
                  )}
                </div>
              )}
            </div>
            <p className="text-xs text-[#9AA3B5]">
              Add TouchID, FaceID, or a hardware security key for passwordless login and biometric approval on orders of 100 Pi or more.
            </p>
            <form onSubmit={handleEnrollWebAuthn} className="flex flex-col gap-3 sm:flex-row sm:items-end">
              <div className="flex-1">
                <InputField
                  required
                  minLength={2}
                  maxLength={80}
                  label="Passkey Label"
                  placeholder="e.g. MacBook TouchID or Phone FaceID"
                  value={deviceLabel}
                  onChange={(e) => setDeviceLabel(e.target.value)}
                />
              </div>
              <Button type="submit" disabled={biometricBusy}>
                <Fingerprint className="h-4 w-4" />
                <span>{biometricBusy ? 'Waiting for Device...' : 'Add Passkey'}</span>
              </Button>
            </form>

            {webauthnCreds.length > 0 && (
              <div className="divide-y divide-white/5 text-xs">
                {webauthnCreds.map((c) => (
                  <div key={c.id} className="flex flex-wrap items-center justify-between gap-2 py-2.5">
                    <div>
                      <div className="font-medium text-[#F1F3F7]">{c.deviceLabel}</div>
                      <div className="font-mono text-[11px] text-[#7E8799]">
                        {c.deviceType} · Added {formatShortDate(c.createdAt)}
                      </div>
                    </div>
                    <Button type="button" variant="danger" size="sm" onClick={() => handleDeleteWebAuthn(c.id)}>
                      Remove
                    </Button>
                  </div>
                ))}
              </div>
            )}
          </div>
        </Card>

        <IdleTimeoutPreferenceControl serverPolicy={idlePolicy} onLockNow={handleLogout} />
      </div>
    );
  }

  return (
    <div className="mx-auto max-w-xl px-4 sm:px-6 py-10 sm:py-14 space-y-6">
      <PageHeader
        eyebrow="Account Access"
        title={tab === 'register' ? 'Create Your Account' : 'Welcome Back'}
        subtitle={
          tab === 'register'
            ? 'Join as a Shopper to buy with Pi, or open a Merchant Storefront to sell worldwide.'
            : 'Sign in using your email and password or a registered biometric passkey.'
        }
        breadcrumbs={[
          { label: 'Home', page: 'home' },
          { label: tab === 'register' ? 'Register' : 'Sign In' },
        ]}
        onNavigate={onNavigate}
        actions={
          <SegmentedTabs
            ariaLabel="Account mode"
            activeId={tab}
            onChange={(id) => setTab(id as 'register' | 'login')}
            tabs={[
              { id: 'register', label: 'Create Account' },
              { id: 'login', label: 'Sign In' },
            ]}
          />
        }
      />

      {sessionNotice && (
        <AlertBanner
          variant="warning"
          message={sessionNotice}
          onDismiss={onClearSessionNotice}
        />
      )}
      {error && <AlertBanner variant="error" message={error} onDismiss={() => setError('')} />}
      {message && <AlertBanner variant="success" message={message} onDismiss={() => setMessage('')} />}

      {tab === 'register' ? (
        <Card>
          <form onSubmit={handleRegister} className="space-y-4">
            <div className="space-y-2">
              <div className="text-xs font-medium text-[#A3ACBE]">Choose Your Account Role</div>
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <button
                  type="button"
                  onClick={() => setAccountType('BUYER')}
                  className={`flex items-start gap-3 rounded-lg border p-3.5 text-left transition-colors cursor-pointer ${
                    accountType === 'BUYER'
                      ? 'border-[#D4AF37] bg-[#D4AF37]/10'
                      : 'border-white/15 bg-[#0B0D12] hover:border-white/30'
                  }`}
                >
                  <ShoppingBag className={`h-5 w-5 shrink-0 mt-0.5 ${accountType === 'BUYER' ? 'text-[#D4AF37]' : 'text-[#9AA3B5]'}`} />
                  <div>
                    <div className="text-sm font-semibold text-[#F1F3F7]">Shopper</div>
                    <div className="text-[11px] text-[#9AA3B5]">Buy products, request quotes &amp; track receipts</div>
                  </div>
                </button>
                <button
                  type="button"
                  onClick={() => setAccountType('MERCHANT')}
                  className={`flex items-start gap-3 rounded-lg border p-3.5 text-left transition-colors cursor-pointer ${
                    accountType === 'MERCHANT'
                      ? 'border-[#D4AF37] bg-[#D4AF37]/10'
                      : 'border-white/15 bg-[#0B0D12] hover:border-white/30'
                  }`}
                >
                  <Store className={`h-5 w-5 shrink-0 mt-0.5 ${accountType === 'MERCHANT' ? 'text-[#D4AF37]' : 'text-[#9AA3B5]'}`} />
                  <div>
                    <div className="text-sm font-semibold text-[#F1F3F7]">Merchant / Seller</div>
                    <div className="text-[11px] text-[#9AA3B5]">Publish listings, connect stores &amp; accept Pi</div>
                  </div>
                </button>
              </div>
            </div>

            <InputField
              required
              minLength={2}
              label="Full Name"
              placeholder="Alex Rivera"
              value={fullName}
              onChange={(e) => setFullName(e.target.value)}
            />

            <InputField
              required
              type="email"
              label="Email Address"
              placeholder="alex@company.com"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
            />

            <InputField
              required
              type="password"
              minLength={8}
              label="Password"
              hint="Minimum 8 characters, including uppercase, lowercase, and at least one number."
              value={password}
              onChange={(e) => setPassword(e.target.value)}
            />

            {accountType === 'MERCHANT' && (
              <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 pt-1 border-t border-white/10">
                <InputField
                  required
                  minLength={2}
                  label="Business / Store Name"
                  placeholder="Northstar Pi Goods"
                  value={businessName}
                  onChange={(e) => setBusinessName(e.target.value)}
                />
                <SelectField
                  label="Business Type"
                  value={legalEntityType}
                  onChange={(e) => setLegalEntityType(e.target.value)}
                >
                  <option value="INDIVIDUAL">Individual Seller</option>
                  <option value="SOLE_PROPRIETOR">Sole Proprietor</option>
                  <option value="LLC">LLC / Limited</option>
                  <option value="CORPORATION">Corporation</option>
                </SelectField>
                <div className="sm:col-span-2">
                  <InputField
                    required
                    label="Country / Region Code"
                    placeholder="US, GB, DE, SG..."
                    value={country}
                    onChange={(e) => setCountry(e.target.value)}
                  />
                </div>
              </div>
            )}

            <Button type="submit" disabled={submitting} className="w-full" size="lg">
              {submitting ? 'Creating Account...' : `Create ${accountType === 'MERCHANT' ? 'Merchant' : 'Shopper'} Account`}
            </Button>

            {accountType === 'BUYER' && (
              <>
                <div className="relative flex items-center py-1">
                  <div className="flex-grow border-t border-white/10" />
                  <span className="mx-3 text-[11px] text-[#7E8799]">or instant Pi Pioneer sign-in</span>
                  <div className="flex-grow border-t border-white/10" />
                </div>
                <Button
                  type="button"
                  variant="secondary"
                  disabled={piOauthBusy}
                  onClick={handlePiOAuthSignIn}
                  className="w-full"
                  size="lg"
                >
                  <span className="font-mono text-[#D4AF37] font-bold">π</span>
                  <span>{piOauthBusy ? 'Connecting to Pi Network...' : 'Continue with Pi'}</span>
                </Button>
              </>
            )}
          </form>
        </Card>
      ) : (
        <Card>
          <form onSubmit={handleLogin} className="space-y-4">
            <InputField
              required
              type="email"
              label="Email Address"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
            />
            <InputField
              required
              type="password"
              label="Password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
            />
            <InputField
              label="Two-Factor Authenticator Code (if enabled)"
              placeholder="6-digit code"
              value={mfaCode}
              onChange={(e) => setMfaCode(e.target.value)}
              className="font-mono"
            />
            <Button type="submit" disabled={submitting} className="w-full" size="lg">
              {submitting ? 'Signing In...' : 'Sign In'}
            </Button>
            <div className="relative flex items-center py-1">
              <div className="flex-grow border-t border-white/10" />
              <span className="mx-3 text-[11px] text-[#7E8799]">or instant sign-in options</span>
              <div className="flex-grow border-t border-white/10" />
            </div>
            <div className="grid grid-cols-1 gap-2.5">
              <Button
                type="button"
                variant="secondary"
                disabled={piOauthBusy}
                onClick={handlePiOAuthSignIn}
                className="w-full"
                size="lg"
              >
                <span className="font-mono text-[#D4AF37] font-bold">π</span>
                <span>{piOauthBusy ? 'Connecting to Pi Network...' : 'Continue with Pi'}</span>
              </Button>
              <Button
                type="button"
                variant="secondary"
                disabled={biometricBusy}
                onClick={handleWebAuthnLogin}
                className="w-full"
                size="lg"
              >
                <Fingerprint className="h-4 w-4 text-[#D4AF37]" />
                <span>{biometricBusy ? 'Checking Biometrics...' : 'Sign In with Biometric Passkey'}</span>
              </Button>
            </div>
          </form>
        </Card>
      )}
    </div>
  );
}

export function PiOAuthCallbackPage({
  onAuthChange,
  onNavigate,
}: {
  onAuthChange: (u: AuthUser | null) => void;
  onNavigate: (p: PageRoute, subTab?: string) => void;
}) {
  const [error, setError] = useState('');
  const [statusText, setStatusText] = useState('Verifying your Pi Network authorization with TRADE CONNECT PI...');
  const submittedRef = useRef(false);

  useEffect(() => {
    if (submittedRef.current) return;
    submittedRef.current = true;

    const hashParams = new URLSearchParams(window.location.hash.replace(/^#/, ''));
    const searchParams = new URLSearchParams(window.location.search);
    const accessToken = hashParams.get('access_token') || searchParams.get('access_token') || '';
    const state = hashParams.get('state') || searchParams.get('state') || '';
    const oauthError =
      hashParams.get('error') ||
      searchParams.get('error') ||
      '';
    const oauthErrorDescription =
      hashParams.get('error_description') ||
      searchParams.get('error_description') ||
      '';

    // Immediately remove any access_token fragment/query from browser URL bar & history
    if (window.location.hash || window.location.search) {
      window.history.replaceState({}, '', '/signin/callback');
    }

    if (oauthError) {
      apiRequest('/api/v1/auth/pi-oauth/callback', {
        method: 'POST',
        body: JSON.stringify({
          error: oauthError,
          errorDescription: oauthErrorDescription || undefined,
          state: state || '',
        }),
      })
        .then(() => {
          setError(`Pi Network authorization was cancelled or denied (${oauthErrorDescription || oauthError}).`);
        })
        .catch((e) => {
          setError(
            formatUserError(
              e,
              `Pi Network authorization failed or returned an invalid security state (${oauthErrorDescription || oauthError}).`
            )
          );
        });
      return;
    }

    if (!accessToken || !state) {
      setError('Missing Pi authorization token or security state parameter. Please initiate Pi Sign-In again.');
      return;
    }

    apiRequest<{ user: AuthUser; csrfToken: string }>('/api/v1/auth/pi-oauth/callback', {
      method: 'POST',
      body: JSON.stringify({ accessToken, state }),
    })
      .then((res) => {
        setCsrfToken(res.csrfToken);
        onAuthChange(res.user);
        setStatusText('Pi account verified. Redirecting to your workspace...');
        onNavigate(
          res.user.role === 'ADMIN' || res.user.role === 'SUPER_ADMIN'
            ? 'admin'
            : res.user.role === 'MERCHANT'
              ? 'merchant-dashboard'
              : 'listings'
        );
      })
      .catch((e) => {
        setError(formatUserError(e, 'Unable to verify your Pi Network sign-in.'));
      });
  }, [onAuthChange, onNavigate]);

  return (
    <div className="mx-auto max-w-md px-4 sm:px-6 py-16 space-y-6">
      <Card highlight className="space-y-4 text-center">
        <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-full border border-[#D4AF37]/40 bg-[#D4AF37]/15 font-mono text-lg font-bold text-[#D4AF37]">
          π
        </div>
        <h1 className="font-display text-xl font-bold text-[#F1F3F7]">Pi Network Sign-In</h1>
        {error ? (
          <div className="space-y-4 text-left">
            <AlertBanner variant="error" message={error} />
            <Button type="button" className="w-full" onClick={() => onNavigate('register', 'login')}>
              Return to Sign In
            </Button>
          </div>
        ) : (
          <p className="text-sm text-[#A3ACBE]">{statusText}</p>
        )}
      </Card>
    </div>
  );
}
