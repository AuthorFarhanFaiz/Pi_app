import { useEffect, useState } from 'react';
import {
  Bell,
  CalendarClock,
  CheckCircle2,
  Download,
  Fingerprint,
  KeyRound,
  Lock,
  LogOut,
  QrCode,
  Search,
  Send,
  Shield,
  ShieldAlert,
  ShieldCheck,
  Star,
  Store,
  Trash2,
  Users,
  Webhook,
} from 'lucide-react';
import {
  browserSupportsWebAuthn,
  startAuthentication,
  startRegistration,
} from '@simplewebauthn/browser';
import { ApiError, apiRequest, setCsrfToken, type AuthUser, type PageRoute } from '../lib/api';
import { PrivacyMask, PrivacyModeToggle } from '../lib/privacy';
import { IdleTimeoutPreferenceControl, type IdlePolicy } from '../components/IdleSessionManager';

interface ActiveSessionItem {
  id: string;
  ipAddress: string;
  userAgent: string;
  expiresAt: string;
  createdAt: string;
  isCurrent: boolean;
}

interface WebAuthnCredentialItem {
  id: string;
  credentialId: string;
  deviceLabel: string;
  deviceType: string;
  backedUp: boolean;
  createdAt: string;
  lastUsedAt: string | null;
}

interface AuditLogEntry {
  id: string;
  actor_user_id: string | null;
  actor_role: string | null;
  action: string;
  entity_type: string;
  entity_id: string;
  nature_of_change?: string;
  prev_hash?: string;
  entry_hash?: string;
  ip_address: string | null;
  created_at: string;
}

interface ChainVerificationResult {
  valid: boolean;
  totalEntries: number;
  verifiedEntries: number;
  brokenEntryId: string | null;
}

function downloadAuditCsv(filename: string, rows: AuditLogEntry[]) {
  const esc = (v: unknown) => {
    const s = String(v ?? '').replace(/"/g, '""');
    return `"${s}"`;
  };
  const header = [
    'Timestamp',
    'UserID',
    'ActorRole',
    'IPAddress',
    'Action',
    'EntityType',
    'EntityID',
    'NatureOfChange',
    'PrevHash',
    'EntryHash',
  ];
  const lines = [
    header.map(esc).join(','),
    ...rows.map((r) =>
      [
        r.created_at,
        r.actor_user_id || 'SYSTEM',
        r.actor_role || 'SYSTEM',
        r.ip_address || '',
        r.action,
        r.entity_type,
        r.entity_id,
        r.nature_of_change || '',
        r.prev_hash || '',
        r.entry_hash || '',
      ]
        .map(esc)
        .join(',')
    ),
  ];
  const blob = new Blob([lines.join('\n')], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}

export function AuthRegisterPage({
  user,
  onAuthChange,
  onNavigate,
  idlePolicy = { timeoutSeconds: 900, warningSeconds: 60 },
  sessionNotice = '',
  onClearSessionNotice,
}: {
  user: AuthUser | null;
  onAuthChange: (u: AuthUser | null) => void;
  onNavigate: (p: PageRoute) => void;
  idlePolicy?: IdlePolicy;
  sessionNotice?: string;
  onClearSessionNotice?: () => void;
}) {
  const [tab, setTab] = useState<'login' | 'register'>('register');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [fullName, setFullName] = useState('');
  const [accountType, setAccountType] = useState<'MERCHANT' | 'BUYER' | 'ADMIN_BOOTSTRAP'>('MERCHANT');
  const [businessName, setBusinessName] = useState('');
  const [legalEntityType, setLegalEntityType] = useState('LLC');
  const [country, setCountry] = useState('US');
  const [mfaCode, setMfaCode] = useState('');
  const [verifyToken, setVerifyToken] = useState('');
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const [sessions, setSessions] = useState<ActiveSessionItem[]>([]);
  const [webauthnCreds, setWebauthnCreds] = useState<WebAuthnCredentialItem[]>([]);
  const [stepUpActive, setStepUpActive] = useState(false);
  const [deviceLabel, setDeviceLabel] = useState('TouchID / FaceID Passkey');
  const [biometricBusy, setBiometricBusy] = useState(false);
  const [currentPw, setCurrentPw] = useState('');
  const [newPw, setNewPw] = useState('');

  const loadSessions = async () => {
    try {
      const [sessRes, waRes] = await Promise.all([
        apiRequest<{ sessions: ActiveSessionItem[] }>('/api/v1/auth/sessions'),
        apiRequest<{ credentials: WebAuthnCredentialItem[]; stepUpActive: boolean }>('/api/v1/auth/webauthn/credentials').catch(() => ({
          credentials: [],
          stepUpActive: false,
        })),
      ]);
      setSessions(sessRes.sessions);
      setWebauthnCreds(waRes.credentials);
      setStepUpActive(waRes.stepUpActive);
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
        setMessage('Account created. Verify your email below to unlock full verification status.');
      } else {
        setMessage('Account created successfully.');
      }
    } catch (e) {
      setError((e as Error).message);
    }
  };

  const handleLogin = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    setMessage('');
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
      setError((e as Error).message);
    }
  };

  const handleWebAuthnLogin = async () => {
    setError('');
    setMessage('');
    if (!browserSupportsWebAuthn()) {
      setError('WebAuthn / biometric hardware passkeys are not supported by this browser.');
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
      setError(e instanceof Error ? e.message : 'Biometric WebAuthn login failed');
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
      setError((e as Error).message);
    }
  };

  const handleLogout = async () => {
    await apiRequest('/api/v1/auth/logout', { method: 'POST' });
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
      setError((e as Error).message);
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
        setMessage('Selected session revoked.');
        await loadSessions();
      }
    } catch (e) {
      setError((e as Error).message);
    }
  };

  const handleChangePassword = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    setMessage('');
    try {
      const r = await apiRequest<{ revokedOtherSessions: number }>('/api/v1/auth/change-password', {
        method: 'POST',
        body: JSON.stringify({ currentPassword: currentPw, newPassword: newPw }),
      });
      setCurrentPw('');
      setNewPw('');
      setMessage(
        `Password updated. ${r.revokedOtherSessions} other active session(s) signed out for security.`
      );
      await loadSessions();
    } catch (e) {
      setError((e as Error).message);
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
      setMessage('Biometric hardware passkey enrolled! High-value transactions (>= 100 Pi) are now hardware-protected.');
      await loadSessions();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Failed to enroll biometric passkey');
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
      setMessage('Biometric WebAuthn step-up verified! High-value transactions unlocked for 15 minutes.');
      await loadSessions();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Biometric step-up failed');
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
      setMessage('Biometric hardware passkey removed from account.');
      await loadSessions();
    } catch (e) {
      setError((e as Error).message);
    }
  };

  if (user) {
    return (
      <div className="mx-auto max-w-3xl px-6 py-14 space-y-6">
        <div className="rounded-lg border border-white/10 bg-[#121620] p-8 space-y-5">
          <div className="flex flex-wrap items-center justify-between gap-4">
            <div>
              <div className="text-xs text-[#D4AF37]">{user.role} Session Active</div>
              <h1 className="font-display text-2xl font-bold text-[#F1F3F7]">{user.fullName}</h1>
              <div className="text-xs text-[#9AA3B5]">
                {user.email} · Email {user.emailVerified ? 'Verified' : 'Unverified'} · TOTP MFA{' '}
                {user.mfaEnabled ? 'Enabled' : user.role === 'MERCHANT' ? 'Setup Required' : 'Disabled'}
              </div>
            </div>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={handleLogout}
                className="inline-flex items-center gap-1.5 rounded-md border border-white/15 px-3.5 py-2 text-xs text-[#F1F3F7] hover:bg-white/5 whitespace-nowrap shrink-0 cursor-pointer"
              >
                <LogOut className="h-3.5 w-3.5" />
                Sign Out
              </button>
              <button
                type="button"
                onClick={handleLogoutAll}
                className="inline-flex items-center gap-1.5 rounded-md border border-red-500/35 bg-red-500/10 px-3.5 py-2 text-xs text-red-200 hover:bg-red-500/20 whitespace-nowrap shrink-0 cursor-pointer"
              >
                Sign Out All Devices
              </button>
            </div>
          </div>

          {!user.emailVerified && verifyToken && (
            <div className="rounded-md border border-[#D4AF37]/30 bg-[#D4AF37]/10 p-4 space-y-2">
              <div className="text-xs font-semibold text-[#F1F3F7]">Complete Email Verification</div>
              <div className="flex gap-2">
                <input value={verifyToken} onChange={(e) => setVerifyToken(e.target.value)} className="flex-1 rounded-md border border-white/15 bg-[#0B0D12] px-3 py-1.5 font-mono text-xs text-[#F1F3F7]" />
                <button type="button" onClick={handleVerifyEmail} className="rounded-md bg-[#D4AF37] px-4 py-1.5 text-xs font-semibold text-[#0B0D12] whitespace-nowrap shrink-0 cursor-pointer">
                  Verify Now
                </button>
              </div>
            </div>
          )}

          {error && <div className="rounded-md border border-red-500/30 bg-red-500/10 p-3 text-xs text-red-200">{error}</div>}
          {message && <div className="rounded-md border border-emerald-500/30 bg-emerald-500/10 p-3 text-xs text-emerald-200">{message}</div>}

          <div className="flex flex-wrap gap-3 pt-2">
            {user.role === 'MERCHANT' && (
              <button type="button" onClick={() => onNavigate('merchant-dashboard')} className="rounded-md bg-[#D4AF37] px-4 py-2.5 text-xs font-semibold text-[#0B0D12] cursor-pointer">
                Open Merchant Dashboard
              </button>
            )}
            {(user.role === 'ADMIN' || user.role === 'SUPER_ADMIN') && (
              <button type="button" onClick={() => onNavigate('admin')} className="rounded-md bg-[#D4AF37] px-4 py-2.5 text-xs font-semibold text-[#0B0D12] cursor-pointer">
                Open Admin Console
              </button>
            )}
            <button type="button" onClick={() => onNavigate('transactions')} className="rounded-md border border-white/15 px-4 py-2.5 text-xs font-medium text-[#F1F3F7] cursor-pointer">
              Transaction History
            </button>
            <button type="button" onClick={() => onNavigate('listings')} className="rounded-md border border-white/15 px-4 py-2.5 text-xs font-medium text-[#F1F3F7] cursor-pointer">
              Browse Catalog &amp; Matching
            </button>
          </div>
        </div>

        <div className="grid grid-cols-1 gap-6 md:grid-cols-2">
          <form onSubmit={handleChangePassword} className="rounded-lg border border-white/10 bg-[#121620] p-6 space-y-3">
            <div className="flex items-center gap-2 text-sm font-semibold text-[#F1F3F7]">
              <Lock className="h-4 w-4 text-[#D4AF37]" />
              Rotate Account Password
            </div>
            <p className="text-xs text-[#9AA3B5]">
              Updating your password automatically revokes all other active device sessions.
            </p>
            <input
              required
              type="password"
              placeholder="Current Password"
              value={currentPw}
              onChange={(e) => setCurrentPw(e.target.value)}
              className="w-full rounded-md border border-white/15 bg-[#0B0D12] px-3 py-2 text-xs text-[#F1F3F7]"
            />
            <input
              required
              type="password"
              minLength={8}
              placeholder="New Password (upper, lower & number)"
              value={newPw}
              onChange={(e) => setNewPw(e.target.value)}
              className="w-full rounded-md border border-white/15 bg-[#0B0D12] px-3 py-2 text-xs text-[#F1F3F7]"
            />
            <button type="submit" className="rounded-md bg-[#D4AF37] px-4 py-2 text-xs font-semibold text-[#0B0D12] hover:bg-[#E5C158] cursor-pointer">
              Update Password
            </button>
          </form>

          <div className="rounded-lg border border-white/10 bg-[#121620] p-6 space-y-3">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2 text-sm font-semibold text-[#F1F3F7]">
                <Shield className="h-4 w-4 text-[#D4AF37]" />
                Active Sessions
              </div>
              <span className="font-mono text-xs text-[#9AA3B5] tabular-nums">{sessions.length} active</span>
            </div>
            <div className="divide-y divide-white/5 text-xs max-h-56 overflow-y-auto">
              {sessions.length === 0 ? (
                <p className="text-[#9AA3B5] py-2">No active sessions found.</p>
              ) : (
                sessions.map((s) => (
                  <div key={s.id} className="flex items-center justify-between gap-2 py-2.5">
                    <div className="min-w-0 space-y-0.5">
                      <div className="flex items-center gap-2">
                        <span className="font-mono text-[#F1F3F7] truncate">{s.ipAddress}</span>
                        {s.isCurrent && (
                          <span className="rounded border border-emerald-500/40 bg-emerald-500/15 px-1.5 py-0.5 font-mono text-[10px] text-emerald-300">
                            CURRENT
                          </span>
                        )}
                      </div>
                      <div className="text-[11px] text-[#7E8799] truncate">{s.userAgent}</div>
                    </div>
                    <button
                      type="button"
                      onClick={() => handleRevokeSession(s.id)}
                      className="rounded border border-white/15 px-2.5 py-1 text-[11px] text-[#F1F3F7] hover:bg-red-500/15 hover:border-red-500/35 hover:text-red-200 whitespace-nowrap shrink-0 cursor-pointer"
                    >
                      Revoke
                    </button>
                  </div>
                ))
              )}
            </div>
          </div>
        </div>

        <div className="rounded-lg border border-white/10 bg-[#121620] p-6 space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-2 text-sm font-semibold text-[#F1F3F7]">
              <Fingerprint className="h-4 w-4 text-[#D4AF37]" />
              Biometric Hardware Passkeys (WebAuthn · TouchID / FaceID)
            </div>
            {webauthnCreds.length > 0 && (
              <div className="flex items-center gap-2">
                <span
                  className={`rounded border px-2 py-0.5 font-mono text-[10px] ${
                    stepUpActive
                      ? 'border-emerald-500/40 bg-emerald-500/15 text-emerald-300'
                      : 'border-amber-500/40 bg-amber-500/15 text-amber-300'
                  }`}
                >
                  {stepUpActive ? 'HIGH-VALUE STEP-UP ACTIVE' : 'STEP-UP REQUIRED FOR >=100 PI'}
                </span>
                {!stepUpActive && (
                  <button
                    type="button"
                    disabled={biometricBusy}
                    onClick={handleTriggerStepUp}
                    className="rounded border border-[#D4AF37]/40 bg-[#D4AF37]/10 px-2.5 py-1 text-[11px] font-semibold text-[#D4AF37] hover:bg-[#D4AF37] hover:text-[#0B0D12] cursor-pointer"
                  >
                    Verify Step-Up
                  </button>
                )}
              </div>
            )}
          </div>
          <p className="text-xs text-[#9AA3B5]">
            Register TouchID, FaceID, or a FIDO2 hardware key for passwordless login and mandatory biometric verification on high-value Pi orders (&ge; 100 Pi).
          </p>
          <form onSubmit={handleEnrollWebAuthn} className="flex flex-col gap-3 sm:flex-row">
            <input
              required
              minLength={2}
              maxLength={80}
              placeholder="Passkey Label (e.g. MacBook TouchID)"
              value={deviceLabel}
              onChange={(e) => setDeviceLabel(e.target.value)}
              className="flex-1 rounded-md border border-white/15 bg-[#0B0D12] px-3 py-2 text-xs text-[#F1F3F7]"
            />
            <button
              type="submit"
              disabled={biometricBusy}
              className="inline-flex items-center justify-center gap-1.5 rounded-md bg-[#D4AF37] px-4 py-2 text-xs font-semibold text-[#0B0D12] hover:bg-[#E5C158] disabled:opacity-50 whitespace-nowrap cursor-pointer"
            >
              <Fingerprint className="h-3.5 w-3.5" />
              {biometricBusy ? 'Waiting for Hardware...' : 'Enroll Biometric Passkey'}
            </button>
          </form>

          {webauthnCreds.length > 0 && (
            <div className="divide-y divide-white/5 text-xs">
              {webauthnCreds.map((c) => (
                <div key={c.id} className="flex flex-wrap items-center justify-between gap-2 py-2.5">
                  <div>
                    <div className="font-medium text-[#F1F3F7]">{c.deviceLabel}</div>
                    <div className="font-mono text-[11px] text-[#7E8799]">
                      {c.deviceType} · Registered {c.createdAt.slice(0, 16)}
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={() => handleDeleteWebAuthn(c.id)}
                    className="rounded border border-red-500/35 bg-red-500/10 px-2.5 py-1 text-[11px] text-red-200 hover:bg-red-500/20 cursor-pointer"
                  >
                    Remove Passkey
                  </button>
                </div>
              ))}
            </div>
          )}
        </div>

        <IdleTimeoutPreferenceControl serverPolicy={idlePolicy} onLockNow={handleLogout} />
      </div>
    );
  }

  return (
    <div className="mx-auto max-w-xl px-6 py-16 space-y-6">
      <div className="flex items-center justify-between">
        <h1 className="font-display text-3xl font-bold text-[#F1F3F7]">
          {tab === 'register' ? 'Create Account' : 'Sign In'}
        </h1>
        <div className="flex rounded-md border border-white/10 bg-[#121620] p-1">
          <button
            type="button"
            onClick={() => setTab('register')}
            className={`rounded px-3 py-1.5 text-xs font-medium cursor-pointer ${tab === 'register' ? 'bg-[#D4AF37] text-[#0B0D12]' : 'text-[#A3ACBE]'}`}
          >
            Register
          </button>
          <button
            type="button"
            onClick={() => setTab('login')}
            className={`rounded px-3 py-1.5 text-xs font-medium cursor-pointer ${tab === 'login' ? 'bg-[#D4AF37] text-[#0B0D12]' : 'text-[#A3ACBE]'}`}
          >
            Sign In
          </button>
        </div>
      </div>

      {sessionNotice && (
        <div className="flex items-start justify-between gap-3 rounded-md border border-amber-500/35 bg-amber-500/10 p-3.5 text-xs text-amber-200">
          <div className="flex items-start gap-2">
            <ShieldAlert className="h-4 w-4 shrink-0 mt-0.5 text-amber-300" />
            <span>{sessionNotice}</span>
          </div>
          {onClearSessionNotice && (
            <button
              type="button"
              onClick={onClearSessionNotice}
              className="text-[11px] text-amber-300 underline shrink-0 cursor-pointer"
            >
              Dismiss
            </button>
          )}
        </div>
      )}
      {error && <div className="rounded-md border border-red-500/30 bg-red-500/10 p-3 text-xs text-red-200">{error}</div>}
      {message && <div className="rounded-md border border-emerald-500/30 bg-emerald-500/10 p-3 text-xs text-emerald-200">{message}</div>}

      {tab === 'register' ? (
        <form onSubmit={handleRegister} className="rounded-lg border border-white/10 bg-[#121620] p-6 space-y-4">
          <label className="block space-y-1 text-xs text-[#A3ACBE]">
            <span>Account Type</span>
            <select value={accountType} onChange={(e) => setAccountType(e.target.value as 'MERCHANT' | 'BUYER' | 'ADMIN_BOOTSTRAP')} className="w-full rounded-md border border-white/15 bg-[#0B0D12] px-3 py-2 text-sm text-[#F1F3F7]">
              <option value="MERCHANT">Merchant / Seller / Store Owner</option>
              <option value="BUYER">Buyer / Procurement Account</option>
              <option value="ADMIN_BOOTSTRAP">Initial Super Admin (only if no admin exists yet)</option>
            </select>
          </label>
          <label className="block space-y-1 text-xs text-[#A3ACBE]">
            <span>Full Name</span>
            <input required minLength={2} value={fullName} onChange={(e) => setFullName(e.target.value)} className="w-full rounded-md border border-white/15 bg-[#0B0D12] px-3 py-2 text-sm text-[#F1F3F7]" />
          </label>
          <label className="block space-y-1 text-xs text-[#A3ACBE]">
            <span>Work Email</span>
            <input required type="email" value={email} onChange={(e) => setEmail(e.target.value)} className="w-full rounded-md border border-white/15 bg-[#0B0D12] px-3 py-2 text-sm text-[#F1F3F7]" />
          </label>
          <label className="block space-y-1 text-xs text-[#A3ACBE]">
            <span>Password (min 8 chars, upper, lower &amp; number)</span>
            <input required type="password" minLength={8} value={password} onChange={(e) => setPassword(e.target.value)} className="w-full rounded-md border border-white/15 bg-[#0B0D12] px-3 py-2 text-sm text-[#F1F3F7]" />
          </label>

          {accountType === 'MERCHANT' && (
            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
              <label className="space-y-1 text-xs text-[#A3ACBE]">
                <span>Business / Store Name</span>
                <input required minLength={2} value={businessName} onChange={(e) => setBusinessName(e.target.value)} className="w-full rounded-md border border-white/15 bg-[#0B0D12] px-3 py-2 text-sm text-[#F1F3F7]" />
              </label>
              <label className="space-y-1 text-xs text-[#A3ACBE]">
                <span>Entity Type</span>
                <select value={legalEntityType} onChange={(e) => setLegalEntityType(e.target.value)} className="w-full rounded-md border border-white/15 bg-[#0B0D12] px-3 py-2 text-sm text-[#F1F3F7]">
                  <option value="INDIVIDUAL">Individual Seller</option>
                  <option value="SOLE_PROPRIETOR">Sole Proprietor</option>
                  <option value="LLC">LLC</option>
                  <option value="CORPORATION">Corporation</option>
                </select>
              </label>
              <label className="space-y-1 text-xs text-[#A3ACBE] sm:col-span-2">
                <span>Country / Jurisdiction</span>
                <input required value={country} onChange={(e) => setCountry(e.target.value)} className="w-full rounded-md border border-white/15 bg-[#0B0D12] px-3 py-2 text-sm text-[#F1F3F7]" />
              </label>
            </div>
          )}

          <button type="submit" className="w-full rounded-md bg-[#D4AF37] py-2.5 text-xs font-semibold text-[#0B0D12] hover:bg-[#E5C158] cursor-pointer">
            Create Account
          </button>
        </form>
      ) : (
        <form onSubmit={handleLogin} className="rounded-lg border border-white/10 bg-[#121620] p-6 space-y-4">
          <label className="block space-y-1 text-xs text-[#A3ACBE]">
            <span>Email</span>
            <input required type="email" value={email} onChange={(e) => setEmail(e.target.value)} className="w-full rounded-md border border-white/15 bg-[#0B0D12] px-3 py-2 text-sm text-[#F1F3F7]" />
          </label>
          <label className="block space-y-1 text-xs text-[#A3ACBE]">
            <span>Password</span>
            <input required type="password" value={password} onChange={(e) => setPassword(e.target.value)} className="w-full rounded-md border border-white/15 bg-[#0B0D12] px-3 py-2 text-sm text-[#F1F3F7]" />
          </label>
          <label className="block space-y-1 text-xs text-[#A3ACBE]">
            <span>MFA Code (only if enabled)</span>
            <input value={mfaCode} onChange={(e) => setMfaCode(e.target.value)} placeholder="6-digit code" className="w-full rounded-md border border-white/15 bg-[#0B0D12] px-3 py-2 font-mono text-sm text-[#F1F3F7]" />
          </label>
          <button type="submit" className="w-full rounded-md bg-[#D4AF37] py-2.5 text-xs font-semibold text-[#0B0D12] hover:bg-[#E5C158] cursor-pointer">
            Sign In
          </button>
          <div className="relative flex items-center py-1">
            <div className="flex-grow border-t border-white/10" />
            <span className="mx-3 text-[11px] text-[#7E8799]">or biometric hardware</span>
            <div className="flex-grow border-t border-white/10" />
          </div>
          <button
            type="button"
            disabled={biometricBusy}
            onClick={handleWebAuthnLogin}
            className="w-full inline-flex items-center justify-center gap-2 rounded-md border border-[#D4AF37]/45 bg-[#D4AF37]/10 py-2.5 text-xs font-semibold text-[#D4AF37] hover:bg-[#D4AF37]/20 disabled:opacity-50 cursor-pointer"
          >
            <Fingerprint className="h-4 w-4" />
            {biometricBusy ? 'Verifying Biometrics...' : 'Sign In with Biometric Passkey (TouchID / FaceID)'}
          </button>
        </form>
      )}
    </div>
  );
}

export function MerchantDashboardPage({
  user,
  onAuthChange,
  onNavigate,
  idlePolicy = { timeoutSeconds: 900, warningSeconds: 60 },
}: {
  user: AuthUser | null;
  onAuthChange?: (u: AuthUser | null) => void;
  onNavigate: (p: PageRoute) => void;
  idlePolicy?: IdlePolicy;
}) {
  const [section, setSection] = useState<
    'overview' | 'stores' | 'catalog' | 'orders' | 'recurring' | 'quick-send' | 'developers' | 'kyb' | 'audit'
  >('overview');
  const [data, setData] = useState<Record<string, unknown> | null>(null);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  // Store form
  const [storeName, setStoreName] = useState('');
  const [storePlatform, setStorePlatform] = useState('WOOCOMMERCE');
  const [storeUrl, setStoreUrl] = useState('https://');

  // Product form
  const [sku, setSku] = useState('');
  const [prodTitle, setProdTitle] = useState('');
  const [prodDesc, setProdDesc] = useState('');
  const [prodPricePi, setProdPricePi] = useState('12.5');
  const [prodStock, setProdStock] = useState(10);

  // API key & Webhook
  const [keyLabel, setKeyLabel] = useState('WooCommerce Production Key');
  const [newPlaintextKey, setNewPlaintextKey] = useState('');
  const [webhookUrl, setWebhookUrl] = useState('https://example.com/?wc-api=ptc_pi_webhook');
  const [newWebhookSecret, setNewWebhookSecret] = useState('');

  // KYB, Profile & Security
  const [kybDoc, setKybDoc] = useState('');
  const [kybJurisdiction, setKybJurisdiction] = useState('US');
  const [mfaSecret, setMfaSecret] = useState('');
  const [mfaQrUrl, setMfaQrUrl] = useState('');
  const [mfaOtpAuthUrl, setMfaOtpAuthUrl] = useState('');
  const [mfaCode, setMfaCode] = useState('');
  const [mfaEnabledState, setMfaEnabledState] = useState<boolean>(Boolean(user?.mfaEnabled));
  const [disableMfaPw, setDisableMfaPw] = useState('');
  const [disableMfaCode, setDisableMfaCode] = useState('');
  const [profSupportEmail, setProfSupportEmail] = useState('');
  const [profWebsiteUrl, setProfWebsiteUrl] = useState('');
  const [profWalletPublic, setProfWalletPublic] = useState('');
  const [profCountry, setProfCountry] = useState('');
  const [sessions, setSessions] = useState<ActiveSessionItem[]>([]);
  const [webauthnCreds, setWebauthnCreds] = useState<WebAuthnCredentialItem[]>([]);
  const [stepUpActive, setStepUpActive] = useState(false);
  const [deviceLabel, setDeviceLabel] = useState('Merchant TouchID / Hardware Key');
  const [biometricBusy, setBiometricBusy] = useState(false);
  const [needsQsStepUp, setNeedsQsStepUp] = useState(false);
  const [changePwCurrent, setChangePwCurrent] = useState('');
  const [changePwNext, setChangePwNext] = useState('');
  const [auditSearch, setAuditSearch] = useState('');
  const [auditActionFilter, setAuditActionFilter] = useState('');

  // Dispute responses
  const [disputeResponses, setDisputeResponses] = useState<Record<string, string>>({});

  // Recurring plans & customer subscriptions
  const [planName, setPlanName] = useState('');
  const [planInterval, setPlanInterval] = useState<'WEEKLY' | 'MONTHLY' | 'QUARTERLY' | 'YEARLY'>('MONTHLY');
  const [planAmountPi, setPlanAmountPi] = useState('15.0');
  const [planDesc, setPlanDesc] = useState('');
  const [subPlanId, setSubPlanId] = useState('');
  const [subCustomerEmail, setSubCustomerEmail] = useState('');
  const [subCustomerWallet, setSubCustomerWallet] = useState('');
  const [issueInitialInvoice, setIssueInitialInvoice] = useState(true);

  // Quick Send & Favorites
  const [qsAddress, setQsAddress] = useState('');
  const [qsLabel, setQsLabel] = useState('');
  const [qsEmail, setQsEmail] = useState('');
  const [qsAmountPi, setQsAmountPi] = useState('5.0');
  const [qsMemo, setQsMemo] = useState('Quick Send Pi Payment Request');
  const [favAddressInput, setFavAddressInput] = useState('');
  const [favLabelInput, setFavLabelInput] = useState('');

  const loadDashboard = async () => {
    try {
      const [res, sessRes, waRes] = await Promise.all([
        apiRequest<Record<string, unknown>>('/api/v1/merchants/dashboard'),
        apiRequest<{ sessions: ActiveSessionItem[] }>('/api/v1/auth/sessions').catch(() => ({ sessions: [] })),
        apiRequest<{ credentials: WebAuthnCredentialItem[]; stepUpActive: boolean }>('/api/v1/auth/webauthn/credentials').catch(() => ({
          credentials: [],
          stepUpActive: false,
        })),
      ]);
      setData(res);
      setSessions(sessRes.sessions);
      setWebauthnCreds(waRes.credentials);
      setStepUpActive(waRes.stepUpActive);
      if (typeof res.mfaEnabled === 'boolean') {
        setMfaEnabledState(res.mfaEnabled);
      }
      const m = (res.merchant || {}) as Record<string, unknown>;
      setProfSupportEmail((prev) => prev || String(m.support_email || ''));
      setProfWebsiteUrl((prev) => prev || String(m.website_url || ''));
      setProfWalletPublic((prev) => prev || String(m.pi_app_wallet_public || ''));
      setProfCountry((prev) => prev || String(m.country || ''));
      const plans = (res.recurringPlans || []) as Array<Record<string, unknown>>;
      if (plans.length > 0 && !subPlanId) {
        setSubPlanId(String(plans[0].id));
      }
    } catch (e) {
      setError((e as Error).message);
    }
  };

  useEffect(() => {
    if (user && (user.role === 'MERCHANT' || user.role === 'ADMIN' || user.role === 'SUPER_ADMIN')) {
      setMfaEnabledState(Boolean(user.mfaEnabled));
      void loadDashboard();
    }
  }, [user]);

  if (!user || user.role === 'BUYER') {
    return (
      <div className="mx-auto max-w-2xl px-6 py-20 text-center space-y-4">
        <Store className="mx-auto h-8 w-8 text-[#7E8799]" />
        <h1 className="font-display text-2xl font-bold text-[#F1F3F7]">Merchant Portal Access Required</h1>
        <p className="text-sm text-[#A3ACBE]">Register or sign in with a Merchant account to manage stores, API credentials, listings, and settlements.</p>
        <button type="button" onClick={() => onNavigate('register')} className="rounded-md bg-[#D4AF37] px-5 py-2.5 text-xs font-semibold text-[#0B0D12] cursor-pointer">
          Register / Sign In as Merchant
        </button>
      </div>
    );
  }

  const merchant = (data?.merchant || {}) as Record<string, unknown>;
  const metrics = (data?.metrics || {}) as Record<string, string | number>;
  const stores = (data?.stores || []) as Array<Record<string, unknown>>;
  const apiKeys = (data?.apiKeys || []) as Array<Record<string, unknown>>;
  const webhooks = (data?.webhooks || []) as Array<Record<string, unknown>>;
  const webhookLogs = (data?.webhookLogs || []) as Array<Record<string, unknown>>;
  const recentOrders = (data?.recentOrders || []) as Array<Record<string, unknown>>;
  const disputes = (data?.disputes || []) as Array<Record<string, unknown>>;
  const notifications = (data?.notifications || []) as Array<Record<string, unknown>>;
  const recurringPlans = (data?.recurringPlans || []) as Array<Record<string, unknown>>;
  const customerSubscriptions = (data?.customerSubscriptions || []) as Array<Record<string, unknown>>;
  const recurringInvoices = (data?.recurringInvoices || []) as Array<Record<string, unknown>>;
  const favoriteWallets = (data?.favoriteWallets || []) as Array<Record<string, unknown>>;
  const quickSends = (data?.quickSends || []) as Array<Record<string, unknown>>;
  const custodialA2uEnabled = Boolean(data?.custodialA2uEnabled);
  const activityLogs = (data?.activityLogs || []) as AuditLogEntry[];
  const unreadNotifications = notifications.filter((n) => !n.is_read);
  const openDisputesCount = disputes.filter((d) => String(d.status) === 'OPEN').length;
  const filteredMerchantAuditLogs = activityLogs.filter((l) => {
    if (auditActionFilter && l.action !== auditActionFilter) return false;
    if (auditSearch.trim()) {
      const q = auditSearch.trim().toLowerCase();
      return `${l.action} ${l.entity_type} ${l.entity_id} ${l.nature_of_change || ''} ${l.ip_address || ''} ${l.actor_user_id || ''}`
        .toLowerCase()
        .includes(q);
    }
    return true;
  });

  const handleConnectStore = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    setNotice('');
    try {
      await apiRequest('/api/v1/merchants/stores', {
        method: 'POST',
        body: JSON.stringify({
          storeName,
          platform: storePlatform,
          storeUrl,
          environment: 'TESTNET',
        }),
      });
      setStoreName('');
      setNotice('Store connected in TESTNET mode.');
      await loadDashboard();
    } catch (e) {
      setError((e as Error).message);
    }
  };

  const handleCreateProduct = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    setNotice('');
    try {
      await apiRequest('/api/v1/merchants/products', {
        method: 'POST',
        body: JSON.stringify({
          sku,
          title: prodTitle,
          description: prodDesc,
          categoryId: 'cat_electronics',
          pricePi: prodPricePi,
          stock: prodStock,
        }),
      });
      setSku('');
      setProdTitle('');
      setProdDesc('');
      setNotice('Product published to verified merchant catalog.');
      await loadDashboard();
    } catch (e) {
      setError((e as Error).message);
    }
  };

  const handleCreateKey = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    try {
      const r = await apiRequest<{ apiKey: string }>('/api/v1/merchants/api-keys', {
        method: 'POST',
        body: JSON.stringify({ label: keyLabel, environment: 'TESTNET' }),
      });
      setNewPlaintextKey(r.apiKey);
      await loadDashboard();
    } catch (e) {
      setError((e as Error).message);
    }
  };

  const handleRevokeKey = async (id: string) => {
    setError('');
    setNotice('');
    try {
      await apiRequest(`/api/v1/merchants/api-keys/${encodeURIComponent(id)}`, { method: 'DELETE' });
      setNotice('API key revoked immediately.');
      await loadDashboard();
    } catch (e) {
      setError((e as Error).message);
    }
  };

  const handleCreateWebhook = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    setNotice('');
    try {
      const r = await apiRequest<{ signingSecret: string }>('/api/v1/merchants/webhooks', {
        method: 'POST',
        body: JSON.stringify({ url: webhookUrl }),
      });
      setNewWebhookSecret(r.signingSecret);
      setNotice('Webhook endpoint registered with HMAC-SHA256 signing.');
      await loadDashboard();
    } catch (e) {
      setError((e as Error).message);
    }
  };

  const handleTestWebhook = async (id: string) => {
    setError('');
    setNotice('');
    try {
      const r = await apiRequest<{ delivery: { status: string; httpStatus: number | null; lastError: string | null } | null }>(
        `/api/v1/merchants/webhooks/${encodeURIComponent(id)}/test`,
        { method: 'POST' }
      );
      const d = r.delivery;
      if (d?.status === 'DELIVERED') {
        setNotice(`Signed webhook.test event delivered (HTTP ${d.httpStatus ?? 200}).`);
      } else {
        setError(`Test webhook delivery failed: ${d?.lastError || 'Endpoint unreachable'}`);
      }
      await loadDashboard();
    } catch (e) {
      setError((e as Error).message);
    }
  };

  const handleDeleteWebhook = async (id: string) => {
    setError('');
    setNotice('');
    try {
      await apiRequest(`/api/v1/merchants/webhooks/${encodeURIComponent(id)}`, { method: 'DELETE' });
      setNotice('Webhook endpoint removed.');
      await loadDashboard();
    } catch (e) {
      setError((e as Error).message);
    }
  };

  const handleUpdateProfile = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    setNotice('');
    try {
      await apiRequest('/api/v1/merchants/profile', {
        method: 'PATCH',
        body: JSON.stringify({
          supportEmail: profSupportEmail.trim() || undefined,
          websiteUrl: profWebsiteUrl.trim(),
          piAppWalletPublic: profWalletPublic.trim(),
          country: profCountry.trim() || undefined,
        }),
      });
      setNotice('Merchant profile & Pi settlement wallet updated.');
      await loadDashboard();
    } catch (e) {
      setError((e as Error).message);
    }
  };

  const handleSubmitKyb = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    try {
      await apiRequest('/api/v1/merchants/verification', {
        method: 'POST',
        body: JSON.stringify({
          submissionType: 'BUSINESS_KYB',
          documentReference: kybDoc,
          jurisdiction: kybJurisdiction,
        }),
      });
      setNotice('KYB verification dossier submitted for Admin review.');
      await loadDashboard();
    } catch (e) {
      setError((e as Error).message);
    }
  };

  const handleSetupMfa = async () => {
    setError('');
    try {
      const r = await apiRequest<{ secret: string; otpauthUrl: string; qrCodeDataUrl: string }>(
        '/api/v1/auth/mfa/setup',
        { method: 'POST' }
      );
      setMfaSecret(r.secret);
      setMfaOtpAuthUrl(r.otpauthUrl);
      setMfaQrUrl(r.qrCodeDataUrl);
    } catch (e) {
      setError((e as Error).message);
    }
  };

  const handleEnableMfa = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    setNotice('');
    try {
      await apiRequest('/api/v1/auth/mfa/enable', { method: 'POST', body: JSON.stringify({ code: mfaCode }) });
      setMfaEnabledState(true);
      setMfaSecret('');
      setMfaQrUrl('');
      setMfaOtpAuthUrl('');
      setMfaCode('');
      if (user && onAuthChange) {
        onAuthChange({ ...user, mfaEnabled: true, mfaSetupRequired: false });
      }
      setNotice('Mandatory TOTP 2FA enabled and protecting your merchant account.');
      await loadDashboard();
    } catch (e) {
      setError((e as Error).message);
    }
  };

  const handleDisableMfa = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    setNotice('');
    try {
      await apiRequest('/api/v1/auth/mfa/disable', {
        method: 'POST',
        body: JSON.stringify({ currentPassword: disableMfaPw, code: disableMfaCode }),
      });
      setMfaEnabledState(false);
      setDisableMfaPw('');
      setDisableMfaCode('');
      setNotice('TOTP MFA disabled on account.');
    } catch (e) {
      setError((e as Error).message);
    }
  };

  const handleMerchantEnrollWebAuthn = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    setNotice('');
    if (!browserSupportsWebAuthn()) {
      setError('WebAuthn biometric hardware keys are not supported in this browser.');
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
          deviceLabel: deviceLabel.trim() || 'Merchant Passkey',
          response: attestation,
        }),
      });
      setNotice('Biometric WebAuthn hardware passkey enrolled on merchant session.');
      await loadDashboard();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Passkey registration failed');
    } finally {
      setBiometricBusy(false);
    }
  };

  const handleMerchantStepUp = async () => {
    setError('');
    setNotice('');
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
      setNeedsQsStepUp(false);
      setNotice('Biometric WebAuthn step-up verified for 15 minutes.');
      await loadDashboard();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Biometric step-up verification failed');
    } finally {
      setBiometricBusy(false);
    }
  };

  const handleMerchantDeleteWebAuthn = async (credId: string) => {
    setError('');
    setNotice('');
    try {
      await apiRequest(`/api/v1/auth/webauthn/credentials/${encodeURIComponent(credId)}`, {
        method: 'DELETE',
      });
      setNotice('Removed WebAuthn biometric passkey credential.');
      await loadDashboard();
    } catch (e) {
      setError((e as Error).message);
    }
  };

  const handleMerchantChangePassword = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    setNotice('');
    try {
      const r = await apiRequest<{ revokedOtherSessions: number }>('/api/v1/auth/change-password', {
        method: 'POST',
        body: JSON.stringify({ currentPassword: changePwCurrent, newPassword: changePwNext }),
      });
      setChangePwCurrent('');
      setChangePwNext('');
      setNotice(`Password rotated. ${r.revokedOtherSessions} other active session(s) signed out.`);
      await loadDashboard();
    } catch (e) {
      setError((e as Error).message);
    }
  };

  const handleRevokeSession = async (sessionId: string) => {
    setError('');
    setNotice('');
    try {
      const r = await apiRequest<{ revokedCurrent: boolean }>(`/api/v1/auth/sessions/${encodeURIComponent(sessionId)}`, {
        method: 'DELETE',
      });
      if (r.revokedCurrent) {
        onNavigate('register');
        return;
      }
      setNotice('Device session revoked.');
      await loadDashboard();
    } catch (e) {
      setError((e as Error).message);
    }
  };

  const handleMarkNotificationRead = async (id: string) => {
    try {
      await apiRequest(`/api/v1/merchants/notifications/${encodeURIComponent(id)}/read`, { method: 'POST' });
      await loadDashboard();
    } catch (e) {
      setError((e as Error).message);
    }
  };

  const handleRespondDispute = async (disputeId: string) => {
    const responseText = (disputeResponses[disputeId] || '').trim();
    if (responseText.length < 5) {
      setError('Please enter at least 5 characters in your dispute response.');
      return;
    }
    setError('');
    setNotice('');
    try {
      await apiRequest(`/api/v1/merchants/disputes/${encodeURIComponent(disputeId)}/respond`, {
        method: 'POST',
        body: JSON.stringify({ response: responseText }),
      });
      setNotice('Submitted response to buyer dispute and updated dispute status.');
      setDisputeResponses((prev) => ({ ...prev, [disputeId]: '' }));
      await loadDashboard();
    } catch (e) {
      setError((e as Error).message);
    }
  };

  const handleCreateRecurringPlan = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    setNotice('');
    try {
      const res = await apiRequest<{ plan: Record<string, unknown> }>('/api/v1/merchants/recurring-plans', {
        method: 'POST',
        body: JSON.stringify({
          planName: planName.trim(),
          description: planDesc.trim(),
          interval: planInterval,
          amountPi: planAmountPi,
        }),
      });
      setPlanName('');
      setPlanDesc('');
      setSubPlanId(String(res.plan.id));
      setNotice(`Created recurring plan "${String(res.plan.plan_name)}" (${String(res.plan.amountPi)} Pi / ${String(res.plan.interval)}).`);
      await loadDashboard();
    } catch (e) {
      setError((e as Error).message);
    }
  };

  const handleTogglePlanActive = async (planId: string, currentlyActive: boolean) => {
    setError('');
    setNotice('');
    try {
      await apiRequest(`/api/v1/merchants/recurring-plans/${encodeURIComponent(planId)}`, {
        method: 'PATCH',
        body: JSON.stringify({ isActive: !currentlyActive }),
      });
      setNotice(`Recurring plan ${!currentlyActive ? 'activated' : 'paused'}.`);
      await loadDashboard();
    } catch (e) {
      setError((e as Error).message);
    }
  };

  const handleEnrollSubscription = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!subPlanId) {
      setError('Create or select a recurring payment plan first.');
      return;
    }
    setError('');
    setNotice('');
    try {
      const res = await apiRequest<{ invoiceOrder?: { orderReference: string; totalPi: string } | null }>(
        '/api/v1/merchants/recurring-subscriptions',
        {
          method: 'POST',
          body: JSON.stringify({
            planId: subPlanId,
            customerEmail: subCustomerEmail.trim(),
            customerWalletAddress: subCustomerWallet.trim() || undefined,
            issueInitialInvoice,
          }),
        }
      );
      setSubCustomerEmail('');
      setSubCustomerWallet('');
      setNotice(
        res.invoiceOrder
          ? `Customer enrolled and invoice ${res.invoiceOrder.orderReference} (${res.invoiceOrder.totalPi} Pi) issued.`
          : 'Customer recurring subscription created.'
      );
      await loadDashboard();
    } catch (e) {
      setError((e as Error).message);
    }
  };

  const handleGenerateNextInvoice = async (subscriptionId: string) => {
    setError('');
    setNotice('');
    try {
      const res = await apiRequest<{ invoiceOrder: { orderReference: string; totalPi: string }; cyclesBilled: number }>(
        `/api/v1/merchants/recurring-subscriptions/${encodeURIComponent(subscriptionId)}/invoice`,
        { method: 'POST' }
      );
      setNotice(`Issued billing cycle #${res.cyclesBilled} invoice ${res.invoiceOrder.orderReference} (${res.invoiceOrder.totalPi} Pi).`);
      await loadDashboard();
    } catch (e) {
      setError((e as Error).message);
    }
  };

  const handleUpdateSubscriptionStatus = async (subscriptionId: string, status: 'ACTIVE' | 'PAUSED' | 'CANCELLED') => {
    setError('');
    setNotice('');
    try {
      await apiRequest(`/api/v1/merchants/recurring-subscriptions/${encodeURIComponent(subscriptionId)}`, {
        method: 'PATCH',
        body: JSON.stringify({ status }),
      });
      setNotice(`Subscription marked as ${status}.`);
      await loadDashboard();
    } catch (e) {
      setError((e as Error).message);
    }
  };

  const handleQuickSend = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    setNotice('');
    try {
      const res = await apiRequest<{
        quickSend: { orderReference: string; amountPi: string; mode: string; recipientAddress: string };
      }>('/api/v1/merchants/quick-send', {
        method: 'POST',
        body: JSON.stringify({
          recipientAddress: qsAddress.trim(),
          recipientLabel: qsLabel.trim(),
          recipientEmail: qsEmail.trim() || undefined,
          amountPi: qsAmountPi,
          memo: qsMemo.trim(),
        }),
      });
      setNeedsQsStepUp(false);
      setNotice(
        `Quick Send created (${res.quickSend.orderReference} · ${res.quickSend.amountPi} Pi to ${res.quickSend.recipientAddress} · ${res.quickSend.mode}).`
      );
      setQsAmountPi('5.0');
      await loadDashboard();
    } catch (e) {
      if (e instanceof ApiError && e.code === 'WEBAUTHN_STEP_UP_REQUIRED') {
        setNeedsQsStepUp(true);
      }
      setError((e as Error).message);
    }
  };

  const handleAddFavoriteWallet = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!favAddressInput.trim()) return;
    setError('');
    setNotice('');
    try {
      await apiRequest('/api/v1/payments/favorites', {
        method: 'POST',
        body: JSON.stringify({
          walletAddress: favAddressInput.trim(),
          label: favLabelInput.trim(),
        }),
      });
      setFavAddressInput('');
      setFavLabelInput('');
      setNotice('Saved wallet address to Favorites.');
      await loadDashboard();
    } catch (e) {
      setError((e as Error).message);
    }
  };

  const handleRemoveFavoriteWallet = async (walletAddress: string) => {
    setError('');
    setNotice('');
    try {
      await apiRequest(`/api/v1/payments/favorites/${encodeURIComponent(walletAddress)}`, {
        method: 'DELETE',
      });
      setNotice(`Removed "${walletAddress}" from Favorites.`);
      await loadDashboard();
    } catch (e) {
      setError((e as Error).message);
    }
  };

  // Mandatory 2FA Setup Gate for Merchant accounts before workspace access
  if (user.role === 'MERCHANT' && data !== null && !mfaEnabledState) {
    return (
      <div className="mx-auto max-w-2xl px-6 py-14 space-y-6">
        <div className="rounded-lg border border-[#D4AF37]/40 bg-[#121620] p-8 space-y-6">
          <div className="flex items-start gap-3">
            <ShieldCheck className="h-7 w-7 text-[#D4AF37] shrink-0 mt-0.5" />
            <div className="space-y-1">
              <div className="text-xs font-semibold text-[#D4AF37]">Mandatory Merchant Account Security</div>
              <h1 className="font-display text-2xl font-bold text-[#F1F3F7]">
                Enable TOTP Two-Factor Authentication
              </h1>
              <p className="text-xs leading-relaxed text-[#A3ACBE]">
                All PI TRADE CONNECT merchant accounts require Time-based One-Time Password (TOTP) 2FA before accessing store management, API keys, recurring billing, or Quick Send.
              </p>
            </div>
          </div>

          {error && <div className="rounded-md border border-red-500/30 bg-red-500/10 p-3 text-xs text-red-200">{error}</div>}
          {notice && <div className="rounded-md border border-emerald-500/30 bg-emerald-500/10 p-3 text-xs text-emerald-200">{notice}</div>}

          {!mfaSecret ? (
            <button
              type="button"
              onClick={handleSetupMfa}
              className="inline-flex items-center gap-2 rounded-md bg-[#D4AF37] px-5 py-2.5 text-xs font-semibold text-[#0B0D12] hover:bg-[#E5C158] cursor-pointer"
            >
              <QrCode className="h-4 w-4" />
              Generate TOTP QR Code &amp; Secret
            </button>
          ) : (
            <form onSubmit={handleEnableMfa} className="space-y-5">
              <div className="grid grid-cols-1 gap-5 sm:grid-cols-12 items-center rounded-md border border-white/10 bg-[#0B0D12] p-4">
                {mfaQrUrl && (
                  <div className="sm:col-span-5 flex justify-center">
                    <img
                      src={mfaQrUrl}
                      alt="TOTP 2FA QR Code"
                      className="h-44 w-44 rounded-md border border-white/15 bg-white p-2"
                    />
                  </div>
                )}
                <div className="sm:col-span-7 space-y-2 text-xs">
                  <div className="font-semibold text-[#F1F3F7]">1. Scan with Authenticator App</div>
                  <p className="text-[#9AA3B5]">
                    Scan this QR code in Google Authenticator, Authy, 1Password, or Apple Passwords, or enter the Base32 key manually:
                  </p>
                  <div className="rounded border border-white/10 bg-[#121620] p-2.5 font-mono text-xs text-[#D4AF37] break-all">
                    {mfaSecret}
                  </div>
                  {mfaOtpAuthUrl && (
                    <div className="font-mono text-[10px] text-[#7E8799] truncate">{mfaOtpAuthUrl}</div>
                  )}
                </div>
              </div>

              <div className="space-y-2">
                <label className="block text-xs font-medium text-[#A3ACBE]">
                  2. Enter 6-Digit Verification Code
                </label>
                <div className="flex flex-col gap-3 sm:flex-row">
                  <input
                    required
                    minLength={6}
                    maxLength={6}
                    placeholder="000000"
                    value={mfaCode}
                    onChange={(e) => setMfaCode(e.target.value)}
                    className="flex-1 rounded-md border border-white/15 bg-[#0B0D12] px-3 py-2.5 font-mono text-sm tracking-widest text-[#F1F3F7]"
                  />
                  <button
                    type="submit"
                    className="rounded-md bg-[#D4AF37] px-5 py-2.5 text-xs font-semibold text-[#0B0D12] hover:bg-[#E5C158] cursor-pointer"
                  >
                    Verify &amp; Unlock Merchant Workspace
                  </button>
                </div>
              </div>
            </form>
          )}
        </div>
      </div>
    );
  }

  return (
    <div className="mx-auto max-w-7xl px-6 py-10">
      <div className="grid grid-cols-1 gap-8 lg:grid-cols-12">
        <aside className="lg:col-span-3 space-y-2">
          <div className="rounded-lg border border-white/10 bg-[#121620] p-4 space-y-2.5">
            <div className="flex items-center justify-between gap-2">
              <div className="text-xs text-[#9AA3B5]">Merchant Workspace</div>
              <PrivacyModeToggle compact />
            </div>
            <div className="font-display text-base font-semibold text-[#F1F3F7]">
              {String(merchant.business_name || user.businessName || user.fullName)}
            </div>
            <div className="text-xs font-mono text-[#D4AF37]">
              Plan: {String(merchant.plan_tier || 'FREE')} · {String(merchant.verification_status || 'UNVERIFIED')}
            </div>
          </div>

          <nav className="rounded-lg border border-white/10 bg-[#121620] p-2 space-y-1">
            {[
              { id: 'overview', label: 'Overview & Alerts' },
              { id: 'quick-send', label: `Quick Send (${favoriteWallets.length})` },
              { id: 'recurring', label: 'Recurring Plans & Invoices' },
              { id: 'orders', label: openDisputesCount > 0 ? `Orders & Disputes (${openDisputesCount})` : 'Orders & Disputes' },
              { id: 'stores', label: 'Connected Stores' },
              { id: 'catalog', label: 'Publish Listings' },
              { id: 'developers', label: 'API Keys & Webhooks' },
              { id: 'audit', label: `Immutable Audit Trail (${activityLogs.length})` },
              { id: 'kyb', label: 'KYB, Security & 2FA' },
            ].map((item) => (
              <button
                key={item.id}
                type="button"
                onClick={() => setSection(item.id as typeof section)}
                className={`block w-full rounded-md px-3 py-2 text-left text-xs font-medium whitespace-nowrap truncate cursor-pointer ${
                  section === item.id ? 'bg-[#D4AF37] text-[#0B0D12] font-semibold' : 'text-[#A3ACBE] hover:bg-white/5 hover:text-white'
                }`}
              >
                {item.label}
              </button>
            ))}
          </nav>
        </aside>

        <div className="lg:col-span-9 space-y-6">
          {error && <div className="rounded-md border border-red-500/30 bg-red-500/10 p-3 text-xs text-red-200">{error}</div>}
          {notice && <div className="rounded-md border border-emerald-500/30 bg-emerald-500/10 p-3 text-xs text-emerald-200">{notice}</div>}

          {section === 'overview' && (
            <div className="space-y-6">
              <div className="grid grid-cols-2 gap-4 md:grid-cols-4">
                <div className="rounded-lg border border-white/10 bg-[#121620] p-4">
                  <div className="text-xs text-[#9AA3B5]">Total Orders</div>
                  <div className="mt-1 font-mono text-2xl font-semibold text-[#F1F3F7] tabular-nums">{metrics.totalOrders ?? 0}</div>
                </div>
                <div className="rounded-lg border border-white/10 bg-[#121620] p-4">
                  <div className="text-xs text-[#9AA3B5]">Gross Volume</div>
                  <div className="mt-1 font-mono text-2xl font-semibold text-[#D4AF37] tabular-nums">
                    <PrivacyMask>{metrics.grossPi ?? '0'} Pi</PrivacyMask>
                  </div>
                </div>
                <div className="rounded-lg border border-white/10 bg-[#121620] p-4">
                  <div className="text-xs text-[#9AA3B5]">Service Fees</div>
                  <div className="mt-1 font-mono text-2xl font-semibold text-[#F1F3F7] tabular-nums">
                    <PrivacyMask>{metrics.feesPi ?? '0'} Pi</PrivacyMask>
                  </div>
                </div>
                <div className="rounded-lg border border-white/10 bg-[#121620] p-4">
                  <div className="text-xs text-[#9AA3B5]">Net Seller Allocation</div>
                  <div className="mt-1 font-mono text-2xl font-semibold text-[#F1F3F7] tabular-nums">
                    <PrivacyMask>{metrics.netSellerPi ?? '0'} Pi</PrivacyMask>
                  </div>
                </div>
              </div>

              {notifications.length > 0 && (
                <div className="rounded-lg border border-white/10 bg-[#121620] p-6 space-y-3">
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-2">
                      <Bell className="h-4 w-4 text-[#D4AF37] shrink-0" />
                      <h2 className="font-display text-base font-semibold text-[#F1F3F7]">
                        Notifications &amp; Dispute Alerts
                      </h2>
                    </div>
                    <span className="font-mono text-xs text-[#D4AF37] tabular-nums">
                      {unreadNotifications.length} unread
                    </span>
                  </div>
                  <div className="divide-y divide-white/5 text-xs">
                    {notifications.slice(0, 6).map((n) => (
                      <div key={String(n.id)} className="flex flex-wrap items-start justify-between gap-3 py-2.5">
                        <div className="space-y-0.5">
                          <div className={`font-medium ${n.is_read ? 'text-[#A3ACBE]' : 'text-[#F1F3F7]'}`}>
                            {String(n.title)}
                          </div>
                          <div className="text-[#9AA3B5]">{String(n.body)}</div>
                          <div className="font-mono text-[11px] text-[#7E8799]">
                            {String(n.category)} · {String(n.created_at)}
                          </div>
                        </div>
                        <div className="flex items-center gap-2 shrink-0">
                          {String(n.category) === 'DISPUTE' && (
                            <button
                              type="button"
                              onClick={() => setSection('orders')}
                              className="rounded border border-red-500/35 bg-red-500/10 px-2.5 py-1 text-[11px] text-red-300 hover:bg-red-500/20 whitespace-nowrap cursor-pointer"
                            >
                              Review Dispute
                            </button>
                          )}
                          {!n.is_read && (
                            <button
                              type="button"
                              onClick={() => handleMarkNotificationRead(String(n.id))}
                              className="rounded border border-white/15 px-2.5 py-1 text-[11px] text-[#A3ACBE] hover:text-[#F1F3F7] whitespace-nowrap cursor-pointer"
                            >
                              Mark Read
                            </button>
                          )}
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              <div className="rounded-lg border border-white/10 bg-[#121620] p-6 space-y-4">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div className="space-y-0.5">
                    <div className="flex items-center gap-2">
                      <Send className="h-4 w-4 text-[#D4AF37] shrink-0" />
                      <h2 className="font-display text-base font-semibold text-[#F1F3F7]">Quick Send to Favorite Wallets</h2>
                    </div>
                    <p className="text-xs text-[#9AA3B5]">
                      Dispatch a tracked Pi payment request using saved favorite wallet addresses or open the full Quick Send workspace.
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={() => setSection('quick-send')}
                    className="rounded-md border border-[#D4AF37]/40 bg-[#D4AF37]/10 px-3 py-1.5 text-xs font-semibold text-[#D4AF37] hover:bg-[#D4AF37] hover:text-[#0B0D12] whitespace-nowrap shrink-0 cursor-pointer"
                  >
                    Open Quick Send
                  </button>
                </div>

                {favoriteWallets.length === 0 ? (
                  <p className="text-xs text-[#9AA3B5]">
                    No favorite wallet addresses saved yet. Star frequent recipient addresses in Transaction History or add one in Quick Send.
                  </p>
                ) : (
                  <div className="flex flex-wrap gap-2">
                    {favoriteWallets.slice(0, 6).map((fw) => (
                      <button
                        key={String(fw.id)}
                        type="button"
                        onClick={() => {
                          setQsAddress(String(fw.wallet_address));
                          setQsLabel(String(fw.label || fw.business_name || ''));
                          setSection('quick-send');
                        }}
                        className="inline-flex items-center gap-2 rounded-md border border-white/15 bg-[#0B0D12] px-3 py-2 text-xs text-[#F1F3F7] hover:border-[#D4AF37] cursor-pointer"
                      >
                        <Star className="h-3 w-3 text-[#D4AF37] fill-current shrink-0" />
                        <span className="font-medium">{String(fw.label || fw.business_name || 'Saved Wallet')}</span>
                        <span className="font-mono text-[11px] text-[#9AA3B5] max-w-[140px] truncate">
                          <PrivacyMask>{String(fw.wallet_address)}</PrivacyMask>
                        </span>
                      </button>
                    ))}
                  </div>
                )}
              </div>

              <div className="rounded-lg border border-white/10 bg-[#121620] p-6 space-y-3">
                <h2 className="font-display text-base font-semibold text-[#F1F3F7]">Recent Account Activity</h2>
                {activityLogs.length === 0 ? (
                  <p className="text-xs text-[#9AA3B5]">No activity recorded yet.</p>
                ) : (
                  <div className="divide-y divide-white/5 text-xs">
                    {activityLogs.slice(0, 8).map((l) => (
                      <div key={String(l.id)} className="flex justify-between py-2">
                        <span className="font-mono text-[#D1D7E3]">{String(l.action)}</span>
                        <span className="font-mono text-[#7E8799]">{String(l.created_at)}</span>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>
          )}

          {section === 'quick-send' && (
            <div className="space-y-6">
              <div className="rounded-lg border border-white/10 bg-[#121620] p-6 space-y-4">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <h2 className="font-display text-lg font-semibold text-[#F1F3F7]">Quick Send</h2>
                    <p className="text-xs text-[#9AA3B5]">
                      {custodialA2uEnabled
                        ? 'Custodial App-to-User (A2U) mode enabled: dispatches queue for Pi A2U settlement.'
                        : 'Non-custodial Pi payment infrastructure: creates a server-verified Quick Send Pi payment request awaiting Pi Wallet checkout.'}
                    </p>
                  </div>
                </div>

                <form onSubmit={handleQuickSend} className="space-y-4">
                  <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
                    <label className="block space-y-1.5">
                      <span className="block text-[11px] font-medium text-[#A3ACBE]">Recipient Pi Wallet Address</span>
                      <input
                        required
                        placeholder="G... or saved counterparty identifier"
                        value={qsAddress}
                        onChange={(e) => setQsAddress(e.target.value)}
                        className="w-full rounded-md border border-white/15 bg-[#0B0D12] px-3 py-2 font-mono text-xs text-[#F1F3F7] focus:border-[#D4AF37] focus:outline-none"
                      />
                    </label>
                    <label className="block space-y-1.5">
                      <span className="block text-[11px] font-medium text-[#A3ACBE]">Recipient Label</span>
                      <input
                        placeholder="e.g. Verified Logistics Partner"
                        value={qsLabel}
                        onChange={(e) => setQsLabel(e.target.value)}
                        className="w-full rounded-md border border-white/15 bg-[#0B0D12] px-3 py-2 text-xs text-[#F1F3F7] focus:border-[#D4AF37] focus:outline-none"
                      />
                    </label>
                    <label className="block space-y-1.5">
                      <span className="block text-[11px] font-medium text-[#A3ACBE]">Recipient Email (Optional for Checkout Notification)</span>
                      <input
                        type="email"
                        placeholder="recipient@example.com"
                        value={qsEmail}
                        onChange={(e) => setQsEmail(e.target.value)}
                        className="w-full rounded-md border border-white/15 bg-[#0B0D12] px-3 py-2 text-xs text-[#F1F3F7] focus:border-[#D4AF37] focus:outline-none"
                      />
                    </label>
                    <label className="block space-y-1.5">
                      <span className="block text-[11px] font-medium text-[#A3ACBE]">Amount (Pi)</span>
                      <input
                        required
                        type="number"
                        step="0.0000001"
                        min="0.0000001"
                        value={qsAmountPi}
                        onChange={(e) => setQsAmountPi(e.target.value)}
                        className="w-full rounded-md border border-white/15 bg-[#0B0D12] px-3 py-2 font-mono text-xs text-[#F1F3F7] focus:border-[#D4AF37] focus:outline-none"
                      />
                    </label>
                  </div>
                  <label className="block space-y-1.5">
                    <span className="block text-[11px] font-medium text-[#A3ACBE]">Settlement Memo / Reference</span>
                    <input
                      maxLength={240}
                      value={qsMemo}
                      onChange={(e) => setQsMemo(e.target.value)}
                      className="w-full rounded-md border border-white/15 bg-[#0B0D12] px-3 py-2 text-xs text-[#F1F3F7] focus:border-[#D4AF37] focus:outline-none"
                    />
                  </label>
                  {needsQsStepUp && (
                    <div className="rounded-md border border-[#D4AF37]/40 bg-[#D4AF37]/10 p-3.5 flex flex-wrap items-center justify-between gap-3 text-xs">
                      <div className="flex items-center gap-2 text-[#F1F3F7]">
                        <Fingerprint className="h-4 w-4 text-[#D4AF37] shrink-0" />
                        <span>High-value Quick Send (&ge; 100 Pi) requires hardware biometric verification.</span>
                      </div>
                      <button
                        type="button"
                        disabled={biometricBusy}
                        onClick={handleMerchantStepUp}
                        className="rounded-md bg-[#D4AF37] px-3 py-1.5 text-xs font-semibold text-[#0B0D12] hover:bg-[#E5C158] cursor-pointer"
                      >
                        {biometricBusy ? 'Verifying...' : 'Verify TouchID / FaceID'}
                      </button>
                    </div>
                  )}

                  <button
                    type="submit"
                    className="inline-flex items-center gap-2 rounded-md bg-[#D4AF37] px-4 py-2 text-xs font-semibold text-[#0B0D12] hover:bg-[#E5C158] whitespace-nowrap cursor-pointer"
                  >
                    <Send className="h-3.5 w-3.5 shrink-0" />
                    <span>Send Pi Payment Request</span>
                  </button>
                </form>
              </div>

              <div className="rounded-lg border border-white/10 bg-[#121620] p-6 space-y-4">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <Star className="h-4 w-4 text-[#D4AF37] fill-current shrink-0" />
                    <h3 className="font-display text-base font-semibold text-[#F1F3F7]">Saved Favorite Wallet Addresses</h3>
                  </div>
                  <span className="font-mono text-xs text-[#9AA3B5] tabular-nums">{favoriteWallets.length} saved</span>
                </div>

                <form onSubmit={handleAddFavoriteWallet} className="grid grid-cols-1 gap-3 sm:grid-cols-12">
                  <input
                    required
                    placeholder="Pi wallet address to bookmark..."
                    value={favAddressInput}
                    onChange={(e) => setFavAddressInput(e.target.value)}
                    className="sm:col-span-6 rounded-md border border-white/15 bg-[#0B0D12] px-3 py-2 font-mono text-xs text-[#F1F3F7]"
                  />
                  <input
                    placeholder="Label (e.g. Supplier A)"
                    value={favLabelInput}
                    onChange={(e) => setFavLabelInput(e.target.value)}
                    className="sm:col-span-4 rounded-md border border-white/15 bg-[#0B0D12] px-3 py-2 text-xs text-[#F1F3F7]"
                  />
                  <button
                    type="submit"
                    className="sm:col-span-2 rounded-md border border-[#D4AF37]/50 bg-[#D4AF37]/10 px-3 py-2 text-xs font-semibold text-[#D4AF37] hover:bg-[#D4AF37] hover:text-[#0B0D12] whitespace-nowrap cursor-pointer"
                  >
                    Save Wallet
                  </button>
                </form>

                {favoriteWallets.length === 0 ? (
                  <p className="text-xs text-[#9AA3B5]">
                    No favorite wallets saved yet. Use "Save to Favorites" in Transaction History or save a wallet above.
                  </p>
                ) : (
                  <div className="divide-y divide-white/5 text-xs">
                    {favoriteWallets.map((fw) => (
                      <div key={String(fw.id)} className="flex flex-wrap items-center justify-between gap-3 py-2.5">
                        <div className="space-y-0.5 min-w-0">
                          <div className="font-medium text-[#F1F3F7]">{String(fw.label || fw.business_name || 'Saved Wallet')}</div>
                          <div className="font-mono text-[11px] text-[#9AA3B5] truncate">
                            <PrivacyMask>{String(fw.wallet_address)}</PrivacyMask>
                          </div>
                        </div>
                        <div className="flex items-center gap-2 shrink-0">
                          <button
                            type="button"
                            onClick={() => {
                              setQsAddress(String(fw.wallet_address));
                              setQsLabel(String(fw.label || fw.business_name || ''));
                            }}
                            className="rounded border border-[#D4AF37]/40 bg-[#D4AF37]/10 px-2.5 py-1 text-[11px] font-semibold text-[#D4AF37] hover:bg-[#D4AF37] hover:text-[#0B0D12] whitespace-nowrap cursor-pointer"
                          >
                            Use Address
                          </button>
                          <button
                            type="button"
                            aria-label={`Remove ${String(fw.wallet_address)} from Favorites`}
                            onClick={() => handleRemoveFavoriteWallet(String(fw.wallet_address))}
                            className="rounded border border-white/15 p-1.5 text-[#9AA3B5] hover:border-red-400/50 hover:text-red-300 cursor-pointer"
                          >
                            <Trash2 className="h-3.5 w-3.5" />
                          </button>
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>

              <div className="rounded-lg border border-white/10 bg-[#121620] p-6 space-y-3">
                <h3 className="font-display text-base font-semibold text-[#F1F3F7]">Recent Quick Send Dispatches</h3>
                {quickSends.length === 0 ? (
                  <p className="text-xs text-[#9AA3B5]">No Quick Send requests created yet.</p>
                ) : (
                  <div className="overflow-x-auto">
                    <table className="w-full text-left text-xs">
                      <thead className="border-b border-white/10 text-[#9AA3B5]">
                        <tr>
                          <th className="py-2 pr-4">Order Ref</th>
                          <th className="py-2 pr-4">Recipient</th>
                          <th className="py-2 pr-4 text-right">Amount</th>
                          <th className="py-2 pr-4">Mode</th>
                          <th className="py-2 pr-4">Status</th>
                          <th className="py-2">Created</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-white/5 font-mono">
                        {quickSends.map((q) => (
                          <tr key={String(q.id)}>
                            <td className="py-2.5 pr-4 text-[#F1F3F7] whitespace-nowrap">
                              <PrivacyMask>{String(q.order_reference || q.id)}</PrivacyMask>
                            </td>
                            <td className="py-2.5 pr-4 font-sans text-[#D1D7E3]">
                              <div>{String(q.recipient_label || 'Recipient')}</div>
                              <div className="font-mono text-[11px] text-[#7E8799] max-w-[200px] truncate">
                                <PrivacyMask>{String(q.recipient_address)}</PrivacyMask>
                              </div>
                            </td>
                            <td className="py-2.5 pr-4 text-right text-[#D4AF37] tabular-nums whitespace-nowrap">
                              <PrivacyMask>{String(q.amountPi)} Pi</PrivacyMask>
                            </td>
                            <td className="py-2.5 pr-4 text-[#9AA3B5] whitespace-nowrap">{String(q.mode)}</td>
                            <td className="py-2.5 pr-4 text-[#D1D7E3] whitespace-nowrap">{String(q.order_status || q.status)}</td>
                            <td className="py-2.5 text-[#7E8799] tabular-nums whitespace-nowrap">{String(q.created_at).slice(0, 16)}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>
            </div>
          )}

          {section === 'recurring' && (
            <div className="space-y-6">
              <form onSubmit={handleCreateRecurringPlan} className="rounded-lg border border-white/10 bg-[#121620] p-6 space-y-4">
                <div className="flex items-center gap-2">
                  <CalendarClock className="h-4 w-4 text-[#D4AF37] shrink-0" />
                  <h2 className="font-display text-lg font-semibold text-[#F1F3F7]">Create Recurring Payment Plan</h2>
                </div>
                <p className="text-xs text-[#9AA3B5]">
                  Define recurring Pi subscription plans and bill customers using server-verified Pi invoice orders.
                </p>
                <div className="grid grid-cols-1 gap-4 md:grid-cols-3">
                  <input
                    required
                    placeholder="Plan Name (e.g. Monthly Cloud Hosting)"
                    value={planName}
                    onChange={(e) => setPlanName(e.target.value)}
                    className="rounded-md border border-white/15 bg-[#0B0D12] px-3 py-2 text-xs text-[#F1F3F7]"
                  />
                  <select
                    value={planInterval}
                    onChange={(e) => setPlanInterval(e.target.value as typeof planInterval)}
                    className="rounded-md border border-white/15 bg-[#0B0D12] px-3 py-2 text-xs text-[#F1F3F7]"
                  >
                    <option value="WEEKLY">Weekly</option>
                    <option value="MONTHLY">Monthly</option>
                    <option value="QUARTERLY">Quarterly</option>
                    <option value="YEARLY">Yearly</option>
                  </select>
                  <input
                    required
                    type="number"
                    step="0.0000001"
                    min="0.0000001"
                    placeholder="Amount in Pi"
                    value={planAmountPi}
                    onChange={(e) => setPlanAmountPi(e.target.value)}
                    className="rounded-md border border-white/15 bg-[#0B0D12] px-3 py-2 font-mono text-xs text-[#F1F3F7]"
                  />
                </div>
                <input
                  placeholder="Optional billing terms or deliverable description"
                  value={planDesc}
                  onChange={(e) => setPlanDesc(e.target.value)}
                  className="w-full rounded-md border border-white/15 bg-[#0B0D12] px-3 py-2 text-xs text-[#F1F3F7]"
                />
                <button
                  type="submit"
                  className="rounded-md bg-[#D4AF37] px-4 py-2 text-xs font-semibold text-[#0B0D12] hover:bg-[#E5C158] whitespace-nowrap cursor-pointer"
                >
                  Create Recurring Plan
                </button>
              </form>

              <div className="rounded-lg border border-white/10 bg-[#121620] p-6 space-y-3">
                <h3 className="font-display text-base font-semibold text-[#F1F3F7]">Configured Recurring Plans</h3>
                {recurringPlans.length === 0 ? (
                  <p className="text-xs text-[#9AA3B5]">No recurring plans created yet.</p>
                ) : (
                  <div className="divide-y divide-white/5 text-xs">
                    {recurringPlans.map((pl) => (
                      <div key={String(pl.id)} className="flex flex-wrap items-center justify-between gap-3 py-2.5">
                        <div className="space-y-0.5">
                          <div className="font-semibold text-[#F1F3F7]">{String(pl.plan_name)}</div>
                          <div className="font-mono text-[#9AA3B5]">
                            {String(pl.amountPi)} Pi · {String(pl.interval)} · {pl.is_active ? 'ACTIVE' : 'PAUSED'}
                          </div>
                        </div>
                        <button
                          type="button"
                          onClick={() => handleTogglePlanActive(String(pl.id), Boolean(pl.is_active))}
                          className="rounded border border-white/15 px-3 py-1 text-[11px] text-[#A3ACBE] hover:border-[#D4AF37] hover:text-[#F1F3F7] whitespace-nowrap cursor-pointer"
                        >
                          {pl.is_active ? 'Pause Plan' : 'Activate Plan'}
                        </button>
                      </div>
                    ))}
                  </div>
                )}
              </div>

              <form onSubmit={handleEnrollSubscription} className="rounded-lg border border-white/10 bg-[#121620] p-6 space-y-4">
                <h3 className="font-display text-base font-semibold text-[#F1F3F7]">Issue Customer Subscription Invoice</h3>
                <div className="grid grid-cols-1 gap-4 md:grid-cols-3">
                  <select
                    required
                    value={subPlanId}
                    onChange={(e) => setSubPlanId(e.target.value)}
                    className="rounded-md border border-white/15 bg-[#0B0D12] px-3 py-2 text-xs text-[#F1F3F7]"
                  >
                    <option value="">Select recurring plan...</option>
                    {recurringPlans
                      .filter((pl) => Boolean(pl.is_active))
                      .map((pl) => (
                        <option key={String(pl.id)} value={String(pl.id)}>
                          {String(pl.plan_name)} ({String(pl.amountPi)} Pi / {String(pl.interval)})
                        </option>
                      ))}
                  </select>
                  <input
                    required
                    type="email"
                    placeholder="Customer Email (for Pi checkout)"
                    value={subCustomerEmail}
                    onChange={(e) => setSubCustomerEmail(e.target.value)}
                    className="rounded-md border border-white/15 bg-[#0B0D12] px-3 py-2 text-xs text-[#F1F3F7]"
                  />
                  <input
                    placeholder="Customer Pi Wallet (optional)"
                    value={subCustomerWallet}
                    onChange={(e) => setSubCustomerWallet(e.target.value)}
                    className="rounded-md border border-white/15 bg-[#0B0D12] px-3 py-2 font-mono text-xs text-[#F1F3F7]"
                  />
                </div>
                <label className="flex items-center gap-2 text-xs text-[#A3ACBE] cursor-pointer">
                  <input
                    type="checkbox"
                    checked={issueInitialInvoice}
                    onChange={(e) => setIssueInitialInvoice(e.target.checked)}
                    className="accent-[#D4AF37]"
                  />
                  <span>Generate initial Pi subscription invoice immediately</span>
                </label>
                <button
                  type="submit"
                  className="rounded-md bg-[#D4AF37] px-4 py-2 text-xs font-semibold text-[#0B0D12] hover:bg-[#E5C158] whitespace-nowrap cursor-pointer"
                >
                  Enroll Customer &amp; Issue Invoice
                </button>
              </form>

              <div className="rounded-lg border border-white/10 bg-[#121620] p-6 space-y-3">
                <h3 className="font-display text-base font-semibold text-[#F1F3F7]">Customer Subscriptions</h3>
                {customerSubscriptions.length === 0 ? (
                  <p className="text-xs text-[#9AA3B5]">No customers enrolled in recurring plans yet.</p>
                ) : (
                  <div className="overflow-x-auto">
                    <table className="w-full text-left text-xs">
                      <thead className="border-b border-white/10 text-[#9AA3B5]">
                        <tr>
                          <th className="py-2 pr-4">Customer</th>
                          <th className="py-2 pr-4">Plan</th>
                          <th className="py-2 pr-4 text-right">Amount</th>
                          <th className="py-2 pr-4">Cycles</th>
                          <th className="py-2 pr-4">Next Billing</th>
                          <th className="py-2 pr-4">Status</th>
                          <th className="py-2 text-right">Actions</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-white/5 font-mono">
                        {customerSubscriptions.map((sub) => (
                          <tr key={String(sub.id)}>
                            <td className="py-2.5 pr-4 font-sans text-[#F1F3F7]">{String(sub.customer_email)}</td>
                            <td className="py-2.5 pr-4 font-sans text-[#D1D7E3]">
                              {String(sub.plan_name)} ({String(sub.interval)})
                            </td>
                            <td className="py-2.5 pr-4 text-right text-[#D4AF37] tabular-nums whitespace-nowrap">{String(sub.amountPi)} Pi</td>
                            <td className="py-2.5 pr-4 text-[#9AA3B5] tabular-nums">{String(sub.cycles_billed ?? 0)}</td>
                            <td className="py-2.5 pr-4 text-[#9AA3B5] tabular-nums whitespace-nowrap">{String(sub.next_billing_at).slice(0, 10)}</td>
                            <td className="py-2.5 pr-4 text-[#D1D7E3] whitespace-nowrap">{String(sub.status)}</td>
                            <td className="py-2.5 text-right space-x-2 whitespace-nowrap font-sans">
                              {sub.status === 'ACTIVE' && (
                                <>
                                  <button
                                    type="button"
                                    onClick={() => handleGenerateNextInvoice(String(sub.id))}
                                    className="text-xs font-semibold text-[#D4AF37] hover:underline cursor-pointer"
                                  >
                                    Issue Next Invoice
                                  </button>
                                  <button
                                    type="button"
                                    onClick={() => handleUpdateSubscriptionStatus(String(sub.id), 'PAUSED')}
                                    className="text-xs text-[#A3ACBE] hover:underline cursor-pointer"
                                  >
                                    Pause
                                  </button>
                                </>
                              )}
                              {sub.status === 'PAUSED' && (
                                <button
                                  type="button"
                                  onClick={() => handleUpdateSubscriptionStatus(String(sub.id), 'ACTIVE')}
                                  className="text-xs text-emerald-300 hover:underline cursor-pointer"
                                >
                                  Resume
                                </button>
                              )}
                              {sub.status !== 'CANCELLED' && (
                                <button
                                  type="button"
                                  onClick={() => handleUpdateSubscriptionStatus(String(sub.id), 'CANCELLED')}
                                  className="text-xs text-red-400 hover:underline cursor-pointer"
                                >
                                  Cancel
                                </button>
                              )}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>

              <div className="rounded-lg border border-white/10 bg-[#121620] p-6 space-y-3">
                <h3 className="font-display text-base font-semibold text-[#F1F3F7]">Issued Subscription Invoices</h3>
                {recurringInvoices.length === 0 ? (
                  <p className="text-xs text-[#9AA3B5]">No subscription invoices issued yet.</p>
                ) : (
                  <div className="overflow-x-auto">
                    <table className="w-full text-left text-xs">
                      <thead className="border-b border-white/10 text-[#9AA3B5]">
                        <tr>
                          <th className="py-2 pr-4">Invoice Ref</th>
                          <th className="py-2 pr-4">Customer</th>
                          <th className="py-2 pr-4">Plan Cycle</th>
                          <th className="py-2 pr-4 text-right">Amount</th>
                          <th className="py-2 pr-4">Order Status</th>
                          <th className="py-2">Pi Payment</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-white/5 font-mono">
                        {recurringInvoices.map((inv) => (
                          <tr key={String(inv.id)}>
                            <td className="py-2.5 pr-4 text-[#F1F3F7] whitespace-nowrap">
                              <PrivacyMask>{String(inv.order_reference)}</PrivacyMask>
                            </td>
                            <td className="py-2.5 pr-4 font-sans text-[#A3ACBE]">{String(inv.buyer_email)}</td>
                            <td className="py-2.5 pr-4 font-sans text-[#D1D7E3]">{String(inv.item_title || '-')}</td>
                            <td className="py-2.5 pr-4 text-right text-[#D4AF37] tabular-nums whitespace-nowrap">
                              <PrivacyMask>{String(inv.totalPi)} Pi</PrivacyMask>
                            </td>
                            <td className="py-2.5 pr-4 text-[#D1D7E3] whitespace-nowrap">{String(inv.status)}</td>
                            <td className="py-2.5 text-[#9AA3B5] whitespace-nowrap">{String(inv.payment_status || 'AWAITING_CHECKOUT')}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>
            </div>
          )}

          {section === 'stores' && (
            <div className="space-y-6">
              <form onSubmit={handleConnectStore} className="rounded-lg border border-white/10 bg-[#121620] p-6 space-y-4">
                <h2 className="font-display text-lg font-semibold text-[#F1F3F7]">Connect Storefront</h2>
                <div className="grid grid-cols-1 gap-4 md:grid-cols-3">
                  <input required placeholder="Store Name" value={storeName} onChange={(e) => setStoreName(e.target.value)} className="rounded-md border border-white/15 bg-[#0B0D12] px-3 py-2 text-xs text-[#F1F3F7]" />
                  <select value={storePlatform} onChange={(e) => setStorePlatform(e.target.value)} className="rounded-md border border-white/15 bg-[#0B0D12] px-3 py-2 text-xs text-[#F1F3F7]">
                    <option value="WOOCOMMERCE">WooCommerce</option>
                    <option value="SHOPIFY">Shopify (App Approval Required)</option>
                    <option value="OPENCART">OpenCart</option>
                    <option value="MAGENTO">Adobe Commerce / Magento</option>
                    <option value="CUSTOM_JS">Custom JS Storefront</option>
                    <option value="CUSTOM_PHP">Custom PHP Storefront</option>
                  </select>
                  <input required type="url" placeholder="https://yourstore.com" value={storeUrl} onChange={(e) => setStoreUrl(e.target.value)} className="rounded-md border border-white/15 bg-[#0B0D12] px-3 py-2 text-xs text-[#F1F3F7]" />
                </div>
                <button type="submit" className="rounded-md bg-[#D4AF37] px-4 py-2 text-xs font-semibold text-[#0B0D12] cursor-pointer">
                  Connect Store (Testnet)
                </button>
              </form>

              <div className="rounded-lg border border-white/10 bg-[#121620] p-6 space-y-3">
                <h3 className="font-display text-base font-semibold text-[#F1F3F7]">Registered Stores</h3>
                {stores.length === 0 ? (
                  <p className="text-xs text-[#9AA3B5]">No stores connected yet.</p>
                ) : (
                  stores.map((s) => (
                    <div key={String(s.id)} className="flex items-center justify-between border-b border-white/5 py-2.5 text-xs">
                      <div>
                        <div className="font-semibold text-[#F1F3F7]">{String(s.store_name)}</div>
                        <div className="font-mono text-[#9AA3B5]">{String(s.platform)} · {String(s.store_url)}</div>
                      </div>
                      <div className="font-mono text-[#D4AF37]">{String(s.environment)} · {String(s.integration_status)}</div>
                    </div>
                  ))
                )}
              </div>
            </div>
          )}

          {section === 'catalog' && (
            <form onSubmit={handleCreateProduct} className="rounded-lg border border-white/10 bg-[#121620] p-6 space-y-4">
              <h2 className="font-display text-lg font-semibold text-[#F1F3F7]">Publish Verified Product Listing</h2>
              <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
                <input required placeholder="SKU (e.g. DAC-01)" value={sku} onChange={(e) => setSku(e.target.value)} className="rounded-md border border-white/15 bg-[#0B0D12] px-3 py-2 text-xs text-[#F1F3F7]" />
                <input required placeholder="Product Title" value={prodTitle} onChange={(e) => setProdTitle(e.target.value)} className="rounded-md border border-white/15 bg-[#0B0D12] px-3 py-2 text-xs text-[#F1F3F7]" />
                <input required type="number" step="0.01" min="0.01" placeholder="Price in Pi" value={prodPricePi} onChange={(e) => setProdPricePi(e.target.value)} className="rounded-md border border-white/15 bg-[#0B0D12] px-3 py-2 font-mono text-xs text-[#F1F3F7]" />
                <input required type="number" min="1" placeholder="Stock Quantity" value={prodStock} onChange={(e) => setProdStock(Number(e.target.value))} className="rounded-md border border-white/15 bg-[#0B0D12] px-3 py-2 font-mono text-xs text-[#F1F3F7]" />
              </div>
              <textarea required minLength={10} rows={3} placeholder="Accurate product description & fulfillment details..." value={prodDesc} onChange={(e) => setProdDesc(e.target.value)} className="w-full rounded-md border border-white/15 bg-[#0B0D12] px-3 py-2 text-xs text-[#F1F3F7]" />
              <button type="submit" className="rounded-md bg-[#D4AF37] px-4 py-2 text-xs font-semibold text-[#0B0D12] cursor-pointer">
                Publish to Live Catalog
              </button>
            </form>
          )}

          {section === 'orders' && (
            <div className="space-y-6">
              <div className="rounded-lg border border-white/10 bg-[#121620] p-6 space-y-4">
                <h2 className="font-display text-lg font-semibold text-[#F1F3F7]">Orders &amp; Payment Reconciliation</h2>
                {recentOrders.length === 0 ? (
                  <p className="text-xs text-[#9AA3B5]">No orders received yet.</p>
                ) : (
                  <div className="overflow-x-auto">
                    <table className="w-full text-left text-xs">
                      <thead className="border-b border-white/10 text-[#9AA3B5]">
                        <tr>
                          <th className="py-2">Order Ref</th>
                          <th className="py-2">Buyer</th>
                          <th className="py-2">Status</th>
                          <th className="py-2">Pi Payment</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-white/5 font-mono">
                        {recentOrders.map((o) => (
                          <tr key={String(o.id)}>
                            <td className="py-2.5 text-[#F1F3F7]"><PrivacyMask>{String(o.order_reference)}</PrivacyMask></td>
                            <td className="py-2.5 font-sans text-[#A3ACBE]">{String(o.buyer_email)}</td>
                            <td className="py-2.5 text-[#D4AF37]">{String(o.status)}</td>
                            <td className="py-2.5 text-[#9AA3B5]">{String(o.payment_status || 'UNPAID')}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>

              <div className="rounded-lg border border-white/10 bg-[#121620] p-6 space-y-4">
                <div className="flex items-center justify-between gap-2">
                  <h3 className="font-display text-base font-semibold text-[#F1F3F7]">Buyer Disputes &amp; Submitted Evidence</h3>
                  <span className="font-mono text-xs text-red-300 tabular-nums">{disputes.length} total</span>
                </div>
                {disputes.length === 0 ? (
                  <p className="text-xs text-[#9AA3B5]">No buyer disputes filed against your orders.</p>
                ) : (
                  <div className="divide-y divide-white/10">
                    {disputes.map((d) => {
                      let evidenceList: Array<{ type?: string; content?: string }> = [];
                      try {
                        evidenceList = JSON.parse(String(d.evidence_json || '[]'));
                      } catch {
                        evidenceList = [];
                      }
                      return (
                        <div key={String(d.id)} className="py-4 space-y-3 text-xs">
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <div className="space-y-0.5">
                              <div className="font-mono font-semibold text-[#F1F3F7]">
                                <PrivacyMask>{String(d.order_reference)}</PrivacyMask> · <PrivacyMask>{String(d.amountPi)} Pi</PrivacyMask> · {String(d.reason_category)}
                              </div>
                              <div className="text-[#9AA3B5]">Buyer: {String(d.buyer_email)}</div>
                            </div>
                            <span className="rounded border border-red-500/35 bg-red-500/15 px-2 py-0.5 font-mono text-[11px] text-red-300">
                              {String(d.status)}
                            </span>
                          </div>
                          <div className="rounded-md border border-white/10 bg-[#0B0D12] p-3 text-[#D1D7E3]">
                            {String(d.description)}
                          </div>
                          {evidenceList.length > 0 && (
                            <div className="space-y-1.5">
                              {evidenceList.map((ev, idx) => (
                                <div key={idx} className="rounded-md border border-white/10 bg-[#0B0D12] p-2.5 text-[#D1D7E3]">
                                  <span className="font-mono text-[10px] text-[#D4AF37] mr-2">{ev.type || 'EVIDENCE'}:</span>
                                  <span>{ev.content}</span>
                                </div>
                              ))}
                            </div>
                          )}
                          {d.merchant_response ? (
                            <div className="rounded-md border border-emerald-500/25 bg-emerald-500/10 p-3 text-emerald-200">
                              Your response: {String(d.merchant_response)}
                            </div>
                          ) : (
                            <div className="flex flex-col gap-2 sm:flex-row">
                              <input
                                placeholder="Enter merchant response or fulfillment proof..."
                                value={disputeResponses[String(d.id)] || ''}
                                onChange={(e) =>
                                  setDisputeResponses((prev) => ({ ...prev, [String(d.id)]: e.target.value }))
                                }
                                className="flex-1 rounded-md border border-white/15 bg-[#0B0D12] px-3 py-2 text-xs text-[#F1F3F7]"
                              />
                              <button
                                type="button"
                                onClick={() => handleRespondDispute(String(d.id))}
                                className="rounded-md bg-[#D4AF37] px-4 py-2 text-xs font-semibold text-[#0B0D12] hover:bg-[#E5C158] whitespace-nowrap shrink-0 cursor-pointer"
                              >
                                Submit Response
                              </button>
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            </div>
          )}

          {section === 'developers' && (
            <div className="space-y-6">
              <form onSubmit={handleCreateKey} className="rounded-lg border border-white/10 bg-[#121620] p-6 space-y-4">
                <div className="flex items-center gap-2 text-base font-semibold text-[#F1F3F7]">
                  <KeyRound className="h-4 w-4 text-[#D4AF37]" />
                  Issue &amp; Rotate Merchant API Keys
                </div>
                <div className="flex flex-col gap-3 sm:flex-row">
                  <input required value={keyLabel} onChange={(e) => setKeyLabel(e.target.value)} className="flex-1 rounded-md border border-white/15 bg-[#0B0D12] px-3 py-2 text-xs text-[#F1F3F7]" />
                  <button type="submit" className="rounded-md bg-[#D4AF37] px-4 py-2 text-xs font-semibold text-[#0B0D12] whitespace-nowrap shrink-0 cursor-pointer">
                    Generate Key
                  </button>
                </div>
                {newPlaintextKey && (
                  <div className="rounded-md border border-[#D4AF37]/40 bg-[#080A0E] p-3 font-mono text-xs text-[#D4AF37] break-all">
                    Copy now (shown once): {newPlaintextKey}
                  </div>
                )}
                <div className="divide-y divide-white/5 text-xs">
                  {apiKeys.map((k) => (
                    <div key={String(k.id)} className="flex flex-wrap items-center justify-between gap-2 py-2.5">
                      <div>
                        <span className="text-[#F1F3F7] font-medium">{String(k.label)}</span>{' '}
                        <span className="font-mono text-[#9AA3B5]">({String(k.key_prefix)}...)</span>
                        <span className="ml-2 text-[11px] text-[#7E8799]">{String(k.environment)}</span>
                      </div>
                      <div className="flex items-center gap-3">
                        <span className={`font-mono text-[11px] ${k.is_active ? 'text-emerald-300' : 'text-red-300'}`}>
                          {k.is_active ? 'ACTIVE' : 'REVOKED'}
                        </span>
                        {Boolean(k.is_active) && (
                          <button
                            type="button"
                            onClick={() => handleRevokeKey(String(k.id))}
                            className="rounded border border-red-500/35 bg-red-500/10 px-2.5 py-1 text-[11px] text-red-200 hover:bg-red-500/20 cursor-pointer"
                          >
                            Revoke
                          </button>
                        )}
                      </div>
                    </div>
                  ))}
                </div>
              </form>

              <form onSubmit={handleCreateWebhook} className="rounded-lg border border-white/10 bg-[#121620] p-6 space-y-4">
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <Webhook className="h-4 w-4 text-[#D4AF37]" />
                    <h3 className="font-display text-base font-semibold text-[#F1F3F7]">SSRF-Guarded Webhook Endpoints</h3>
                  </div>
                  <span className="text-[11px] text-[#9AA3B5]">HTTPS · HMAC-SHA256</span>
                </div>
                <div className="flex flex-col gap-3 sm:flex-row">
                  <input required type="url" value={webhookUrl} onChange={(e) => setWebhookUrl(e.target.value)} className="flex-1 rounded-md border border-white/15 bg-[#0B0D12] px-3 py-2 font-mono text-xs text-[#F1F3F7]" />
                  <button type="submit" className="rounded-md border border-white/15 bg-[#191F2E] px-4 py-2 text-xs font-semibold text-[#F1F3F7] whitespace-nowrap shrink-0 cursor-pointer">
                    Add Endpoint
                  </button>
                </div>
                {newWebhookSecret && (
                  <div className="rounded-md bg-[#080A0E] p-3 font-mono text-xs text-[#D4AF37] break-all">
                    Signing Secret (shown once): {newWebhookSecret}
                  </div>
                )}
                <div className="divide-y divide-white/5 text-xs">
                  {webhooks.map((w) => (
                    <div key={String(w.id)} className="flex flex-wrap items-center justify-between gap-2 py-2.5 font-mono">
                      <div className="min-w-0">
                        <div className="text-[#F1F3F7] truncate">{String(w.url)}</div>
                        <div className="text-[11px] text-[#7E8799]">{String(w.signing_secret_preview)}...</div>
                      </div>
                      <div className="flex items-center gap-2 shrink-0">
                        <button
                          type="button"
                          onClick={() => handleTestWebhook(String(w.id))}
                          className="rounded border border-[#D4AF37]/40 bg-[#D4AF37]/10 px-2.5 py-1 text-[11px] text-[#D4AF37] hover:bg-[#D4AF37]/20 cursor-pointer"
                        >
                          Send Test
                        </button>
                        <button
                          type="button"
                          onClick={() => handleDeleteWebhook(String(w.id))}
                          className="rounded border border-red-500/35 bg-red-500/10 p-1.5 text-red-200 hover:bg-red-500/20 cursor-pointer"
                          title="Delete Webhook Endpoint"
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              </form>

              <div className="rounded-lg border border-white/10 bg-[#121620] p-6 space-y-3">
                <h3 className="font-display text-base font-semibold text-[#F1F3F7]">Recent Webhook Delivery Logs</h3>
                {webhookLogs.length === 0 ? (
                  <p className="text-xs text-[#9AA3B5]">No outbound webhook events dispatched yet.</p>
                ) : (
                  <div className="overflow-x-auto">
                    <table className="w-full text-left text-xs">
                      <thead className="border-b border-white/10 text-[#9AA3B5]">
                        <tr>
                          <th className="py-2">Event</th>
                          <th className="py-2">Status</th>
                          <th className="py-2">HTTP</th>
                          <th className="py-2">Error / Info</th>
                          <th className="py-2">Timestamp</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-white/5 font-mono">
                        {webhookLogs.map((log) => (
                          <tr key={String(log.id)}>
                            <td className="py-2 text-[#F1F3F7]">{String(log.event_type)}</td>
                            <td className={`py-2 ${log.delivery_status === 'DELIVERED' ? 'text-emerald-300' : log.delivery_status === 'FAILED' ? 'text-red-300' : 'text-[#D4AF37]'}`}>
                              {String(log.delivery_status)}
                            </td>
                            <td className="py-2 text-[#9AA3B5]">{log.http_status ? String(log.http_status) : '—'}</td>
                            <td className="py-2 text-[#9AA3B5] max-w-xs truncate">{String(log.last_error || 'OK')}</td>
                            <td className="py-2 text-[#7E8799]">{String(log.created_at)}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>
            </div>
          )}

          {section === 'kyb' && (
            <div className="space-y-6">
              <div className="rounded-lg border border-white/10 bg-[#121620] p-6 space-y-4">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <CheckCircle2 className="h-4 w-4 text-[#D4AF37]" />
                    <h2 className="font-display text-base font-semibold text-[#F1F3F7]">Account &amp; Platform Security Posture</h2>
                  </div>
                  <span className="font-mono text-xs text-[#D4AF37]">{String(merchant.verification_status || 'UNVERIFIED')}</span>
                </div>
                <div className="grid grid-cols-2 gap-3 sm:grid-cols-4 text-xs">
                  <div className="rounded-md border border-white/10 bg-[#0B0D12] p-3">
                    <div className="text-[#7E8799]">Email Verification</div>
                    <div className={`mt-1 font-mono font-semibold ${user.emailVerified ? 'text-emerald-300' : 'text-amber-300'}`}>
                      {user.emailVerified ? 'VERIFIED' : 'PENDING'}
                    </div>
                  </div>
                  <div className="rounded-md border border-white/10 bg-[#0B0D12] p-3">
                    <div className="text-[#7E8799]">TOTP MFA</div>
                    <div className={`mt-1 font-mono font-semibold ${mfaEnabledState ? 'text-emerald-300' : 'text-amber-300'}`}>
                      {mfaEnabledState ? 'ENFORCED' : 'DISABLED'}
                    </div>
                  </div>
                  <div className="rounded-md border border-white/10 bg-[#0B0D12] p-3">
                    <div className="text-[#7E8799]">Active Sessions</div>
                    <div className="mt-1 font-mono font-semibold text-[#F1F3F7] tabular-nums">{sessions.length}</div>
                  </div>
                  <div className="rounded-md border border-white/10 bg-[#0B0D12] p-3">
                    <div className="text-[#7E8799]">Crypto / CSRF</div>
                    <div className="mt-1 font-mono font-semibold text-emerald-300">SCRYPT · TIMING-SAFE</div>
                  </div>
                </div>
              </div>

              <form onSubmit={handleUpdateProfile} className="rounded-lg border border-white/10 bg-[#121620] p-6 space-y-4">
                <h2 className="font-display text-lg font-semibold text-[#F1F3F7]">Merchant Profile &amp; Pi Settlement Wallet</h2>
                <p className="text-xs text-[#9AA3B5]">
                  Configure your verified public Pi application wallet address displayed on buyer receipts and Transaction History records.
                </p>
                <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                  <input
                    placeholder="Pi Public App Wallet (e.g. G... or @merchant)"
                    value={profWalletPublic}
                    onChange={(e) => setProfWalletPublic(e.target.value)}
                    className="rounded-md border border-white/15 bg-[#0B0D12] px-3 py-2 font-mono text-xs text-[#F1F3F7] sm:col-span-2"
                  />
                  <input
                    type="email"
                    placeholder="Support Email"
                    value={profSupportEmail}
                    onChange={(e) => setProfSupportEmail(e.target.value)}
                    className="rounded-md border border-white/15 bg-[#0B0D12] px-3 py-2 text-xs text-[#F1F3F7]"
                  />
                  <input
                    placeholder="Country / Jurisdiction"
                    value={profCountry}
                    onChange={(e) => setProfCountry(e.target.value)}
                    className="rounded-md border border-white/15 bg-[#0B0D12] px-3 py-2 text-xs text-[#F1F3F7]"
                  />
                  <input
                    type="url"
                    placeholder="Storefront Website URL (optional)"
                    value={profWebsiteUrl}
                    onChange={(e) => setProfWebsiteUrl(e.target.value)}
                    className="rounded-md border border-white/15 bg-[#0B0D12] px-3 py-2 text-xs text-[#F1F3F7] sm:col-span-2"
                  />
                </div>
                <button type="submit" className="rounded-md bg-[#D4AF37] px-4 py-2 text-xs font-semibold text-[#0B0D12] cursor-pointer">
                  Save Profile &amp; Wallet
                </button>
              </form>

              <form onSubmit={handleSubmitKyb} className="rounded-lg border border-white/10 bg-[#121620] p-6 space-y-4">
                <h2 className="font-display text-lg font-semibold text-[#F1F3F7]">Business KYB Verification</h2>
                <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                  <input required placeholder="Business Registration / Tax Reference" value={kybDoc} onChange={(e) => setKybDoc(e.target.value)} className="rounded-md border border-white/15 bg-[#0B0D12] px-3 py-2 text-xs text-[#F1F3F7]" />
                  <input required placeholder="Jurisdiction (e.g. US, SG, DE)" value={kybJurisdiction} onChange={(e) => setKybJurisdiction(e.target.value)} className="rounded-md border border-white/15 bg-[#0B0D12] px-3 py-2 text-xs text-[#F1F3F7]" />
                </div>
                <button type="submit" className="rounded-md bg-[#D4AF37] px-4 py-2 text-xs font-semibold text-[#0B0D12] cursor-pointer">
                  Submit for Admin Review
                </button>
              </form>

              <div className="grid grid-cols-1 gap-6 md:grid-cols-2">
                <div className="rounded-lg border border-white/10 bg-[#121620] p-6 space-y-4">
                  <div className="flex items-center justify-between gap-2">
                    <h3 className="font-display text-base font-semibold text-[#F1F3F7]">Two-Factor Authentication (TOTP 2FA)</h3>
                    {user.role === 'MERCHANT' && (
                      <span className="rounded border border-emerald-500/35 bg-emerald-500/15 px-2 py-0.5 font-mono text-[10px] text-emerald-300">
                        MANDATORY
                      </span>
                    )}
                  </div>
                  {mfaEnabledState && (
                    <div className="text-xs text-emerald-300">
                      TOTP 2FA is actively enforcing authenticator verification on merchant logins and Mainnet keys.
                    </div>
                  )}
                  <button
                    type="button"
                    onClick={handleSetupMfa}
                    className="inline-flex items-center gap-1.5 rounded-md border border-white/15 px-4 py-2 text-xs text-[#F1F3F7] hover:border-[#D4AF37] cursor-pointer"
                  >
                    <QrCode className="h-3.5 w-3.5 text-[#D4AF37]" />
                    {mfaEnabledState ? 'Rotate TOTP Authenticator Secret' : 'Generate 2FA QR & Secret'}
                  </button>
                  {mfaSecret && (
                    <form onSubmit={handleEnableMfa} className="space-y-3 rounded-md border border-white/10 bg-[#0B0D12] p-3">
                      {mfaQrUrl && (
                        <img src={mfaQrUrl} alt="TOTP 2FA QR Code" className="h-36 w-36 rounded bg-white p-1.5" />
                      )}
                      <div className="font-mono text-xs text-[#D4AF37] break-all">Authenticator Secret: {mfaSecret}</div>
                      <div className="flex gap-2">
                        <input required maxLength={6} placeholder="6-digit code" value={mfaCode} onChange={(e) => setMfaCode(e.target.value)} className="flex-1 rounded-md border border-white/15 bg-[#121620] px-3 py-2 font-mono text-xs text-[#F1F3F7]" />
                        <button type="submit" className="rounded-md bg-[#D4AF37] px-4 py-2 text-xs font-semibold text-[#0B0D12] cursor-pointer">
                          Confirm 2FA
                        </button>
                      </div>
                    </form>
                  )}
                  {mfaEnabledState && user.role !== 'MERCHANT' && (
                    <form onSubmit={handleDisableMfa} className="space-y-3 pt-2 border-t border-white/10">
                      <input
                        required
                        type="password"
                        placeholder="Current Password"
                        value={disableMfaPw}
                        onChange={(e) => setDisableMfaPw(e.target.value)}
                        className="w-full rounded-md border border-white/15 bg-[#0B0D12] px-3 py-2 text-xs text-[#F1F3F7]"
                      />
                      <div className="flex gap-2">
                        <input
                          required
                          maxLength={6}
                          placeholder="Current 6-digit MFA code"
                          value={disableMfaCode}
                          onChange={(e) => setDisableMfaCode(e.target.value)}
                          className="flex-1 rounded-md border border-white/15 bg-[#0B0D12] px-3 py-2 font-mono text-xs text-[#F1F3F7]"
                        />
                        <button type="submit" className="rounded-md border border-red-500/35 bg-red-500/10 px-4 py-2 text-xs text-red-200 cursor-pointer">
                          Disable MFA
                        </button>
                      </div>
                    </form>
                  )}
                </div>

                <form onSubmit={handleMerchantChangePassword} className="rounded-lg border border-white/10 bg-[#121620] p-6 space-y-3">
                  <h3 className="font-display text-base font-semibold text-[#F1F3F7]">Rotate Password &amp; Invalidate Other Sessions</h3>
                  <input
                    required
                    type="password"
                    placeholder="Current Password"
                    value={changePwCurrent}
                    onChange={(e) => setChangePwCurrent(e.target.value)}
                    className="w-full rounded-md border border-white/15 bg-[#0B0D12] px-3 py-2 text-xs text-[#F1F3F7]"
                  />
                  <input
                    required
                    type="password"
                    minLength={8}
                    placeholder="New Password (upper, lower & number)"
                    value={changePwNext}
                    onChange={(e) => setChangePwNext(e.target.value)}
                    className="w-full rounded-md border border-white/15 bg-[#0B0D12] px-3 py-2 text-xs text-[#F1F3F7]"
                  />
                  <button type="submit" className="rounded-md bg-[#D4AF37] px-4 py-2 text-xs font-semibold text-[#0B0D12] cursor-pointer">
                    Update Password
                  </button>
                </form>
              </div>

              <div className="rounded-lg border border-white/10 bg-[#121620] p-6 space-y-4">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <Fingerprint className="h-4 w-4 text-[#D4AF37]" />
                    <h3 className="font-display text-base font-semibold text-[#F1F3F7]">Biometric Hardware Security (WebAuthn Passkeys)</h3>
                  </div>
                  {webauthnCreds.length > 0 && (
                    <div className="flex items-center gap-2">
                      <span className={`font-mono text-[11px] ${stepUpActive ? 'text-emerald-300' : 'text-amber-300'}`}>
                        {stepUpActive ? 'HIGH-VALUE WINDOW ACTIVE (15m)' : 'STEP-UP REQUIRED FOR >=100 PI'}
                      </span>
                      {!stepUpActive && (
                        <button
                          type="button"
                          disabled={biometricBusy}
                          onClick={handleMerchantStepUp}
                          className="rounded border border-[#D4AF37]/40 bg-[#D4AF37]/10 px-2.5 py-1 text-[11px] font-semibold text-[#D4AF37] cursor-pointer"
                        >
                          Verify Biometric Step-Up
                        </button>
                      )}
                    </div>
                  )}
                </div>
                <form onSubmit={handleMerchantEnrollWebAuthn} className="flex flex-col gap-3 sm:flex-row">
                  <input
                    required
                    minLength={2}
                    placeholder="Hardware Key / Biometric Label"
                    value={deviceLabel}
                    onChange={(e) => setDeviceLabel(e.target.value)}
                    className="flex-1 rounded-md border border-white/15 bg-[#0B0D12] px-3 py-2 text-xs text-[#F1F3F7]"
                  />
                  <button
                    type="submit"
                    disabled={biometricBusy}
                    className="rounded-md bg-[#D4AF37] px-4 py-2 text-xs font-semibold text-[#0B0D12] hover:bg-[#E5C158] disabled:opacity-50 whitespace-nowrap cursor-pointer"
                  >
                    {biometricBusy ? 'Waiting for Hardware...' : 'Enroll TouchID / FaceID Passkey'}
                  </button>
                </form>
                {webauthnCreds.length > 0 && (
                  <div className="divide-y divide-white/5 text-xs">
                    {webauthnCreds.map((c) => (
                      <div key={c.id} className="flex items-center justify-between py-2">
                        <div>
                          <div className="text-[#F1F3F7] font-medium">{c.deviceLabel}</div>
                          <div className="font-mono text-[11px] text-[#7E8799]">{c.deviceType} · {c.createdAt}</div>
                        </div>
                        <button
                          type="button"
                          onClick={() => handleMerchantDeleteWebAuthn(c.id)}
                          className="rounded border border-red-500/35 bg-red-500/10 px-2.5 py-1 text-[11px] text-red-200 cursor-pointer"
                        >
                          Remove
                        </button>
                      </div>
                    ))}
                  </div>
                )}
              </div>

              <div className="rounded-lg border border-white/10 bg-[#121620] p-6 space-y-3">
                <h3 className="font-display text-base font-semibold text-[#F1F3F7]">Active Device Sessions &amp; Security Audit Trail</h3>
                <div className="grid grid-cols-1 gap-6 md:grid-cols-2">
                  <div className="divide-y divide-white/5 text-xs">
                    {sessions.map((s) => (
                      <div key={s.id} className="flex items-center justify-between gap-2 py-2">
                        <div className="min-w-0">
                          <div className="font-mono text-[#F1F3F7]">
                            {s.ipAddress} {s.isCurrent ? '(Current)' : ''}
                          </div>
                          <div className="text-[11px] text-[#7E8799] truncate">{s.userAgent}</div>
                        </div>
                        <button
                          type="button"
                          onClick={() => handleRevokeSession(s.id)}
                          className="rounded border border-white/15 px-2.5 py-1 text-[11px] text-[#F1F3F7] hover:bg-red-500/15 cursor-pointer"
                        >
                          Revoke
                        </button>
                      </div>
                    ))}
                  </div>
                  <div className="divide-y divide-white/5 text-xs max-h-56 overflow-y-auto">
                    {activityLogs.map((a) => (
                      <div key={String(a.id)} className="flex justify-between gap-2 py-2 font-mono">
                        <span className="text-[#D4AF37]">{String(a.action)}</span>
                        <span className="text-[#7E8799]">{String(a.created_at)}</span>
                      </div>
                    ))}
                  </div>
                </div>
              </div>

              <IdleTimeoutPreferenceControl serverPolicy={idlePolicy} />
            </div>
          )}

          {section === 'audit' && (
            <div className="rounded-lg border border-white/10 bg-[#121620] p-6 space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div>
                  <h2 className="font-display text-lg font-semibold text-[#F1F3F7]">Immutable Merchant Audit Trail</h2>
                  <p className="text-xs text-[#9AA3B5]">
                    Tamper-proof SHA-256 hash-chained log of sensitive merchant operations, timestamps, actor IDs, and IP addresses.
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => downloadAuditCsv('merchant-immutable-audit-log.csv', filteredMerchantAuditLogs)}
                  className="inline-flex items-center gap-1.5 rounded-md border border-[#D4AF37]/40 bg-[#D4AF37]/10 px-3 py-1.5 text-xs font-semibold text-[#D4AF37] hover:bg-[#D4AF37] hover:text-[#0B0D12] cursor-pointer"
                >
                  <Download className="h-3.5 w-3.5" />
                  Export Audit CSV
                </button>
              </div>

              <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                <div className="relative sm:col-span-2">
                  <Search className="pointer-events-none absolute left-3 top-2.5 h-3.5 w-3.5 text-[#7E8799]" />
                  <input
                    placeholder="Search action, IP address, user ID, or nature of change..."
                    value={auditSearch}
                    onChange={(e) => setAuditSearch(e.target.value)}
                    className="w-full rounded-md border border-white/15 bg-[#0B0D12] pl-9 pr-3 py-2 text-xs text-[#F1F3F7]"
                  />
                </div>
                <select
                  value={auditActionFilter}
                  onChange={(e) => setAuditActionFilter(e.target.value)}
                  className="rounded-md border border-white/15 bg-[#0B0D12] px-3 py-2 text-xs text-[#F1F3F7]"
                >
                  <option value="">All Action Types</option>
                  {Array.from(new Set(activityLogs.map((l) => l.action))).map((act) => (
                    <option key={act} value={act}>{act}</option>
                  ))}
                </select>
              </div>

              <div className="overflow-x-auto">
                <table className="w-full text-left text-xs">
                  <thead className="border-b border-white/10 text-[#9AA3B5]">
                    <tr>
                      <th className="py-2 pr-3">Timestamp</th>
                      <th className="py-2 pr-3">Action</th>
                      <th className="py-2 pr-3">Nature of Change</th>
                      <th className="py-2 pr-3">IP Address</th>
                      <th className="py-2">Hash Chain Proof</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-white/5">
                    {filteredMerchantAuditLogs.map((log) => (
                      <tr key={log.id}>
                        <td className="py-2.5 pr-3 font-mono text-[11px] text-[#7E8799] whitespace-nowrap">{log.created_at}</td>
                        <td className="py-2.5 pr-3 font-mono text-[#D4AF37] whitespace-nowrap">{log.action}</td>
                        <td className="py-2.5 pr-3 text-[#D1D7E3]">
                          <div>{log.nature_of_change || `${log.entity_type}:${log.entity_id}`}</div>
                          <div className="font-mono text-[10px] text-[#7E8799]">
                            Actor: {log.actor_user_id || 'SYSTEM'}
                          </div>
                        </td>
                        <td className="py-2.5 pr-3 font-mono text-[#9AA3B5] whitespace-nowrap">{log.ip_address || '—'}</td>
                        <td className="py-2.5 font-mono text-[10px] text-emerald-300 whitespace-nowrap">
                          {log.entry_hash ? `${log.entry_hash.slice(0, 14)}...` : 'CHAINED'}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

export function AdminDashboardPage({
  user,
  onNavigate,
}: {
  user: AuthUser | null;
  onNavigate: (p: PageRoute) => void;
}) {
  const [data, setData] = useState<Record<string, unknown> | null>(null);
  const [err, setErr] = useState('');
  const [msg, setMsg] = useState('');
  const [disputeNote, setDisputeNote] = useState<Record<string, string>>({});
  const [settingReason, setSettingReason] = useState('Routine compliance governance update');
  const [auditLogsState, setAuditLogsState] = useState<AuditLogEntry[]>([]);
  const [chainStatus, setChainStatus] = useState<ChainVerificationResult | null>(null);
  const [auditQuery, setAuditQuery] = useState('');
  const [auditRoleFilter, setAuditRoleFilter] = useState('');
  const [auditActionFilter, setAuditActionFilter] = useState('');

  const loadOverview = async () => {
    try {
      const r = await apiRequest<Record<string, unknown>>('/api/v1/admin/overview');
      setData(r);
      if (Array.isArray(r.auditLogs)) {
        setAuditLogsState(r.auditLogs as AuditLogEntry[]);
      }
      if (r.chainVerification) {
        setChainStatus(r.chainVerification as ChainVerificationResult);
      }
    } catch (e) {
      setErr((e as Error).message);
    }
  };

  const loadFilteredAuditLogs = async (nextQ = auditQuery, nextRole = auditRoleFilter, nextAction = auditActionFilter) => {
    try {
      const params = new URLSearchParams();
      if (nextQ.trim()) params.set('q', nextQ.trim());
      if (nextRole) params.set('actorRole', nextRole);
      if (nextAction) params.set('action', nextAction);
      const res = await apiRequest<{ logs: AuditLogEntry[]; chainVerification: ChainVerificationResult }>(
        `/api/v1/admin/audit-logs?${params.toString()}`
      );
      setAuditLogsState(res.logs);
      setChainStatus(res.chainVerification);
    } catch (e) {
      setErr((e as Error).message);
    }
  };

  useEffect(() => {
    if (user && (user.role === 'ADMIN' || user.role === 'SUPER_ADMIN')) {
      void loadOverview();
    }
  }, [user]);

  if (!user || (user.role !== 'ADMIN' && user.role !== 'SUPER_ADMIN')) {
    return (
      <div className="mx-auto max-w-2xl px-6 py-20 text-center space-y-4">
        <Shield className="mx-auto h-8 w-8 text-[#7E8799]" />
        <h1 className="font-display text-2xl font-bold text-[#F1F3F7]">Administrator Access Restricted</h1>
        <p className="text-sm text-[#A3ACBE]">Only authenticated ADMIN or SUPER_ADMIN accounts may inspect platform risk alerts, KYB queues, and audit logs.</p>
        <button type="button" onClick={() => onNavigate('register')} className="rounded-md bg-[#D4AF37] px-5 py-2.5 text-xs font-semibold text-[#0B0D12] cursor-pointer">
          Sign In as Administrator
        </button>
      </div>
    );
  }

  const overview = (data?.overview || {}) as Record<string, string | number>;
  const merchants = (data?.merchants || []) as Array<Record<string, unknown>>;
  const riskAlerts = (data?.riskAlerts || []) as Array<Record<string, unknown>>;
  const disputes = (data?.disputes || []) as Array<Record<string, unknown>>;
  const auditLogs = auditLogsState.length > 0 ? auditLogsState : ((data?.auditLogs || []) as AuditLogEntry[]);
  const settings = (data?.systemSettings || []) as Array<Record<string, unknown>>;

  const handleReviewMerchant = async (id: string, decision: 'VERIFIED' | 'REJECTED' | 'SUSPENDED') => {
    setErr('');
    setMsg('');
    try {
      await apiRequest(`/api/v1/admin/merchants/${id}/review`, {
        method: 'POST',
        body: JSON.stringify({ decision, notes: `Admin ${decision} via Admin Console` }),
      });
      setMsg(`Merchant ${id} marked ${decision}.`);
      await loadOverview();
    } catch (e) {
      setErr((e as Error).message);
    }
  };

  const handleResolveDispute = async (
    id: string,
    status: 'UNDER_ADMIN_REVIEW' | 'RESOLVED_BUYER' | 'RESOLVED_MERCHANT' | 'CLOSED'
  ) => {
    const notes = (disputeNote[id] || `Admin set dispute status to ${status}`).trim();
    if (notes.length < 5) {
      setErr('Resolution notes must be at least 5 characters.');
      return;
    }
    setErr('');
    setMsg('');
    try {
      await apiRequest(`/api/v1/admin/disputes/${encodeURIComponent(id)}/resolve`, {
        method: 'POST',
        body: JSON.stringify({ status, resolutionNotes: notes }),
      });
      setMsg(`Dispute ${id} updated to ${status}.`);
      await loadOverview();
    } catch (e) {
      setErr((e as Error).message);
    }
  };

  const handleResolveRisk = async (id: string) => {
    setErr('');
    setMsg('');
    try {
      await apiRequest(`/api/v1/admin/risk-events/${encodeURIComponent(id)}/resolve`, {
        method: 'POST',
        body: JSON.stringify({ notes: 'Reviewed and cleared via Admin Risk Console' }),
      });
      setMsg(`Risk event ${id} marked resolved.`);
      await loadOverview();
    } catch (e) {
      setErr((e as Error).message);
    }
  };

  const handleToggleSetting = async (key: string, currentValue: string) => {
    setErr('');
    setMsg('');
    let nextValue = currentValue;
    if (currentValue === 'true' || currentValue === 'false') {
      nextValue = currentValue === 'true' ? 'false' : 'true';
    } else if (key === 'pi_network_mode') {
      nextValue = currentValue === 'mainnet' ? 'testnet_sandbox' : 'mainnet';
    } else {
      return;
    }

    try {
      await apiRequest('/api/v1/admin/settings', {
        method: 'PATCH',
        body: JSON.stringify({
          key,
          value: nextValue,
          reason: settingReason.trim().length >= 5 ? settingReason.trim() : 'Admin Console governance toggle',
        }),
      });
      setMsg(`Updated ${key} to ${nextValue}.`);
      await loadOverview();
    } catch (e) {
      setErr((e as Error).message);
    }
  };

  return (
    <div className="mx-auto max-w-7xl space-y-8 px-6 py-12">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <div className="text-xs font-medium text-[#D4AF37]">RBAC Protected · Immutable Audit Trail</div>
          <h1 className="font-display text-3xl font-bold text-[#F1F3F7]">Admin Control Panel</h1>
        </div>
        <div className="flex items-center gap-3">
          <PrivacyModeToggle />
          <Users className="h-6 w-6 text-[#9AA3B5]" />
        </div>
      </div>

      {err && <div className="rounded-md border border-red-500/30 bg-red-500/10 p-3 text-xs text-red-200">{err}</div>}
      {msg && <div className="rounded-md border border-emerald-500/30 bg-emerald-500/10 p-3 text-xs text-emerald-200">{msg}</div>}

      <div className="grid grid-cols-2 gap-4 md:grid-cols-4">
        <div className="rounded-lg border border-white/10 bg-[#121620] p-4">
          <div className="text-xs text-[#9AA3B5]">Merchants (Verified / Total)</div>
          <div className="mt-1 font-mono text-xl font-semibold text-[#F1F3F7] tabular-nums">
            {overview.verifiedMerchants ?? 0} / {overview.totalMerchants ?? 0}
          </div>
        </div>
        <div className="rounded-lg border border-white/10 bg-[#121620] p-4">
          <div className="text-xs text-[#9AA3B5]">Completed Volume</div>
          <div className="mt-1 font-mono text-xl font-semibold text-[#D4AF37] tabular-nums">
            <PrivacyMask>{overview.transactionVolumePi ?? '0'} Pi</PrivacyMask>
          </div>
        </div>
        <div className="rounded-lg border border-white/10 bg-[#121620] p-4">
          <div className="text-xs text-[#9AA3B5]">Commission Revenue</div>
          <div className="mt-1 font-mono text-xl font-semibold text-[#F1F3F7] tabular-nums">
            <PrivacyMask>{overview.commissionRevenuePi ?? '0'} Pi</PrivacyMask>
          </div>
        </div>
        <div className="rounded-lg border border-white/10 bg-[#121620] p-4">
          <div className="text-xs text-[#9AA3B5]">Active MRR</div>
          <div className="mt-1 font-mono text-xl font-semibold text-[#F1F3F7] tabular-nums">
            <PrivacyMask>${overview.subscriptionMrrUsd ?? '0.00'}</PrivacyMask>
          </div>
        </div>
      </div>

      <div className="rounded-lg border border-white/10 bg-[#121620] p-6 space-y-4">
        <h2 className="font-display text-lg font-semibold text-[#F1F3F7]">Merchant KYB &amp; Approval Queue</h2>
        {merchants.length === 0 ? (
          <p className="text-xs text-[#9AA3B5]">No registered merchants yet.</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead className="border-b border-white/10 text-[#9AA3B5]">
                <tr>
                  <th className="py-2">Business</th>
                  <th className="py-2">Country</th>
                  <th className="py-2">Status</th>
                  <th className="py-2">KYB Reference</th>
                  <th className="py-2 text-right">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-white/5">
                {merchants.map((m) => (
                  <tr key={String(m.id)}>
                    <td className="py-2.5 text-[#F1F3F7]">{String(m.business_name)}</td>
                    <td className="py-2.5 text-[#9AA3B5]">{String(m.country)}</td>
                    <td className="py-2.5 font-mono text-[#D4AF37]">{String(m.verification_status)}</td>
                    <td className="py-2.5 font-mono text-[#9AA3B5]">{String(m.latest_kyb_doc || '—')}</td>
                    <td className="py-2.5 text-right space-x-2 whitespace-nowrap">
                      <button type="button" onClick={() => handleReviewMerchant(String(m.id), 'VERIFIED')} className="text-emerald-400 hover:underline cursor-pointer">
                        Approve
                      </button>
                      <button type="button" onClick={() => handleReviewMerchant(String(m.id), 'REJECTED')} className="text-red-400 hover:underline cursor-pointer">
                        Reject
                      </button>
                      <button type="button" onClick={() => handleReviewMerchant(String(m.id), 'SUSPENDED')} className="text-amber-300 hover:underline cursor-pointer">
                        Suspend
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      <div className="rounded-lg border border-white/10 bg-[#121620] p-6 space-y-4">
        <div className="flex items-center justify-between">
          <h2 className="font-display text-lg font-semibold text-[#F1F3F7]">Buyer &amp; Merchant Dispute Governance</h2>
          <span className="font-mono text-xs text-[#9AA3B5] tabular-nums">{disputes.length} disputes</span>
        </div>
        {disputes.length === 0 ? (
          <p className="text-xs text-[#9AA3B5]">No disputes on record.</p>
        ) : (
          <div className="divide-y divide-white/10">
            {disputes.map((d) => (
              <div key={String(d.id)} className="py-4 space-y-2.5 text-xs">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="font-mono text-[#F1F3F7]">
                    <PrivacyMask>{String(d.order_reference)}</PrivacyMask> · {String(d.business_name)} · {String(d.reason_category)}
                  </div>
                  <span className="rounded border border-[#D4AF37]/35 bg-[#D4AF37]/10 px-2 py-0.5 font-mono text-[11px] text-[#D4AF37]">
                    {String(d.status)}
                  </span>
                </div>
                <div className="text-[#D1D7E3]">{String(d.description)}</div>
                {Boolean(d.merchant_response) && (
                  <div className="rounded bg-[#0B0D12] p-2.5 text-emerald-200">
                    Merchant response: {String(d.merchant_response)}
                  </div>
                )}
                <div className="flex flex-wrap items-center gap-2 pt-1">
                  <input
                    placeholder="Admin arbitration notes..."
                    value={disputeNote[String(d.id)] || ''}
                    onChange={(e) => setDisputeNote((prev) => ({ ...prev, [String(d.id)]: e.target.value }))}
                    className="flex-1 min-w-[200px] rounded-md border border-white/15 bg-[#0B0D12] px-3 py-1.5 text-xs text-[#F1F3F7]"
                  />
                  <button
                    type="button"
                    onClick={() => handleResolveDispute(String(d.id), 'UNDER_ADMIN_REVIEW')}
                    className="rounded border border-white/15 px-2.5 py-1.5 text-[11px] text-[#F1F3F7] cursor-pointer"
                  >
                    Under Review
                  </button>
                  <button
                    type="button"
                    onClick={() => handleResolveDispute(String(d.id), 'RESOLVED_BUYER')}
                    className="rounded border border-emerald-500/35 bg-emerald-500/10 px-2.5 py-1.5 text-[11px] text-emerald-200 cursor-pointer"
                  >
                    Resolve Buyer
                  </button>
                  <button
                    type="button"
                    onClick={() => handleResolveDispute(String(d.id), 'RESOLVED_MERCHANT')}
                    className="rounded border border-[#D4AF37]/35 bg-[#D4AF37]/10 px-2.5 py-1.5 text-[11px] text-[#D4AF37] cursor-pointer"
                  >
                    Resolve Merchant
                  </button>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>

      <div className="grid grid-cols-1 gap-6 md:grid-cols-2">
        <div className="rounded-lg border border-white/10 bg-[#121620] p-6 space-y-3">
          <h3 className="font-display text-base font-semibold text-[#F1F3F7]">System Compliance Controls</h3>
          <input
            placeholder="Audit reason for setting change"
            value={settingReason}
            onChange={(e) => setSettingReason(e.target.value)}
            className="w-full rounded-md border border-white/15 bg-[#0B0D12] px-3 py-1.5 text-xs text-[#F1F3F7]"
          />
          <div className="divide-y divide-white/5 text-xs">
            {settings.map((s) => {
              const k = String(s.key);
              const v = String(s.value);
              const toggleable = v === 'true' || v === 'false' || k === 'pi_network_mode';
              return (
                <div key={k} className="flex items-center justify-between py-2.5 gap-3">
                  <span className="font-mono text-[#A3ACBE] truncate">{k}</span>
                  <div className="flex items-center gap-2 shrink-0">
                    <span className="font-mono text-[#D4AF37]">{v}</span>
                    {toggleable && (
                      <button
                        type="button"
                        onClick={() => handleToggleSetting(k, v)}
                        className="rounded border border-white/15 px-2 py-0.5 text-[11px] text-[#F1F3F7] hover:bg-white/5 cursor-pointer"
                      >
                        Toggle
                      </button>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        </div>

        <div className="rounded-lg border border-white/10 bg-[#121620] p-6 space-y-3">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2">
              <ShieldAlert className="h-4 w-4 text-amber-300" />
              <h3 className="font-display text-base font-semibold text-[#F1F3F7]">Risk Alerts</h3>
            </div>
            <span className="font-mono text-xs text-[#9AA3B5] tabular-nums">{riskAlerts.length} events</span>
          </div>
          {riskAlerts.length === 0 ? (
            <p className="text-xs text-[#9AA3B5]">No flagged risk events recorded.</p>
          ) : (
            <div className="divide-y divide-white/5 text-xs max-h-64 overflow-y-auto">
              {riskAlerts.map((r) => (
                <div key={String(r.id)} className="flex items-center justify-between gap-2 py-2.5">
                  <div className="min-w-0 space-y-0.5">
                    <div className="font-mono text-[#F1F3F7]">
                      {String(r.risk_level)} (Score {String(r.risk_score)})
                    </div>
                    <div className="text-[11px] text-[#9AA3B5] truncate">{String(r.reasons_json)}</div>
                  </div>
                  {r.resolved ? (
                    <span className="font-mono text-[11px] text-emerald-300 shrink-0">RESOLVED</span>
                  ) : (
                    <button
                      type="button"
                      onClick={() => handleResolveRisk(String(r.id))}
                      className="rounded border border-white/15 px-2.5 py-1 text-[11px] text-[#F1F3F7] hover:bg-white/5 shrink-0 cursor-pointer"
                    >
                      Mark Resolved
                    </button>
                  )}
                </div>
              ))}
            </div>
          )}
        </div>
      </div>

      <div className="rounded-lg border border-white/10 bg-[#121620] p-6 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="space-y-1">
            <div className="flex items-center gap-2">
              <ShieldCheck className="h-4 w-4 text-[#D4AF37]" />
              <h3 className="font-display text-base font-semibold text-[#F1F3F7]">
                Immutable Platform Audit Trail
              </h3>
            </div>
            {chainStatus && (
              <div
                className={`font-mono text-[11px] ${
                  chainStatus.valid ? 'text-emerald-300' : 'text-red-300'
                }`}
              >
                {chainStatus.valid
                  ? `Cryptographic SHA-256 Chain Verified · ${chainStatus.verifiedEntries}/${chainStatus.totalEntries} Chained Entries · Zero Tampering Detected`
                  : `INTEGRITY WARNING · Broken hash chain at entry ${chainStatus.brokenEntryId}`}
              </div>
            )}
          </div>
          <button
            type="button"
            onClick={() => downloadAuditCsv('platform-immutable-audit-trail.csv', auditLogs)}
            className="inline-flex items-center gap-1.5 rounded-md border border-[#D4AF37]/40 bg-[#D4AF37]/10 px-3 py-1.5 text-xs font-semibold text-[#D4AF37] hover:bg-[#D4AF37] hover:text-[#0B0D12] cursor-pointer"
          >
            <Download className="h-3.5 w-3.5" />
            Export Audit CSV
          </button>
        </div>

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-4">
          <div className="relative sm:col-span-2">
            <Search className="pointer-events-none absolute left-3 top-2.5 h-3.5 w-3.5 text-[#7E8799]" />
            <input
              placeholder="Search user ID, IP address, nature of change..."
              value={auditQuery}
              onChange={(e) => {
                setAuditQuery(e.target.value);
                void loadFilteredAuditLogs(e.target.value, auditRoleFilter, auditActionFilter);
              }}
              className="w-full rounded-md border border-white/15 bg-[#0B0D12] pl-9 pr-3 py-2 text-xs text-[#F1F3F7]"
            />
          </div>
          <select
            value={auditRoleFilter}
            onChange={(e) => {
              setAuditRoleFilter(e.target.value);
              void loadFilteredAuditLogs(auditQuery, e.target.value, auditActionFilter);
            }}
            className="rounded-md border border-white/15 bg-[#0B0D12] px-3 py-2 text-xs text-[#F1F3F7]"
          >
            <option value="">All Actor Roles</option>
            <option value="SUPER_ADMIN">SUPER_ADMIN</option>
            <option value="ADMIN">ADMIN</option>
            <option value="MERCHANT">MERCHANT</option>
            <option value="BUYER">BUYER</option>
          </select>
          <select
            value={auditActionFilter}
            onChange={(e) => {
              setAuditActionFilter(e.target.value);
              void loadFilteredAuditLogs(auditQuery, auditRoleFilter, e.target.value);
            }}
            className="rounded-md border border-white/15 bg-[#0B0D12] px-3 py-2 text-xs text-[#F1F3F7]"
          >
            <option value="">All Actions</option>
            {Array.from(new Set(auditLogs.map((l) => String(l.action)))).map((act) => (
              <option key={act} value={act}>{act}</option>
            ))}
          </select>
        </div>

        <div className="overflow-x-auto max-h-96 overflow-y-auto">
          <table className="w-full text-left text-xs">
            <thead className="border-b border-white/10 text-[#9AA3B5]">
              <tr>
                <th className="py-2 pr-3">Timestamp</th>
                <th className="py-2 pr-3">User ID / Role</th>
                <th className="py-2 pr-3">IP Address</th>
                <th className="py-2 pr-3">Action</th>
                <th className="py-2 pr-3">Nature of Change</th>
                <th className="py-2">Hash Proof</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-white/5">
              {auditLogs.map((log) => (
                <tr key={String(log.id)}>
                  <td className="py-2 pr-3 font-mono text-[11px] text-[#7E8799] whitespace-nowrap">{String(log.created_at)}</td>
                  <td className="py-2 pr-3 font-mono whitespace-nowrap">
                    <div className="text-[#F1F3F7]">{String(log.actor_role || 'SYSTEM')}</div>
                    <div className="text-[10px] text-[#7E8799]">{String(log.actor_user_id || 'SYSTEM').slice(0, 16)}</div>
                  </td>
                  <td className="py-2 pr-3 font-mono text-[#9AA3B5] whitespace-nowrap">{String(log.ip_address || '—')}</td>
                  <td className="py-2 pr-3 font-mono text-[#D4AF37] whitespace-nowrap">{String(log.action)}</td>
                  <td className="py-2 pr-3 text-[#D1D7E3]">
                    <div>{String(log.nature_of_change || `${log.entity_type}:${log.entity_id}`)}</div>
                    <div className="font-mono text-[10px] text-[#7E8799]">
                      {String(log.entity_type)}:{String(log.entity_id).slice(0, 18)}
                    </div>
                  </td>
                  <td className="py-2 font-mono text-[10px] text-emerald-300 whitespace-nowrap">
                    {log.entry_hash ? `${String(log.entry_hash).slice(0, 12)}...` : '—'}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}
