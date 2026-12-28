import React, { useCallback, useEffect, useState } from 'react';
import { startAuthentication, startRegistration } from '@simplewebauthn/browser';
import {
  Bell,
  CheckCircle2,
  Copy,
  Download,
  Fingerprint,
  KeyRound,
  Link2,
  Lock,
  LogOut,
  MonitorSmartphone,
  QrCode,
  Shield,
  ShieldCheck,
  Sparkles,
  Unlink2,
} from 'lucide-react';
import {
  AlertBanner,
  Button,
  Card,
  ConfirmDialog,
  InputField,
  Modal,
  PageHeader,
  PasswordInput,
  SegmentedTabs,
  SelectField,
  StatusText,
} from '../components/ui';
import { IdleTimeoutPreferenceControl, type IdlePolicy } from '../components/IdleSessionManager';
import {
  apiRequest,
  ApiError,
  asArray,
  setCsrfToken,
  setWebViewSessionToken,
  type AuthUser,
  type PageRoute,
} from '../lib/api';
import { formatUserError, formatWebAuthnBrowserError } from '../lib/errors';
import { formatDateTime, humanizeNetworkMode, humanizeRole } from '../lib/format';
import { usePublicPiConfig } from '../lib/network';
import {
  buildIncompletePaymentHandler,
  detectWebAuthnCapabilities,
  ensurePiSdkInitialized,
  fetchPublicPiConfig,
  flushPendingIncompletePayments,
  getNetworkCopy,
  getWindowPi,
  isPiBrowserEnvironment,
  waitForWindowPi,
  type WebAuthnCapabilities,
} from '../lib/pi-sdk';
import { PrivacyMask } from '../lib/privacy';
import { ThemeToggle } from '../lib/theme';

function downloadRecoveryCodesFile(codes: string[], label: string) {
  const body = [
    'PI TRADE CONNECT — TWO-FACTOR AUTHENTICATION RECOVERY CODES',
    `Account: ${label}`,
    `Generated: ${new Date().toISOString()}`,
    '',
    'Store these single-use recovery codes in a safe place (password manager or offline vault).',
    'Each code can only be used once if you lose access to your authenticator app.',
    '',
    ...codes.map((c, idx) => `${String(idx + 1).padStart(2, '0')}. ${c}`),
    '',
  ].join('\n');

  const blob = new Blob([body], { type: 'text/plain;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = 'pi-trade-connect-recovery-codes.txt';
  a.click();
  URL.revokeObjectURL(url);
}

export function AuthRegisterPage({
  user,
  onAuthChange,
  onNavigate,
  idlePolicy,
  sessionNotice,
  onClearSessionNotice,
  initialTab,
}: {
  user: AuthUser | null;
  onAuthChange: (u: AuthUser | null) => void;
  onNavigate: (page: PageRoute, subTab?: string) => void;
  idlePolicy?: IdlePolicy;
  sessionNotice?: string;
  onClearSessionNotice?: () => void;
  initialTab?: string;
}) {
  const [tab, setTab] = useState<'login' | 'register'>(
    initialTab === 'register' ? 'register' : 'login'
  );
  const [accountType, setAccountType] = useState<'BUYER' | 'MERCHANT'>('BUYER');

  // Registration state
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [fullName, setFullName] = useState('');
  const [businessName, setBusinessName] = useState('');
  const [legalEntityType, setLegalEntityType] = useState<'SOLE_PROPRIETOR' | 'COMPANY'>('COMPANY');
  const [country, setCountry] = useState('US');
  const [websiteUrl, setWebsiteUrl] = useState('');
  const [supportEmail, setSupportEmail] = useState('');
  const [verificationPendingEmail, setVerificationPendingEmail] = useState('');
  const [verificationResendBusy, setVerificationResendBusy] = useState(false);

  // Login state
  const [loginEmail, setLoginEmail] = useState('');
  const [loginPassword, setLoginPassword] = useState('');
  const [loginMfa, setLoginMfa] = useState('');
  const [mfaPromptNeeded, setMfaPromptNeeded] = useState(false);

  // Forgot & Reset Password flow
  const [forgotOpen, setForgotOpen] = useState(false);
  const [forgotEmail, setForgotEmail] = useState('');
  const [forgotBusy, setForgotBusy] = useState(false);
  const [forgotSentMsg, setForgotSentMsg] = useState('');
  const [forgotEmailUnavailable, setForgotEmailUnavailable] = useState(false);
  const [resetTokenInput, setResetTokenInput] = useState('');
  const [resetNewPassword, setResetNewPassword] = useState('');
  const [resetConfirmPassword, setResetConfirmPassword] = useState('');
  const [resetBusy, setResetBusy] = useState(false);

  // Feedback state
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  // Pi & WebAuthn runtime
  const { publicConfig } = usePublicPiConfig();
  const networkCopy = getNetworkCopy(publicConfig?.piNetworkMode);
  const [hasPiBrowser, setHasPiBrowser] = useState(false);
  const [webauthnCaps, setWebauthnCaps] = useState<WebAuthnCapabilities | null>(null);
  const [biometricBusy, setBiometricBusy] = useState(false);
  const [passkeyMfaToken, setPasskeyMfaToken] = useState('');
  const [passkeyMfaCode, setPasskeyMfaCode] = useState('');
  const [piSdkMfaToken, setPiSdkMfaToken] = useState('');
  const [piSdkMfaCode, setPiSdkMfaCode] = useState('');

  // Signed-in account management state
  const [webauthnCreds, setWebauthnCreds] = useState<
    Array<{ id: string; deviceLabel: string; deviceType: string; createdAt: string; lastUsedAt?: string | null }>
  >([]);
  const [deviceLabel, setDeviceLabel] = useState('Primary Biometric Passkey');
  const [sessions, setSessions] = useState<
    Array<{ id: string; ipAddress: string; userAgent: string; createdAt: string; isCurrent: boolean }>
  >([]);
  const [userNotifications, setUserNotifications] = useState<
    Array<{ id: string; category: string; title: string; body: string; is_read: number; created_at: string }>
  >([]);

  // Signed-in Change / Set Password state
  const [pwCurrent, setPwCurrent] = useState('');
  const [pwNew, setPwNew] = useState('');
  const [pwConfirm, setPwConfirm] = useState('');
  const [pwBusy, setPwBusy] = useState(false);

  // Signed-in Buyer/Admin 2FA state
  const [mfaSecret, setMfaSecret] = useState('');
  const [mfaQrUrl, setMfaQrUrl] = useState('');
  const [mfaVerifyCode, setMfaVerifyCode] = useState('');
  const [mfaBusy, setMfaBusy] = useState(false);
  const [newRecoveryCodes, setNewRecoveryCodes] = useState<string[]>([]);
  const [savedRecoveryAck, setSavedRecoveryAck] = useState(false);
  const [codesCopied, setCodesCopied] = useState(false);
  const [regenPassword, setRegenPassword] = useState('');
  const [regenTotpCode, setRegenTotpCode] = useState('');
  const [regenOpen, setRegenOpen] = useState(false);
  const [disableMfaOpen, setDisableMfaOpen] = useState(false);
  const [disableMfaPw, setDisableMfaPw] = useState('');
  const [disableMfaCode, setDisableMfaCode] = useState('');

  // Signed-in Pi Account Linking / Unlinking state
  const [linkStepUpOpen, setLinkStepUpOpen] = useState(false);
  const [linkReauthPw, setLinkReauthPw] = useState('');
  const [linkReauthMfa, setLinkReauthMfa] = useState('');
  const [linkBusy, setLinkBusy] = useState(false);
  const [unlinkModalOpen, setUnlinkModalOpen] = useState(false);
  const [unlinkPw, setUnlinkPw] = useState('');
  const [unlinkMfa, setUnlinkMfa] = useState('');
  const [unlinkBusy, setUnlinkBusy] = useState(false);

  // Confirm Dialog state
  const [confirmState, setConfirmState] = useState<{
    open: boolean;
    title: string;
    message: string;
    confirmLabel?: string;
    danger?: boolean;
    action: () => Promise<void>;
  } | null>(null);
  const [confirmBusy, setConfirmBusy] = useState(false);

  useEffect(() => {
    setHasPiBrowser(isPiBrowserEnvironment());
    void detectWebAuthnCapabilities().then(setWebauthnCaps);
  }, []);

  useEffect(() => {
    if (initialTab === 'register' || initialTab === 'login') {
      setTab(initialTab);
    }
  }, [initialTab]);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const params = new URLSearchParams(window.location.search);
    const hashParams = new URLSearchParams(window.location.hash.replace(/^#/, ''));
    const verificationToken = hashParams.get('verifyEmail') || params.get('verifyEmail');
    const resetToken = hashParams.get('resetPassword') || params.get('resetPassword');
    if (!verificationToken && !resetToken) return;

    window.history.replaceState(null, '', window.location.pathname);
    if (verificationToken) {
      void apiRequest<{ verified: boolean }>('/api/v1/auth/verify-email', {
        method: 'POST',
        body: JSON.stringify({ token: verificationToken }),
      }).then(() => {
        setTab('login');
        setMessage('Your email address has been verified. Sign in to continue.');
      }).catch((err) => {
        setError(formatUserError(err));
      });
    }
    if (resetToken) {
      setResetTokenInput(resetToken);
      setForgotOpen(true);
      setForgotSentMsg('Reset link confirmed. Choose a new password below.');
    }
  }, []);

  const refreshMe = useCallback(async () => {
    const me = await apiRequest<{ user: AuthUser | null; csrfToken?: string }>('/api/v1/auth/me');
    if (me.csrfToken) setCsrfToken(me.csrfToken);
    onAuthChange(me.user);
  }, [onAuthChange]);

  const loadAccountSecurity = useCallback(async () => {
    if (!user) return;
    try {
      const [credsRes, sessRes, notifRes] = await Promise.all([
        apiRequest<{ credentials: typeof webauthnCreds }>('/api/v1/auth/webauthn/credentials'),
        apiRequest<{ sessions: typeof sessions }>('/api/v1/auth/sessions'),
        apiRequest<{ notifications: typeof userNotifications }>('/api/v1/auth/notifications').catch(() => ({
          notifications: [],
        })),
      ]);
      setWebauthnCreds(asArray(credsRes.credentials));
      setSessions(asArray(sessRes.sessions));
      setUserNotifications(asArray(notifRes.notifications));
    } catch {
      // Non-fatal
    }
  }, [user]);

  useEffect(() => {
    void loadAccountSecurity();
  }, [loadAccountSecurity]);

  const handleRegister = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    setMessage('');

    if (password !== confirmPassword) {
      setError('Passwords do not match. Enter the exact same password in both fields.');
      return;
    }

    setBusy(true);
    try {
      const res = await apiRequest<{
        user: AuthUser;
        verificationRequired: boolean;
        verificationEmailSent?: boolean;
        csrfToken?: string;
        webviewSessionToken?: string;
      }>('/api/v1/auth/register', {
        method: 'POST',
        body: JSON.stringify({
          email,
          password,
          confirmPassword,
          fullName,
          accountType,
          businessName: accountType === 'MERCHANT' ? businessName : undefined,
          legalEntityType: accountType === 'MERCHANT' ? legalEntityType : undefined,
          country: accountType === 'MERCHANT' ? country : undefined,
          websiteUrl: accountType === 'MERCHANT' ? websiteUrl : undefined,
          supportEmail: accountType === 'MERCHANT' ? supportEmail : undefined,
        }),
      });
      if (!res.verificationRequired && res.csrfToken) {
        if (res.webviewSessionToken) setWebViewSessionToken(res.webviewSessionToken);
        setCsrfToken(res.csrfToken);
        onAuthChange(res.user);
        setVerificationPendingEmail('');
        setMessage('Account created successfully.');
        if (res.user.role === 'MERCHANT') onNavigate('merchant-dashboard');
        else onNavigate('listings');
        return;
      }
      setVerificationPendingEmail(email.trim().toLowerCase());
      setLoginEmail(email.trim());
      setTab('login');
      setPassword('');
      setConfirmPassword('');
      setMessage(
        res.verificationEmailSent
          ? 'Account created. Check your inbox and verify your email before signing in.'
          : 'Account created, but the verification email could not be sent. Use Resend verification below when email delivery is available.'
      );
    } catch (err) {
      setError(formatUserError(err));
    } finally {
      setBusy(false);
    }
  };

  const handleLogin = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    setMessage('');
    setBusy(true);
    try {
      const cleaned = loginMfa.trim();
      const digitsOnly = cleaned.replace(/\s+/g, '');
      const isSixDigits = /^\d{6}$/.test(digitsOnly);
      const res = await apiRequest<{
        user: AuthUser;
        csrfToken: string;
        webviewSessionToken?: string;
      }>(
        '/api/v1/auth/login',
        {
          method: 'POST',
          body: JSON.stringify({
            email: loginEmail,
            password: loginPassword,
            mfaCode: cleaned && isSixDigits ? digitsOnly : undefined,
            recoveryCode: cleaned && !isSixDigits ? cleaned : undefined,
          }),
        }
      );
      if (res.webviewSessionToken) setWebViewSessionToken(res.webviewSessionToken);
      setCsrfToken(res.csrfToken);
      onAuthChange(res.user);
      setMfaPromptNeeded(false);
      setMessage(`Welcome back, ${res.user.fullName}.`);
      if (res.user.role === 'ADMIN' || res.user.role === 'SUPER_ADMIN') {
        onNavigate('admin');
      } else if (res.user.role === 'MERCHANT') {
        onNavigate('merchant-dashboard');
      } else {
        onNavigate('listings');
      }
    } catch (err) {
      const isMfaChallenge =
        err instanceof ApiError &&
        ['MFA_CODE_REQUIRED', 'MFA_REQUIRED'].includes(err.code || '');
      if (
        err instanceof ApiError &&
        ['MFA_CODE_REQUIRED', 'MFA_REQUIRED', 'MFA_CODE_REPLAYED', 'INVALID_MFA_CODE', 'INVALID_RECOVERY_CODE'].includes(
          err.code || ''
        )
      ) {
        setMfaPromptNeeded(true);
      }
      if (err instanceof ApiError && err.code === 'EMAIL_NOT_VERIFIED') {
        setVerificationPendingEmail(loginEmail.trim().toLowerCase());
      }
      // An MFA challenge is the expected second sign-in step, not an error.
      if (isMfaChallenge) {
        setError('');
        setLoginMfa('');
      } else {
        setError(formatUserError(err));
      }
    } finally {
      setBusy(false);
    }
  };

  const handleResendVerification = async () => {
    const targetEmail = (verificationPendingEmail || loginEmail || email).trim().toLowerCase();
    if (!targetEmail) {
      setError('Enter your email address first.');
      return;
    }
    setError('');
    setVerificationResendBusy(true);
    try {
      const res = await apiRequest<{ requested: boolean; message: string }>('/api/v1/auth/resend-verification', {
        method: 'POST',
        body: JSON.stringify({ email: targetEmail }),
      });
      setVerificationPendingEmail(targetEmail);
      setMessage(res.message);
    } catch (err) {
      setError(formatUserError(err));
    } finally {
      setVerificationResendBusy(false);
    }
  };

  const handleForgotPassword = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    setForgotSentMsg('');
    setForgotEmailUnavailable(false);
    setForgotBusy(true);
    try {
      const res = await apiRequest<{
        requested: boolean;
        message: string;
        emailDeliveryConfigured?: boolean;
      }>('/api/v1/auth/forgot-password', {
        method: 'POST',
        body: JSON.stringify({ email: forgotEmail.trim() }),
      });
      if (res.emailDeliveryConfigured === false) {
        setForgotEmailUnavailable(true);
        setForgotSentMsg(
          'Outbound password-reset email delivery is currently unavailable on this server (no email was sent). Use a recovery code, passkey, or contact administrator support if you do not have your reset token.'
        );
      } else {
        setForgotSentMsg(res.message);
      }
    } catch (err) {
      setError(formatUserError(err));
    } finally {
      setForgotBusy(false);
    }
  };

  const handleResetPassword = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    setMessage('');
    if (resetNewPassword !== resetConfirmPassword) {
      setError('New password and confirmation do not match.');
      return;
    }
    setResetBusy(true);
    try {
      const res = await apiRequest<{ reset: boolean; message: string }>(
        '/api/v1/auth/reset-password',
        {
          method: 'POST',
          body: JSON.stringify({
            token: resetTokenInput.trim(),
            newPassword: resetNewPassword,
            confirmPassword: resetConfirmPassword,
          }),
        }
      );
      setMessage(res.message || 'Password updated. Sign in with your new password.');
      setForgotOpen(false);
      setResetTokenInput('');
      setResetNewPassword('');
      setResetConfirmPassword('');
      if (forgotEmail.trim()) {
        setLoginEmail(forgotEmail.trim());
      }
    } catch (err) {
      setError(formatUserError(err));
    } finally {
      setResetBusy(false);
    }
  };

  const handlePiOAuthRedirect = async (
    mode: 'signin' | 'link' = 'signin',
    stepUp?: { reauthPassword?: string; mfaCode?: string }
  ) => {
    setError('');
    setMessage('');
    if (mode === 'link' && !stepUp) {
      setLinkStepUpOpen(true);
      return;
    }
    try {
      const cfg = publicConfig ?? (await fetchPublicPiConfig());

      // ONLY inside the Pi Browser WebView, authenticate natively via Pi.authenticate and create a real session.
      // Standard browsers (Chrome, Safari, Edge, Firefox) must always use Official Pi OAuth redirect even though window.Pi exists.
      if (isPiBrowserEnvironment()) {
        setBusy(true);
        try {
          const pi = getWindowPi() ?? (await waitForWindowPi(6000));
          if (!pi || typeof pi.authenticate !== 'function') {
            throw new Error(
              'Pi Browser SDK did not finish initializing. Please reload this page inside the Pi Browser app.'
            );
          }
          ensurePiSdkInitialized(cfg);
          const authRes = await pi.authenticate(
            ['username', 'wallet_address'],
            buildIncompletePaymentHandler(undefined, { deferUntilAuthenticated: true })
          );
          if (!authRes?.accessToken) {
            throw new Error('Pi Network authentication did not return an access token.');
          }
          if (mode === 'link') {
            await apiRequest('/api/v1/auth/pi-link', {
              method: 'POST',
              body: JSON.stringify({
                accessToken: authRes.accessToken,
                reauthPassword: stepUp?.reauthPassword,
                mfaCode: stepUp?.mfaCode,
              }),
            });
            await refreshMe();
            void flushPendingIncompletePayments();
            setLinkStepUpOpen(false);
            setLinkReauthPw('');
            setLinkReauthMfa('');
            setMessage(`Connected Pi Network identity @${authRes.user?.username || 'pioneer'}.`);
            return;
          }
          const verified = await apiRequest<{
            user: AuthUser;
            csrfToken: string;
            webviewSessionToken?: string;
          }>(
            '/api/v1/auth/pi-sdk-login',
            {
              method: 'POST',
              body: JSON.stringify({ accessToken: authRes.accessToken }),
            }
          );
          if (verified?.user) {
            if (verified.webviewSessionToken) setWebViewSessionToken(verified.webviewSessionToken);
            setCsrfToken(verified.csrfToken);
            onAuthChange(verified.user);
            void flushPendingIncompletePayments();
            if (verified.user.role === 'ADMIN' || verified.user.role === 'SUPER_ADMIN') {
              onNavigate('admin');
            } else if (verified.user.role === 'MERCHANT') {
              onNavigate('merchant-dashboard');
            } else {
              onNavigate('listings');
            }
            return;
          }
        } catch (sdkErr) {
          if (
            mode === 'signin' &&
            sdkErr instanceof ApiError &&
            sdkErr.code === 'MFA_REQUIRED' &&
            typeof sdkErr.payload?.mfaChallengeToken === 'string'
          ) {
            setPiSdkMfaToken(sdkErr.payload.mfaChallengeToken);
            setPiSdkMfaCode('');
            setMessage(
              'Pi Network identity verified. Enter your 6-digit authenticator code or 8-character recovery code to finish signing in.'
            );
            return;
          }
          throw sdkErr;
        } finally {
          setBusy(false);
        }
      }

      const oauthCanStart = Boolean(
        cfg.piOauthConfigured ||
          cfg.piOauthClientId ||
          cfg.piOauthReady ||
          (cfg.piOauthReady === undefined && cfg.sandboxHarnessActive)
      );
      if (!oauthCanStart) {
        throw new Error(
          'Official Pi OAuth client ID is not configured on this server yet. Use Email & Password or Passkey sign-in, or open inside Pi Browser.'
        );
      }

      const startRes = await apiRequest<{
        authorizeUrl: string;
        state: string;
        redirectUri: string;
      }>('/api/v1/auth/pi-oauth/start', {
        method: 'POST',
        body: JSON.stringify({
          mode,
          reauthPassword: stepUp?.reauthPassword || undefined,
          mfaCode: stepUp?.mfaCode || undefined,
        }),
      });
      window.location.assign(startRes.authorizeUrl);
    } catch (err) {
      if (err instanceof ApiError && err.code === 'STEP_UP_VERIFICATION_REQUIRED' && mode === 'link') {
        setLinkStepUpOpen(true);
      }
      setError(formatUserError(err));
    }
  };

  const handleBiometricSignIn = async () => {
    setError('');
    setMessage('');
    if (webauthnCaps && (!webauthnCaps.secureContext || !webauthnCaps.apiAvailable)) {
      setError(webauthnCaps.userGuidance);
      return;
    }

    setBiometricBusy(true);
    try {
      const optRes = await apiRequest<{
        challengeId: string;
        options: Parameters<typeof startAuthentication>[0]['optionsJSON'];
      }>('/api/v1/auth/webauthn/login/options', {
        method: 'POST',
        body: JSON.stringify({ email: loginEmail.trim() || undefined }),
      });

      const assertion = await startAuthentication({ optionsJSON: optRes.options });

      try {
        const verified = await apiRequest<{
          user: AuthUser;
          csrfToken: string;
          webviewSessionToken?: string;
        }>(
          '/api/v1/auth/webauthn/login/verify',
          {
            method: 'POST',
            body: JSON.stringify({ challengeId: optRes.challengeId, response: assertion }),
          }
        );
        if (verified.webviewSessionToken) setWebViewSessionToken(verified.webviewSessionToken);
        setCsrfToken(verified.csrfToken);
        onAuthChange(verified.user);
        setMessage('Signed in with biometric passkey.');
        if (verified.user.role === 'ADMIN' || verified.user.role === 'SUPER_ADMIN') {
          onNavigate('admin');
        } else if (verified.user.role === 'MERCHANT') {
          onNavigate('merchant-dashboard');
        } else {
          onNavigate('listings');
        }
      } catch (verifyErr) {
        if (
          verifyErr instanceof ApiError &&
          verifyErr.code === 'MFA_REQUIRED' &&
          typeof verifyErr.payload?.mfaChallengeToken === 'string'
        ) {
          setPasskeyMfaToken(verifyErr.payload.mfaChallengeToken);
          setPasskeyMfaCode('');
          setMessage('Passkey verified. Enter your 6-digit authenticator code or 8-character recovery code to complete sign-in.');
          return;
        }
        throw verifyErr;
      }
    } catch (err) {
      setError(formatWebAuthnBrowserError(err, publicConfig?.appUrl));
    } finally {
      setBiometricBusy(false);
    }
  };

  const handleCompletePasskeyMfa = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    setBiometricBusy(true);
    try {
      const cleaned = passkeyMfaCode.trim();
      const digitsOnly = cleaned.replace(/\s+/g, '');
      const isSixDigits = /^\d{6}$/.test(digitsOnly);
      const verified = await apiRequest<{
        user: AuthUser;
        csrfToken: string;
        webviewSessionToken?: string;
      }>(
        '/api/v1/auth/webauthn/login/verify',
        {
          method: 'POST',
          body: JSON.stringify({
            mfaChallengeToken: passkeyMfaToken,
            mfaCode: isSixDigits ? digitsOnly : undefined,
            recoveryCode: !isSixDigits ? cleaned : undefined,
          }),
        }
      );
      if (verified.webviewSessionToken) setWebViewSessionToken(verified.webviewSessionToken);
      setCsrfToken(verified.csrfToken);
      onAuthChange(verified.user);
      setPasskeyMfaToken('');
      setPasskeyMfaCode('');
      if (verified.user.role === 'ADMIN' || verified.user.role === 'SUPER_ADMIN') {
        onNavigate('admin');
      } else if (verified.user.role === 'MERCHANT') {
        onNavigate('merchant-dashboard');
      } else {
        onNavigate('listings');
      }
    } catch (err) {
      setError(formatUserError(err));
    } finally {
      setBiometricBusy(false);
    }
  };

  const handleCompletePiSdkMfa = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    setBusy(true);
    try {
      const cleaned = piSdkMfaCode.trim();
      const digitsOnly = cleaned.replace(/\s+/g, '');
      const isSixDigits = /^\d{6}$/.test(digitsOnly);
      const verified = await apiRequest<{
        user: AuthUser;
        csrfToken: string;
        webviewSessionToken?: string;
      }>(
        '/api/v1/auth/pi-sdk-login',
        {
          method: 'POST',
          body: JSON.stringify({
            mfaChallengeToken: piSdkMfaToken,
            mfaCode: isSixDigits ? digitsOnly : undefined,
            recoveryCode: !isSixDigits ? cleaned : undefined,
          }),
        }
      );
      if (verified.webviewSessionToken) setWebViewSessionToken(verified.webviewSessionToken);
      setCsrfToken(verified.csrfToken);
      onAuthChange(verified.user);
      void flushPendingIncompletePayments();
      setPiSdkMfaToken('');
      setPiSdkMfaCode('');
      if (verified.user.role === 'ADMIN' || verified.user.role === 'SUPER_ADMIN') {
        onNavigate('admin');
      } else if (verified.user.role === 'MERCHANT') {
        onNavigate('merchant-dashboard');
      } else {
        onNavigate('listings');
      }
    } catch (err) {
      setError(formatUserError(err));
    } finally {
      setBusy(false);
    }
  };

  const handleChangeOrSetPassword = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!user) return;
    setError('');
    setMessage('');

    if (pwNew !== pwConfirm) {
      setError('New password and confirmation do not match.');
      return;
    }

    setPwBusy(true);
    try {
      const res = await apiRequest<{
        changed: boolean;
        passwordSet: boolean;
        revokedOtherSessions: number;
      }>('/api/v1/auth/change-password', {
        method: 'POST',
        body: JSON.stringify({
          currentPassword: user.hasPassword ? pwCurrent : undefined,
          newPassword: pwNew,
          confirmPassword: pwConfirm,
        }),
      });
      setPwCurrent('');
      setPwNew('');
      setPwConfirm('');
      await refreshMe();
      void loadAccountSecurity();
      setMessage(
        res.passwordSet
          ? `Account password set successfully. Signed out ${res.revokedOtherSessions} other session(s).`
          : `Password updated successfully. Signed out ${res.revokedOtherSessions} other session(s).`
      );
    } catch (err) {
      setError(formatUserError(err));
    } finally {
      setPwBusy(false);
    }
  };

  const handleSetupMfa = async () => {
    setError('');
    setMessage('');
    setMfaBusy(true);
    try {
      const res = await apiRequest<{ secret: string; otpauthUrl: string; qrCodeDataUrl: string }>(
        '/api/v1/auth/mfa/setup',
        { method: 'POST', body: JSON.stringify({}), retryOnNetworkError: true }
      );
      setMfaSecret(res.secret);
      setMfaQrUrl(res.qrCodeDataUrl);
      setMfaVerifyCode('');
    } catch (err) {
      setError(formatUserError(err));
    } finally {
      setMfaBusy(false);
    }
  };

  const handleEnableMfa = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    setMessage('');
    setMfaBusy(true);
    try {
      const res = await apiRequest<{
        mfaEnabled: boolean;
        recoveryCodes: string[];
        recoveryCodesRemaining: number;
      }>('/api/v1/auth/mfa/enable', {
        method: 'POST',
        body: JSON.stringify({ code: mfaVerifyCode.replace(/\s+/g, '') }),
      });
      setMfaSecret('');
      setMfaQrUrl('');
      setMfaVerifyCode('');
      setNewRecoveryCodes(asArray<string>(res.recoveryCodes));
      setSavedRecoveryAck(false);
      await refreshMe();
      setMessage('Two-Factor Authentication enabled. Save your 10 single-use recovery codes below.');
    } catch (err) {
      setError(formatUserError(err));
    } finally {
      setMfaBusy(false);
    }
  };

  const handleRegenerateRecoveryCodes = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    setMessage('');
    setMfaBusy(true);
    try {
      const res = await apiRequest<{
        recoveryCodes: string[];
        recoveryCodesRemaining: number;
      }>('/api/v1/auth/mfa/recovery-codes/regenerate', {
        method: 'POST',
        body: JSON.stringify({
          currentPassword: regenPassword || undefined,
          code: regenTotpCode.trim() || undefined,
        }),
      });
      setNewRecoveryCodes(asArray<string>(res.recoveryCodes));
      setSavedRecoveryAck(false);
      setRegenOpen(false);
      setRegenPassword('');
      setRegenTotpCode('');
      await refreshMe();
      setMessage('Generated 10 fresh single-use recovery codes. Earlier recovery codes are now invalid.');
    } catch (err) {
      setError(formatUserError(err));
    } finally {
      setMfaBusy(false);
    }
  };

  const handleDisableMfa = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    setMessage('');
    setMfaBusy(true);
    try {
      const cleaned = disableMfaCode.trim();
      const isSixDigits = /^\d{6}$/.test(cleaned);
      await apiRequest('/api/v1/auth/mfa/disable', {
        method: 'POST',
        body: JSON.stringify({
          currentPassword: user?.hasPassword ? disableMfaPw : undefined,
          code: cleaned && isSixDigits ? cleaned : undefined,
          recoveryCode: cleaned && !isSixDigits ? cleaned : undefined,
        }),
      });
      setDisableMfaOpen(false);
      setDisableMfaPw('');
      setDisableMfaCode('');
      setNewRecoveryCodes([]);
      await refreshMe();
      setMessage('Two-Factor Authentication has been disabled on your account.');
    } catch (err) {
      setError(formatUserError(err));
    } finally {
      setMfaBusy(false);
    }
  };

  const handleUnlinkPi = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    setMessage('');
    setUnlinkBusy(true);
    try {
      const cleanedMfa = unlinkMfa.trim();
      const digitsOnly = cleanedMfa.replace(/\s+/g, '');
      const isSixDigits = /^\d{6}$/.test(digitsOnly);
      await apiRequest('/api/v1/auth/pi-unlink', {
        method: 'POST',
        body: JSON.stringify({
          currentPassword: unlinkPw || undefined,
          mfaCode: cleanedMfa && isSixDigits ? digitsOnly : undefined,
          recoveryCode: cleanedMfa && !isSixDigits ? cleanedMfa : undefined,
        }),
      });
      setUnlinkModalOpen(false);
      setUnlinkPw('');
      setUnlinkMfa('');
      await refreshMe();
      setMessage('Pi Network identity unlinked from this account.');
    } catch (err) {
      setError(formatUserError(err));
    } finally {
      setUnlinkBusy(false);
    }
  };

  const handleEnrollWebAuthn = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    setMessage('');
    if (webauthnCaps && (!webauthnCaps.secureContext || !webauthnCaps.apiAvailable)) {
      setError(webauthnCaps.userGuidance);
      return;
    }

    setBiometricBusy(true);
    try {
      const optRes = await apiRequest<{
        challengeId: string;
        options: Parameters<typeof startRegistration>[0]['optionsJSON'];
      }>('/api/v1/auth/webauthn/register/options', { method: 'POST' });

      const attestation = await startRegistration({ optionsJSON: optRes.options });
      await apiRequest('/api/v1/auth/webauthn/register/verify', {
        method: 'POST',
        body: JSON.stringify({
          challengeId: optRes.challengeId,
          deviceLabel,
          response: attestation,
        }),
      });
      setMessage('Biometric passkey saved to your account.');
      await loadAccountSecurity();
    } catch (err) {
      setError(formatWebAuthnBrowserError(err));
    } finally {
      setBiometricBusy(false);
    }
  };

  const handleDeleteCredential = async (id: string) => {
    setError('');
    try {
      await apiRequest(`/api/v1/auth/webauthn/credentials/${encodeURIComponent(id)}`, {
        method: 'DELETE',
      });
      setMessage('Biometric passkey removed.');
      await loadAccountSecurity();
    } catch (err) {
      setError(formatUserError(err));
    }
  };

  const handleRevokeSession = async (sessionId: string) => {
    setError('');
    try {
      const res = await apiRequest<{ revokedCurrent: boolean }>(
        `/api/v1/auth/sessions/${encodeURIComponent(sessionId)}`,
        { method: 'DELETE' }
      );
      if (res.revokedCurrent) {
        setCsrfToken('');
        onAuthChange(null);
      } else {
        await loadAccountSecurity();
        setMessage('Session signed out.');
      }
    } catch (err) {
      setError(formatUserError(err));
    }
  };

  const handleLogoutAll = async () => {
    setError('');
    await apiRequest('/api/v1/auth/logout-all', { method: 'POST' }).catch(() => {});
    setCsrfToken('');
    onAuthChange(null);
  };

  const handleMarkUserNotificationRead = async (id: string) => {
    setError('');
    try {
      await apiRequest(`/api/v1/auth/notifications/${encodeURIComponent(id)}/read`, { method: 'POST' });
      await loadAccountSecurity();
    } catch (err) {
      setError(formatUserError(err));
    }
  };

  const handleMarkAllUserNotificationsRead = async () => {
    setError('');
    try {
      await apiRequest('/api/v1/auth/notifications/read-all', { method: 'POST' });
      await loadAccountSecurity();
      setMessage('All account notifications marked as read.');
    } catch (err) {
      setError(formatUserError(err));
    }
  };

  const copyAllRecoveryCodes = async () => {
    if (newRecoveryCodes.length === 0) return;
    try {
      await navigator.clipboard.writeText(newRecoveryCodes.join('\n'));
      setCodesCopied(true);
      setTimeout(() => setCodesCopied(false), 2000);
    } catch {
      // Clipboard fallback not critical
    }
  };

  // SIGNED-IN ACCOUNT SETTINGS VIEW
  if (user) {
    const recoveryCount = user.recoveryCodesRemaining ?? 0;

    return (
      <div className="mx-auto max-w-5xl px-4 sm:px-6 py-10 space-y-6">
        <PageHeader
          eyebrow="Account & Security"
          title={user.fullName}
          subtitle={`${user.email || (user.piUsername ? `Pi Account (@${user.piUsername})` : 'Signed-in Account')} · ${humanizeRole(user.role)}`}
          breadcrumbs={[{ label: 'Home', page: 'home' }, { label: 'Account Settings' }]}
          actions={
            <>
              {user.role === 'MERCHANT' && (
                <Button type="button" size="sm" onClick={() => onNavigate('merchant-dashboard')}>
                  Open Merchant Portal
                </Button>
              )}
              {(user.role === 'ADMIN' || user.role === 'SUPER_ADMIN') && (
                <Button type="button" size="sm" onClick={() => onNavigate('admin')}>
                  Open Admin Console
                </Button>
              )}
              <Button
                type="button"
                variant="danger"
                size="sm"
                onClick={() =>
                  setConfirmState({
                    open: true,
                    title: 'Sign Out All Sessions',
                    message: 'Sign out every browser and device currently signed into this account?',
                    confirmLabel: 'Sign Out All Devices',
                    danger: true,
                    action: handleLogoutAll,
                  })
                }
              >
                <LogOut className="h-3.5 w-3.5" />
                Sign Out All
              </Button>
            </>
          }
        />

        {error && <AlertBanner variant="error" message={error} onDismiss={() => setError('')} />}
        {message && <AlertBanner variant="success" message={message} onDismiss={() => setMessage('')} />}

        {/* Top Security Overview Row */}
        <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
          <div className="rounded-lg border border-subtle bg-surface p-4">
            <div className="text-[11px] font-medium text-ink-muted">Password</div>
            <div className={`mt-1 font-mono text-sm font-semibold ${user.hasPassword ? 'text-good' : 'text-warn'}`}>
              {user.hasPassword ? 'Configured' : 'Not Set'}
            </div>
          </div>
          <div className="rounded-lg border border-subtle bg-surface p-4">
            <div className="text-[11px] font-medium text-ink-muted">Two-Factor Auth</div>
            <div className={`mt-1 font-mono text-sm font-semibold ${user.mfaEnabled ? 'text-good' : 'text-ink-2'}`}>
              {user.mfaEnabled ? `Active · ${recoveryCount}/10 codes` : 'Disabled'}
            </div>
          </div>
          <div className="rounded-lg border border-subtle bg-surface p-4">
            <div className="text-[11px] font-medium text-ink-muted">Passkeys</div>
            <div className="mt-1 font-mono text-sm font-semibold text-ink tabular-nums">
              {webauthnCreds.length} Enrolled
            </div>
          </div>
          <div className="rounded-lg border border-subtle bg-surface p-4">
            <div className="text-[11px] font-medium text-ink-muted">Pi Network</div>
            <div className={`mt-1 font-mono text-sm font-semibold truncate ${user.piUid ? 'text-accent' : 'text-ink-2'}`}>
              {user.piUsername ? `@${user.piUsername}` : user.piUid ? 'Linked' : 'Unlinked'}
            </div>
          </div>
        </div>

        {/* One-time display of freshly generated recovery codes */}
        {newRecoveryCodes.length > 0 && (
          <Card highlight className="space-y-4 border-accent bg-accent-soft/40">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="space-y-0.5">
                <div className="flex items-center gap-2">
                  <ShieldCheck className="h-4 w-4 text-accent" />
                  <h2 className="font-display text-base font-bold text-ink">
                    Save Your 10 Single-Use 2FA Recovery Codes
                  </h2>
                </div>
                <p className="text-xs text-ink-2">
                  For security, these codes are hashed immediately and cannot be displayed again after you leave or dismiss this box.
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <Button type="button" variant="secondary" size="sm" onClick={copyAllRecoveryCodes}>
                  <Copy className="h-3.5 w-3.5" />
                  <span>{codesCopied ? 'Copied!' : 'Copy All'}</span>
                </Button>
                <Button
                  type="button"
                  size="sm"
                  onClick={() =>
                    downloadRecoveryCodesFile(
                      newRecoveryCodes,
                      user.email || (user.piUsername ? `@${user.piUsername}` : user.id)
                    )
                  }
                >
                  <Download className="h-3.5 w-3.5" />
                  <span>Download .txt</span>
                </Button>
              </div>
            </div>

            <div className="grid grid-cols-2 gap-2 sm:grid-cols-5">
              {newRecoveryCodes.map((c) => (
                <div
                  key={c}
                  className="rounded-md border border-strong bg-surface px-3 py-2 text-center font-mono text-xs font-semibold tracking-wider text-ink select-all"
                >
                  {c}
                </div>
              ))}
            </div>

            <label className="flex items-center gap-2.5 text-xs text-ink-2 cursor-pointer">
              <input
                type="checkbox"
                checked={savedRecoveryAck}
                onChange={(e) => setSavedRecoveryAck(e.target.checked)}
                className="h-4 w-4 rounded border-strong accent-[var(--theme-accent-fill)]"
              />
              <span>I have copied or downloaded these recovery codes to a safe location.</span>
            </label>

            {savedRecoveryAck && (
              <div>
                <Button
                  type="button"
                  variant="secondary"
                  size="sm"
                  onClick={() => setNewRecoveryCodes([])}
                >
                  Done — Hide Recovery Codes
                </Button>
              </div>
            )}
          </Card>
        )}

        <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
          {/* Password Management Card */}
          <Card className="space-y-4">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <Lock className="h-4 w-4 text-accent shrink-0" />
                <h2 className="font-display text-base font-semibold text-ink">
                  {user.hasPassword ? 'Update Account Password' : 'Set an Account Password'}
                </h2>
              </div>
              <StatusText tone={user.hasPassword ? 'good' : 'warn'}>
                {user.hasPassword ? 'ACTIVE' : 'NOT SET'}
              </StatusText>
            </div>
            <p className="text-xs text-ink-2 leading-relaxed">
              {user.hasPassword
                ? 'Changing your password immediately signs out all other browsers and devices.'
                : 'Your account currently signs in with Pi Network only. Add a password so you always have a fallback login or can manage passkeys and Pi linking.'}
            </p>
            <form onSubmit={handleChangeOrSetPassword} className="space-y-3">
              {user.hasPassword && (
                <PasswordInput
                  label="Current Password"
                  required
                  autoComplete="current-password"
                  value={pwCurrent}
                  onChange={(e) => setPwCurrent(e.target.value)}
                />
              )}
              <PasswordInput
                label="New Password"
                required
                minLength={8}
                autoComplete="new-password"
                hint="At least 8 characters with uppercase, lowercase, and a number."
                value={pwNew}
                onChange={(e) => setPwNew(e.target.value)}
              />
              <PasswordInput
                label="Confirm New Password"
                required
                minLength={8}
                autoComplete="new-password"
                value={pwConfirm}
                onChange={(e) => setPwConfirm(e.target.value)}
                error={
                  pwConfirm && pwConfirm !== pwNew ? 'Passwords do not match.' : undefined
                }
              />
              <Button type="submit" disabled={pwBusy || (Boolean(pwConfirm) && pwConfirm !== pwNew)}>
                {pwBusy
                  ? 'Saving...'
                  : user.hasPassword
                    ? 'Update Password'
                    : 'Set Account Password'}
              </Button>
            </form>
          </Card>

          {/* Two-Factor Authentication Card */}
          <Card className="space-y-4">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <Shield className="h-4 w-4 text-accent shrink-0" />
                <h2 className="font-display text-base font-semibold text-ink">
                  Two-Factor Authentication (2FA)
                </h2>
              </div>
              <StatusText tone={user.mfaEnabled ? 'good' : 'neutral'}>
                {user.mfaEnabled ? 'ENABLED' : 'OFF'}
              </StatusText>
            </div>

            {user.role === 'MERCHANT' ? (
              <div className="space-y-3 text-xs text-ink-2">
                <p>
                  Merchant accounts enforce mandatory TOTP 2FA with encrypted secret storage and 10 single-use recovery codes.
                </p>
                <Button type="button" variant="secondary" size="sm" onClick={() => onNavigate('merchant-dashboard', 'kyb')}>
                  Manage Merchant 2FA &amp; Recovery Codes
                </Button>
              </div>
            ) : (
              <div className="space-y-4">
                <p className="text-xs text-ink-2 leading-relaxed">
                  Protect sign-ins (including Email, Pi, and Passkey sign-ins) with a 6-digit authenticator app code and 10 single-use backup codes.
                </p>

                {user.mfaEnabled && (
                  <div className="rounded-md border border-good-border bg-good-soft p-3 text-xs flex flex-wrap items-center justify-between gap-2">
                    <span className="font-medium text-good">
                      2FA is active · {recoveryCount} of 10 recovery codes unused
                    </span>
                    <div className="flex items-center gap-2">
                      <Button
                        type="button"
                        variant="secondary"
                        size="sm"
                        onClick={() => {
                          setRegenOpen((v) => !v);
                          setDisableMfaOpen(false);
                        }}
                      >
                        Regenerate Codes
                      </Button>
                      <Button
                        type="button"
                        variant="danger"
                        size="sm"
                        onClick={() => {
                          setDisableMfaOpen((v) => !v);
                          setRegenOpen(false);
                        }}
                      >
                        Disable 2FA
                      </Button>
                    </div>
                  </div>
                )}

                {!mfaSecret && (
                  <Button type="button" variant="secondary" size="sm" disabled={mfaBusy} onClick={handleSetupMfa}>
                    <QrCode className="h-3.5 w-3.5 text-accent" />
                    <span>{user.mfaEnabled ? 'Rotate 2FA Authenticator Secret' : 'Set Up Authenticator 2FA'}</span>
                  </Button>
                )}

                {mfaSecret && (
                  <form onSubmit={handleEnableMfa} className="space-y-3 rounded-md border border-subtle bg-surface-alt p-4">
                    <div className="text-xs font-medium text-ink">
                      1. Scan this QR code in Google Authenticator, 1Password, or Authy:
                    </div>
                    {mfaQrUrl && (
                      <img src={mfaQrUrl} alt="TOTP 2FA QR Code" className="h-36 w-36 rounded bg-white p-1.5 border border-subtle" />
                    )}
                    <div className="font-mono text-[11px] text-accent break-all">Manual Key: {mfaSecret}</div>
                    <div className="flex flex-col gap-2 sm:flex-row sm:items-end">
                      <div className="flex-1">
                        <InputField
                          label="2. Enter 6-Digit Verification Code"
                          required
                          maxLength={6}
                          inputMode="numeric"
                          placeholder="000000"
                          value={mfaVerifyCode}
                          onChange={(e) => setMfaVerifyCode(e.target.value)}
                          className="font-mono"
                        />
                      </div>
                      <Button type="submit" disabled={mfaBusy}>
                        {mfaBusy ? 'Verifying...' : 'Activate 2FA'}
                      </Button>
                      <Button
                        type="button"
                        variant="ghost"
                        onClick={() => {
                          setMfaSecret('');
                          setMfaQrUrl('');
                        }}
                      >
                        Cancel
                      </Button>
                    </div>
                  </form>
                )}

                {user.mfaEnabled && regenOpen && (
                  <form onSubmit={handleRegenerateRecoveryCodes} className="space-y-3 rounded-md border border-subtle bg-surface-alt p-4">
                    <div className="text-xs font-semibold text-ink">Regenerate 10 Single-Use Recovery Codes</div>
                    <p className="text-[11px] text-ink-2">
                      Confirm your {user.hasPassword ? 'current password or ' : ''}current 6-digit authenticator code to invalidate remaining codes and generate a fresh set of 10.
                    </p>
                    {user.hasPassword && (
                      <PasswordInput
                        label="Current Password (or leave blank and enter 6-digit code)"
                        value={regenPassword}
                        onChange={(e) => setRegenPassword(e.target.value)}
                      />
                    )}
                    <InputField
                      label="Current 6-Digit Authenticator Code"
                      maxLength={6}
                      inputMode="numeric"
                      placeholder="123456"
                      value={regenTotpCode}
                      onChange={(e) => setRegenTotpCode(e.target.value)}
                      className="font-mono"
                    />
                    <div className="flex gap-2">
                      <Button type="submit" size="sm" disabled={mfaBusy}>
                        {mfaBusy ? 'Generating...' : 'Generate 10 New Codes'}
                      </Button>
                      <Button type="button" variant="ghost" size="sm" onClick={() => setRegenOpen(false)}>
                        Cancel
                      </Button>
                    </div>
                  </form>
                )}

                {user.mfaEnabled && disableMfaOpen && (
                  <form onSubmit={handleDisableMfa} className="space-y-3 rounded-md border border-bad-border bg-bad-soft p-4">
                    <div className="text-xs font-semibold text-bad">Confirm Disable Two-Factor Authentication</div>
                    {user.hasPassword && (
                      <PasswordInput
                        label="Current Password"
                        required
                        value={disableMfaPw}
                        onChange={(e) => setDisableMfaPw(e.target.value)}
                      />
                    )}
                    <InputField
                      label="6-Digit Authenticator Code or Recovery Code"
                      required
                      maxLength={16}
                      placeholder="123456 or ABCD-EFGH"
                      value={disableMfaCode}
                      onChange={(e) => setDisableMfaCode(e.target.value)}
                      className="font-mono"
                    />
                    <div className="flex gap-2">
                      <Button type="submit" variant="danger" size="sm" disabled={mfaBusy}>
                        {mfaBusy ? 'Disabling...' : 'Confirm Disable 2FA'}
                      </Button>
                      <Button type="button" variant="ghost" size="sm" onClick={() => setDisableMfaOpen(false)}>
                        Cancel
                      </Button>
                    </div>
                  </form>
                )}
              </div>
            )}
          </Card>

          {/* Connected Pi Account Card */}
          <Card className="space-y-4">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <Sparkles className="h-4 w-4 text-accent shrink-0" />
                <h2 className="font-display text-base font-semibold text-ink">Connected Pi Identity</h2>
              </div>
              <StatusText tone={user.piUid ? 'gold' : 'neutral'}>
                {user.piUid ? 'LINKED' : 'NOT LINKED'}
              </StatusText>
            </div>

            {user.piUid ? (
              <div className="space-y-3">
                <div className="rounded-md border border-subtle bg-surface-alt p-3.5 text-xs space-y-1.5">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-ink-muted">Pi Username</span>
                    <span className="font-mono font-semibold text-accent">
                      {user.piUsername ? `@${user.piUsername}` : 'Verified Pioneer'}
                    </span>
                  </div>
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-ink-muted">Pi UID</span>
                    <span className="font-mono text-ink-2 break-all text-right max-w-[220px]">
                      {user.piUid}
                    </span>
                  </div>
                  {user.piWalletAddress && (
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-ink-muted">Wallet Address</span>
                      <span className="font-mono text-ink-2 truncate max-w-[220px]">
                        <PrivacyMask>{user.piWalletAddress}</PrivacyMask>
                      </span>
                    </div>
                  )}
                  {user.piLinkedAt && (
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-ink-muted">Linked On</span>
                      <span className="font-mono text-ink-muted">{formatDateTime(user.piLinkedAt)}</span>
                    </div>
                  )}
                </div>

                <Button
                  type="button"
                  variant="danger"
                  size="sm"
                  disabled={!user.hasPassword && webauthnCreds.length === 0}
                  onClick={() => setUnlinkModalOpen(true)}
                >
                  <Unlink2 className="h-3.5 w-3.5" />
                  <span>Unlink Pi Identity</span>
                </Button>
                {!user.hasPassword && webauthnCreds.length === 0 && (
                  <p className="text-[11px] text-warn">
                    Set an account password or add a biometric passkey before unlinking Pi so you stay able to sign in.
                  </p>
                )}
              </div>
            ) : (
              <div className="space-y-3">
                <p className="text-xs text-ink-2 leading-relaxed">
                  Link your Pi Network Pioneer identity directly to this existing account without creating a duplicate profile.
                </p>
                <Button type="button" variant="secondary" onClick={() => void handlePiOAuthRedirect('link')}>
                  <Link2 className="h-4 w-4 text-accent" />
                  <span>{hasPiBrowser ? 'Verify & Link in Pi Browser' : 'Link Pi Account via Official Pi OAuth'}</span>
                </Button>

                {linkStepUpOpen && (
                  <div className="rounded-md border border-accent/40 bg-accent-soft p-3.5 space-y-3">
                    <div className="text-xs font-semibold text-ink">
                      Fresh Verification Required Before Linking Pi
                    </div>
                    {user.hasPassword && (
                      <PasswordInput
                        label="Confirm Account Password"
                        value={linkReauthPw}
                        onChange={(e) => setLinkReauthPw(e.target.value)}
                      />
                    )}
                    {user.mfaEnabled && (
                      <InputField
                        label="Or 6-Digit Authenticator Code"
                        maxLength={6}
                        inputMode="numeric"
                        value={linkReauthMfa}
                        onChange={(e) => setLinkReauthMfa(e.target.value)}
                        className="font-mono"
                      />
                    )}
                    <div className="flex gap-2">
                      <Button
                        type="button"
                        size="sm"
                        disabled={linkBusy}
                        onClick={() => {
                          setLinkBusy(true);
                          void handlePiOAuthRedirect('link', {
                            reauthPassword: linkReauthPw || undefined,
                            mfaCode: linkReauthMfa || undefined,
                          }).finally(() => setLinkBusy(false));
                        }}
                      >
                        Continue Linking Pi
                      </Button>
                      <Button type="button" variant="ghost" size="sm" onClick={() => setLinkStepUpOpen(false)}>
                        Cancel
                      </Button>
                    </div>
                  </div>
                )}
              </div>
            )}
          </Card>

          {/* Biometric Passkeys */}
          <Card className="space-y-4">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <Fingerprint className="h-4 w-4 text-accent shrink-0" />
                <h2 className="font-display text-base font-semibold text-ink">Biometric Passkeys</h2>
              </div>
              <span className="font-mono text-xs text-ink-muted tabular-nums">
                {webauthnCreds.length} saved
              </span>
            </div>
            <p className="text-xs text-ink-2">
              Use Touch ID, Face ID, or a hardware security key to sign in faster and confirm high-value checkouts.
            </p>

            {webauthnCaps && !webauthnCaps.platformAuthenticatorAvailable && (
              <AlertBanner variant="info" message={webauthnCaps.userGuidance} />
            )}

            <form onSubmit={handleEnrollWebAuthn} className="flex flex-col gap-3 sm:flex-row sm:items-end">
              <div className="flex-1">
                <InputField
                  label="Passkey Label"
                  required
                  minLength={2}
                  value={deviceLabel}
                  onChange={(e) => setDeviceLabel(e.target.value)}
                />
              </div>
              <Button
                type="submit"
                disabled={biometricBusy || Boolean(webauthnCaps && (!webauthnCaps.secureContext || !webauthnCaps.apiAvailable))}
              >
                {biometricBusy ? 'Waiting for Device...' : 'Add Passkey'}
              </Button>
            </form>

            {webauthnCreds.length === 0 ? (
              <p className="text-xs text-ink-muted">No passkeys registered on this account yet.</p>
            ) : (
              <div className="divide-y divide-subtle text-xs">
                {webauthnCreds.map((cred) => (
                  <div key={cred.id} className="flex flex-wrap items-center justify-between gap-2 py-2.5">
                    <div className="min-w-0">
                      <div className="font-medium text-ink">{cred.deviceLabel}</div>
                      <div className="font-mono text-[11px] text-ink-muted">
                        {cred.deviceType} · {formatDateTime(cred.createdAt)}
                      </div>
                    </div>
                    <Button
                      type="button"
                      variant="danger"
                      size="sm"
                      onClick={() =>
                        setConfirmState({
                          open: true,
                          title: 'Remove Biometric Passkey',
                          message: `Remove "${cred.deviceLabel}" from your account?`,
                          confirmLabel: 'Remove Passkey',
                          danger: true,
                          action: () => handleDeleteCredential(cred.id),
                        })
                      }
                    >
                      Remove
                    </Button>
                  </div>
                ))}
              </div>
            )}
          </Card>
        </div>

        {/* Active Sessions + Appearance & Idle Preferences */}
        <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
          <Card className="space-y-4">
            <div className="flex items-center gap-2">
              <MonitorSmartphone className="h-4 w-4 text-accent" />
              <h2 className="font-display text-base font-semibold text-ink">Active Sessions</h2>
            </div>
            <div className="divide-y divide-subtle text-xs">
              {sessions.map((s) => (
                <div key={s.id} className="flex flex-wrap items-center justify-between gap-3 py-2.5">
                  <div className="min-w-0">
                    <div className="font-mono text-ink">
                      {s.ipAddress} {s.isCurrent ? '(This Device)' : ''}
                    </div>
                    <div className="text-[11px] text-ink-muted truncate max-w-xs">{s.userAgent}</div>
                  </div>
                  <Button type="button" variant="ghost" size="sm" onClick={() => handleRevokeSession(s.id)}>
                    Sign Out
                  </Button>
                </div>
              ))}
            </div>
          </Card>

          <div className="space-y-6">
            <Card className="space-y-3">
              <div className="flex items-center justify-between gap-3">
                <div>
                  <h2 className="font-display text-base font-semibold text-ink">Theme Preference</h2>
                  <p className="text-xs text-ink-2">
                    Switch between Light Paper and Dark Obsidian modes across all pages.
                  </p>
                </div>
                <ThemeToggle showLabel />
              </div>
            </Card>
            <IdleTimeoutPreferenceControl
              serverPolicy={idlePolicy ?? { timeoutSeconds: 900, warningSeconds: 60 }}
            />
          </div>
        </div>

        {/* Account Notifications Feed (Buyers, Merchants, and Admins) */}
        <Card className="space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <Bell className="h-4 w-4 text-accent shrink-0" />
              <h2 className="font-display text-base font-semibold text-ink">Account Notifications</h2>
              <span className="font-mono text-xs text-accent tabular-nums">
                ({userNotifications.filter((n) => !n.is_read).length} unread)
              </span>
            </div>
            {userNotifications.some((n) => !n.is_read) && (
              <Button
                type="button"
                variant="secondary"
                size="sm"
                onClick={() => void handleMarkAllUserNotificationsRead()}
              >
                Mark All Read
              </Button>
            )}
          </div>
          {userNotifications.length === 0 ? (
            <p className="text-xs text-ink-muted">
              No notifications yet. Order updates, refund verifications, dispute responses, and invoices will appear here.
            </p>
          ) : (
            <div className="divide-y divide-subtle text-xs">
              {userNotifications.map((n) => (
                <div key={n.id} className="flex flex-wrap items-start justify-between gap-3 py-2.5">
                  <div className="space-y-0.5 min-w-0">
                    <div className={n.is_read ? 'font-medium text-ink-2' : 'font-semibold text-ink'}>
                      {n.title}
                    </div>
                    <div className="text-ink-2">{n.body}</div>
                    <div className="text-[11px] text-ink-muted">
                      {n.category} · {formatDateTime(n.created_at)}
                    </div>
                  </div>
                  {!n.is_read && (
                    <Button
                      type="button"
                      variant="secondary"
                      size="sm"
                      onClick={() => void handleMarkUserNotificationRead(n.id)}
                    >
                      Mark Read
                    </Button>
                  )}
                </div>
              ))}
            </div>
          )}
        </Card>

        {/* Unlink Pi Modal */}
        <Modal
          open={unlinkModalOpen}
          title="Unlink Pi Network Identity"
          eyebrow="Account Recovery Check"
          onClose={() => {
            if (!unlinkBusy) setUnlinkModalOpen(false);
          }}
        >
          <form onSubmit={handleUnlinkPi} className="space-y-4">
            <p className="text-xs leading-relaxed text-ink-2">
              Removing <strong className="text-ink">@{user.piUsername || 'your Pi identity'}</strong> disables Pi Sign-In for this account until re-linked. Confirm your credentials below to proceed.
            </p>
            {user.hasPassword && (
              <PasswordInput
                label="Current Account Password"
                required={!user.mfaEnabled}
                value={unlinkPw}
                onChange={(e) => setUnlinkPw(e.target.value)}
              />
            )}
            {user.mfaEnabled && (
              <InputField
                label="6-Digit Authenticator Code or Recovery Code"
                required={!user.hasPassword}
                maxLength={16}
                placeholder="123456 or ABCD-EFGH"
                value={unlinkMfa}
                onChange={(e) => setUnlinkMfa(e.target.value)}
                className="font-mono"
              />
            )}
            <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end pt-2 border-t border-subtle">
              <Button type="button" variant="secondary" disabled={unlinkBusy} onClick={() => setUnlinkModalOpen(false)}>
                Cancel
              </Button>
              <Button type="submit" variant="danger" disabled={unlinkBusy}>
                {unlinkBusy ? 'Unlinking...' : 'Unlink Pi Account'}
              </Button>
            </div>
          </form>
        </Modal>

        <ConfirmDialog
          open={Boolean(confirmState?.open)}
          title={confirmState?.title || ''}
          message={confirmState?.message || ''}
          confirmLabel={confirmState?.confirmLabel}
          danger={confirmState?.danger}
          busy={confirmBusy}
          onCancel={() => setConfirmState(null)}
          onConfirm={() => {
            if (!confirmState) return;
            setConfirmBusy(true);
            void confirmState.action().finally(() => {
              setConfirmBusy(false);
              setConfirmState(null);
            });
          }}
        />
      </div>
    );
  }

  // SIGNED-OUT SIGN IN / CREATE ACCOUNT VIEW
  return (
    <div className="mx-auto max-w-5xl px-4 sm:px-6 py-10 space-y-6">
      <PageHeader
        eyebrow="Account Access"
        title="Sign In or Create an Account"
        subtitle={networkCopy.marketplaceAccessSubtitle}
        breadcrumbs={[{ label: 'Home', page: 'home' }, { label: 'Sign In' }]}
      />

      {sessionNotice && (
        <AlertBanner
          variant="warning"
          title="Session Timed Out"
          message={sessionNotice}
          onDismiss={onClearSessionNotice}
        />
      )}

      {error && <AlertBanner variant="error" message={error} onDismiss={() => setError('')} />}
      {message && <AlertBanner variant="success" message={message} onDismiss={() => setMessage('')} />}
      {verificationPendingEmail && (
        <Card className="space-y-3">
          <div className="font-display text-sm font-semibold text-ink">Email verification required</div>
          <p className="text-sm text-ink-2">
            Verify {verificationPendingEmail} before signing in. Check your inbox and spam folder.
          </p>
          <Button type="button" variant="secondary" disabled={verificationResendBusy} onClick={() => void handleResendVerification()}>
            {verificationResendBusy ? 'Sending...' : 'Resend verification email'}
          </Button>
        </Card>
      )}

      <SegmentedTabs
        ariaLabel="Authentication mode"
        activeId={tab}
        onChange={(id) => {
          setTab(id as 'login' | 'register');
          setError('');
          setMessage('');
        }}
        tabs={[
          { id: 'login', label: 'Sign In to Existing Account' },
          { id: 'register', label: 'Create New Account' },
        ]}
      />

      {tab === 'login' ? (
        <div className="grid grid-cols-1 gap-6 lg:grid-cols-12">
          <Card className="lg:col-span-7 space-y-5">
            {!forgotOpen ? (
              <>
                <form onSubmit={handleLogin} className="space-y-4">
                  {mfaPromptNeeded ? (
                    <>
                      <div className="space-y-2 rounded-lg border border-accent/30 bg-accent-soft p-4">
                        <h3 className="font-display text-base font-semibold text-ink">Two-Factor Verification</h3>
                        <p className="text-sm text-ink-2">
                          Password accepted. Enter the 6-digit code from your authenticator app, or use one unused recovery code, to finish signing in.
                        </p>
                        <p className="text-xs text-ink-muted">Account: {loginEmail}</p>
                      </div>
                      <InputField
                        label="Authenticator Code or Recovery Code"
                        required
                        maxLength={16}
                        autoComplete="one-time-code"
                        placeholder="Enter your 6-digit MFA code"
                        hint="Use the current code from your authenticator app. Recovery codes can also be used once."
                        value={loginMfa}
                        onChange={(e) => setLoginMfa(e.target.value)}
                        className="font-mono"
                      />
                      <Button type="submit" disabled={busy || !loginMfa.trim()} className="w-full" size="lg">
                        {busy ? 'Verifying...' : 'Verify & Sign In'}
                      </Button>
                      <Button
                        type="button"
                        variant="ghost"
                        className="w-full"
                        disabled={busy}
                        onClick={() => {
                          setMfaPromptNeeded(false);
                          setLoginMfa('');
                          setError('');
                          setMessage('');
                        }}
                      >
                        Back to Email & Password
                      </Button>
                    </>
                  ) : (
                    <>
                      <InputField
                        label="Email Address"
                        required
                        type="email"
                        autoComplete="email"
                        placeholder="you@company.com"
                        value={loginEmail}
                        onChange={(e) => setLoginEmail(e.target.value)}
                      />
                      <div className="space-y-1.5">
                        <PasswordInput
                          label="Password"
                          required
                          autoComplete="current-password"
                          placeholder="Enter your password"
                          value={loginPassword}
                          onChange={(e) => setLoginPassword(e.target.value)}
                        />
                        <div className="flex justify-end">
                          <button
                            type="button"
                            onClick={() => {
                              setForgotOpen(true);
                              setForgotEmail(loginEmail);
                              setError('');
                              setForgotSentMsg('');
                            }}
                            className="text-xs font-medium text-accent hover:underline cursor-pointer"
                          >
                            Forgot password?
                          </button>
                        </div>
                      </div>
                      <Button type="submit" disabled={busy} className="w-full" size="lg">
                        {busy ? 'Signing In...' : 'Continue'}
                      </Button>
                    </>
                  )}
                </form>

                {passkeyMfaToken && (
                  <form
                    onSubmit={handleCompletePasskeyMfa}
                    className="space-y-3 rounded-md border border-accent/40 bg-accent-soft p-4"
                  >
                    <div className="text-xs font-semibold text-ink">
                      Complete Passkey Sign-In (2FA Required)
                    </div>
                    <InputField
                      label="6-Digit Authenticator Code or 8-Char Recovery Code"
                      required
                      maxLength={16}
                      placeholder="123456 or ABCD-EFGH"
                      value={passkeyMfaCode}
                      onChange={(e) => setPasskeyMfaCode(e.target.value)}
                      className="font-mono"
                    />
                    <div className="flex gap-2">
                      <Button type="submit" size="sm" disabled={biometricBusy}>
                        {biometricBusy ? 'Verifying...' : 'Complete Passkey Sign-In'}
                      </Button>
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        onClick={() => {
                          setPasskeyMfaToken('');
                          setPasskeyMfaCode('');
                        }}
                      >
                        Cancel
                      </Button>
                    </div>
                  </form>
                )}

                <div className="border-t border-subtle pt-4 space-y-2.5">
                  <div className="text-xs font-medium text-ink-2">Or sign in faster with a passkey</div>
                  <Button
                    type="button"
                    variant="secondary"
                    disabled={
                      biometricBusy ||
                      Boolean(webauthnCaps && (!webauthnCaps.secureContext || !webauthnCaps.apiAvailable))
                    }
                    onClick={handleBiometricSignIn}
                    className="w-full"
                  >
                    <Fingerprint className="h-4 w-4 text-accent" />
                    <span>{biometricBusy ? 'Waiting for Passkey...' : 'Sign In with Biometric Passkey'}</span>
                  </Button>
                  {webauthnCaps && !webauthnCaps.platformAuthenticatorAvailable && (
                    <p className="text-[11px] leading-relaxed text-ink-muted">{webauthnCaps.userGuidance}</p>
                  )}
                </div>
              </>
            ) : (
              <div className="space-y-5">
                <div className="flex items-center justify-between gap-2 border-b border-subtle pb-3">
                  <div className="flex items-center gap-2">
                    <KeyRound className="h-4 w-4 text-accent" />
                    <h2 className="font-display text-base font-semibold text-ink">Reset Forgotten Password</h2>
                  </div>
                  <button
                    type="button"
                    onClick={() => {
                      setForgotOpen(false);
                      setError('');
                    }}
                    className="text-xs font-medium text-ink-2 hover:text-ink cursor-pointer"
                  >
                    Back to Sign In
                  </button>
                </div>

                <form onSubmit={handleForgotPassword} className="space-y-3">
                  <InputField
                    label="1. Account Email Address"
                    required
                    type="email"
                    placeholder="you@company.com"
                    value={forgotEmail}
                    onChange={(e) => setForgotEmail(e.target.value)}
                  />
                  <Button type="submit" variant="secondary" size="sm" disabled={forgotBusy}>
                    {forgotBusy ? 'Generating Reset Token...' : 'Request Single-Use Reset Token'}
                  </Button>
                </form>

                {forgotSentMsg && (
                  <AlertBanner variant={forgotEmailUnavailable ? 'warning' : 'info'} message={forgotSentMsg} />
                )}

                <form onSubmit={handleResetPassword} className="space-y-3 border-t border-subtle pt-4">
                  <InputField
                    label="2. Reset Token"
                    required
                    placeholder="Paste your single-use reset token"
                    value={resetTokenInput}
                    onChange={(e) => setResetTokenInput(e.target.value)}
                    className="font-mono text-xs"
                  />
                  <PasswordInput
                    label="New Password"
                    required
                    minLength={8}
                    autoComplete="new-password"
                    hint="At least 8 characters with uppercase, lowercase, and a number."
                    value={resetNewPassword}
                    onChange={(e) => setResetNewPassword(e.target.value)}
                  />
                  <PasswordInput
                    label="Confirm New Password"
                    required
                    minLength={8}
                    autoComplete="new-password"
                    value={resetConfirmPassword}
                    onChange={(e) => setResetConfirmPassword(e.target.value)}
                    error={
                      resetConfirmPassword && resetConfirmPassword !== resetNewPassword
                        ? 'Passwords do not match.'
                        : undefined
                    }
                  />
                  <Button
                    type="submit"
                    disabled={
                      resetBusy || (Boolean(resetConfirmPassword) && resetConfirmPassword !== resetNewPassword)
                    }
                  >
                    {resetBusy ? 'Resetting Password...' : 'Set New Password'}
                  </Button>
                </form>
              </div>
            )}
          </Card>

          <Card highlight className="lg:col-span-5 space-y-4">
            <div className="flex items-center gap-2">
              <Sparkles className="h-4 w-4 text-accent" />
              <h2 className="font-display text-base font-semibold text-ink">Continue with Pi Network</h2>
            </div>
            <p className="text-xs leading-relaxed text-ink-2">
              Sign in seamlessly with your verified Pi Network Pioneer identity via Official Pi OAuth{' '}
              <span className="font-mono text-[11px] text-ink-muted">(accounts.pinet.com)</span>. First-time Pi sign-ins provision a Shopper account; Merchants &amp; Admins continue to require email, password, and 2FA.
            </p>
            <div className="rounded-md border border-subtle bg-surface-alt p-3.5 text-xs space-y-1.5">
              <div className="flex items-center justify-between">
                <span className="text-ink-muted">Active Network</span>
                <span className="font-mono font-semibold text-accent">
                  {publicConfig ? humanizeNetworkMode(publicConfig.piNetworkMode) : 'Checking network...'}
                </span>
              </div>
              <div className="flex items-center justify-between">
                <span className="text-ink-muted">Browser Environment</span>
                <span className="font-mono text-ink">
                  {hasPiBrowser ? 'Pi Browser Detected' : 'Standard Web Browser'}
                </span>
              </div>
              <div className="flex items-center justify-between">
                <span className="text-ink-muted">Authorized OAuth Scopes</span>
                <span className="font-mono text-accent">username · wallet_address</span>
              </div>
            </div>
            {!hasPiBrowser &&
              publicConfig &&
              !publicConfig.piOauthConfigured &&
              !publicConfig.piOauthClientId &&
              (publicConfig.piOauthReady === false || !publicConfig.sandboxHarnessActive) && (
                <AlertBanner
                  variant="info"
                  message="Standard browser Pi OAuth is waiting for PI_OAUTH_CLIENT_ID to be set in the Pi Developer Portal. Sign in with Email & Password, Passkey, or open inside Pi Browser."
                />
              )}
            {piSdkMfaToken && (
              <form
                onSubmit={handleCompletePiSdkMfa}
                className="space-y-3 rounded-md border border-accent/40 bg-accent-soft p-4"
              >
                <div className="text-xs font-semibold text-ink">
                  Complete Pi Browser Sign-In (2FA Required)
                </div>
                <InputField
                  label="6-Digit Authenticator Code or 8-Char Recovery Code"
                  required
                  maxLength={16}
                  placeholder="123456 or ABCD-EFGH"
                  value={piSdkMfaCode}
                  onChange={(e) => setPiSdkMfaCode(e.target.value)}
                  className="font-mono"
                />
                <div className="flex gap-2">
                  <Button type="submit" size="sm" disabled={busy}>
                    {busy ? 'Verifying...' : 'Complete Pi Sign-In'}
                  </Button>
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    onClick={() => {
                      setPiSdkMfaToken('');
                      setPiSdkMfaCode('');
                    }}
                  >
                    Cancel
                  </Button>
                </div>
              </form>
            )}
            <Button
              type="button"
              onClick={() => void handlePiOAuthRedirect('signin')}
              disabled={busy}
              className="w-full"
              size="lg"
            >
              {busy
                ? hasPiBrowser
                  ? 'Connecting Pi Browser...'
                  : 'Redirecting to Pi...'
                : hasPiBrowser
                  ? 'Sign In via Pi Browser'
                  : 'Continue with Pi Network'}
            </Button>
            <p className="text-[11px] leading-relaxed text-ink-muted">
              Already registered with Email &amp; Password? Sign in first and use Account Settings &rarr; Connected Pi Identity to link both login methods.
            </p>
          </Card>
        </div>
      ) : (
        <Card className="space-y-6">
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <button
              type="button"
              onClick={() => setAccountType('BUYER')}
              className={`rounded-lg border p-4 text-left transition-colors cursor-pointer ${
                accountType === 'BUYER'
                  ? 'border-accent bg-accent-soft'
                  : 'border-subtle bg-surface-alt hover:border-strong'
              }`}
            >
              <div className="font-display text-sm font-semibold text-ink">Shopper Account (BUYER)</div>
              <div className="mt-1 text-xs text-ink-2">
                {networkCopy.buyerAccountDescription}
              </div>
            </button>
            <button
              type="button"
              onClick={() => setAccountType('MERCHANT')}
              className={`rounded-lg border p-4 text-left transition-colors cursor-pointer ${
                accountType === 'MERCHANT'
                  ? 'border-accent bg-accent-soft'
                  : 'border-subtle bg-surface-alt hover:border-strong'
              }`}
            >
              <div className="font-display text-sm font-semibold text-ink">Merchant Storefront (MERCHANT)</div>
              <div className="mt-1 text-xs text-ink-2">
                Publish products &amp; services, manage KYB, configure API &amp; WooCommerce keys, and protect payouts with mandatory 2FA.
              </div>
            </button>
          </div>

          <form onSubmit={handleRegister} className="space-y-4">
            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
              <InputField
                label="Full Name"
                required
                minLength={2}
                placeholder="Jane Doe"
                value={fullName}
                onChange={(e) => setFullName(e.target.value)}
              />
              <InputField
                label="Email Address"
                required
                type="email"
                autoComplete="email"
                placeholder="jane@business.com"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
              />
              <PasswordInput
                label="Password"
                required
                minLength={8}
                autoComplete="new-password"
                hint="Min 8 chars, including uppercase, lowercase, and a number."
                value={password}
                onChange={(e) => setPassword(e.target.value)}
              />
              <PasswordInput
                label="Confirm Password"
                required
                minLength={8}
                autoComplete="new-password"
                value={confirmPassword}
                onChange={(e) => setConfirmPassword(e.target.value)}
                error={
                  confirmPassword && confirmPassword !== password
                    ? 'Passwords do not match.'
                    : undefined
                }
              />
            </div>

            {accountType === 'MERCHANT' && (
              <div className="border-t border-subtle pt-4 grid grid-cols-1 gap-4 sm:grid-cols-2">
                <InputField
                  label="Business / Storefront Name"
                  required
                  minLength={2}
                  placeholder="Atlas Supply Co."
                  value={businessName}
                  onChange={(e) => setBusinessName(e.target.value)}
                />
                <SelectField
                  label="Legal Entity Structure"
                  value={legalEntityType}
                  onChange={(e) => setLegalEntityType(e.target.value as 'SOLE_PROPRIETOR' | 'COMPANY')}
                >
                  <option value="COMPANY">Registered Company / LLC / Corp</option>
                  <option value="SOLE_PROPRIETOR">Sole Proprietor</option>
                </SelectField>
                <InputField
                  label="Country Code (2-Letter ISO)"
                  required
                  maxLength={2}
                  placeholder="US"
                  value={country}
                  onChange={(e) => setCountry(e.target.value.toUpperCase())}
                />
                <InputField
                  label="Customer Support Email"
                  type="email"
                  placeholder="support@business.com"
                  value={supportEmail}
                  onChange={(e) => setSupportEmail(e.target.value)}
                />
                <div className="sm:col-span-2">
                  <InputField
                    label="Storefront Website URL (Optional)"
                    type="url"
                    placeholder="https://store.example.com"
                    value={websiteUrl}
                    onChange={(e) => setWebsiteUrl(e.target.value)}
                  />
                </div>
              </div>
            )}

            <Button
              type="submit"
              disabled={busy || (Boolean(confirmPassword) && confirmPassword !== password)}
              size="lg"
            >
              {busy
                ? 'Creating Account...'
                : accountType === 'MERCHANT'
                  ? 'Create Merchant Account'
                  : 'Create Shopper Account'}
            </Button>
          </form>
        </Card>
      )}
    </div>
  );
}

export function PiOAuthCallbackPage({
  currentUser,
  onAuthChange,
  onNavigate,
}: {
  currentUser: AuthUser | null;
  onAuthChange: (u: AuthUser | null) => void;
  onNavigate: (page: PageRoute, subTab?: string) => void;
}) {
  const [status, setStatus] = useState<'verifying' | 'mfa' | 'success' | 'error'>('verifying');
  const [errorMsg, setErrorMsg] = useState('');
  const [successMsg, setSuccessMsg] = useState('');
  const [mfaChallengeToken, setMfaChallengeToken] = useState('');
  const [mfaViaSdk, setMfaViaSdk] = useState(false);
  const [mfaInput, setMfaInput] = useState('');
  const [mfaBusy, setMfaBusy] = useState(false);
  const [canRetryInPiBrowser, setCanRetryInPiBrowser] = useState(false);
  const [sdkRetryBusy, setSdkRetryBusy] = useState(false);

  useEffect(() => {
    const hashRaw = typeof window !== 'undefined' ? window.location.hash.replace(/^#/, '') : '';
    const queryRaw = typeof window !== 'undefined' ? window.location.search.replace(/^\?/, '') : '';
    const hashParams = new URLSearchParams(hashRaw);
    const queryParams = new URLSearchParams(queryRaw);

    const accessToken = hashParams.get('access_token') || '';
    const state = hashParams.get('state') || queryParams.get('state') || '';
    const oauthErr = hashParams.get('error') || queryParams.get('error') || '';
    const oauthErrDesc = hashParams.get('error_description') || queryParams.get('error_description') || '';

    // Scrub sensitive token fragments from the browser history URL immediately
    if (typeof window !== 'undefined' && (window.location.hash || window.location.search)) {
      window.history.replaceState(null, '', '/signin/callback');
    }

    if (oauthErr) {
      apiRequest('/api/v1/auth/pi-oauth/callback', {
        method: 'POST',
        body: JSON.stringify({ error: oauthErr, errorDescription: oauthErrDesc, state }),
      }).catch(() => {});
      setStatus('error');
      setErrorMsg(`Pi Network authorization was not completed (${oauthErrDesc || oauthErr}).`);
      return;
    }

    if (!accessToken || !state) {
      setStatus('error');
      setCanRetryInPiBrowser(isPiBrowserEnvironment());
      setErrorMsg('Missing Pi authorization token or security state. Start Pi Sign-In again.');
      return;
    }

    apiRequest<{
      user?: AuthUser | null;
      csrfToken?: string;
      webviewSessionToken?: string;
      linked?: boolean;
      mode?: 'signin' | 'link';
    }>('/api/v1/auth/pi-oauth/callback', {
      method: 'POST',
      body: JSON.stringify({ accessToken, state }),
    })
      .then((res) => {
        if (res.webviewSessionToken) setWebViewSessionToken(res.webviewSessionToken);
        if (res.csrfToken) setCsrfToken(res.csrfToken);
        if (res.user) onAuthChange(res.user);
        setStatus('success');
        if (res.mode === 'link' || res.linked) {
          setSuccessMsg(
            `Pi Network identity${res.user?.piUsername ? ` (@${res.user.piUsername})` : ''} linked to your account.`
          );
          setTimeout(() => onNavigate('register'), 600);
        } else {
          setSuccessMsg(
            `Signed in via Pi Network${res.user?.piUsername ? ` as @${res.user.piUsername}` : ''}.`
          );
          setTimeout(() => {
            const role = res.user?.role || currentUser?.role;
            if (role === 'ADMIN' || role === 'SUPER_ADMIN') onNavigate('admin');
            else if (role === 'MERCHANT') onNavigate('merchant-dashboard');
            else onNavigate('listings');
          }, 600);
        }
      })
      .catch((err) => {
        if (
          err instanceof ApiError &&
          err.code === 'MFA_REQUIRED' &&
          typeof err.payload?.mfaChallengeToken === 'string'
        ) {
          setMfaViaSdk(false);
          setMfaChallengeToken(err.payload.mfaChallengeToken);
          setStatus('mfa');
          return;
        }
        setStatus('error');
        if (err instanceof ApiError && err.code === 'INVALID_OAUTH_STATE' && isPiBrowserEnvironment()) {
          setCanRetryInPiBrowser(true);
          setErrorMsg(
            'Your browser OAuth state cookie was not present inside Pi Browser (expected when Chrome hands off to Pi Browser). Tap "Complete Sign-In Directly in Pi Browser" below to finish signing in.'
          );
          return;
        }
        setErrorMsg(formatUserError(err, 'Pi Sign-In verification failed.'));
      });
  }, [currentUser?.role, onAuthChange, onNavigate]);

  const handleCompleteInPiBrowser = async () => {
    setErrorMsg('');
    setSdkRetryBusy(true);
    try {
      const cfg = await fetchPublicPiConfig();
      await waitForWindowPi(6000);
      const pi = ensurePiSdkInitialized(cfg);
      const authRes = await pi.authenticate(
        ['username', 'wallet_address'],
        buildIncompletePaymentHandler()
      );
      if (!authRes?.accessToken) {
        throw new Error('Pi Browser authentication did not return an access token.');
      }
      const res = await apiRequest<{
        user?: AuthUser;
        csrfToken?: string;
        webviewSessionToken?: string;
      }>(
        '/api/v1/auth/pi-sdk-login',
        {
          method: 'POST',
          body: JSON.stringify({ accessToken: authRes.accessToken }),
        }
      );
      if (res.webviewSessionToken) setWebViewSessionToken(res.webviewSessionToken);
      if (res.csrfToken) setCsrfToken(res.csrfToken);
      if (res.user) onAuthChange(res.user);
      setStatus('success');
      setSuccessMsg(`Signed in via Pi Browser${res.user?.piUsername ? ` as @${res.user.piUsername}` : ''}.`);
      setTimeout(() => {
        const role = res.user?.role || currentUser?.role;
        if (role === 'ADMIN' || role === 'SUPER_ADMIN') onNavigate('admin');
        else if (role === 'MERCHANT') onNavigate('merchant-dashboard');
        else onNavigate('listings');
      }, 500);
    } catch (err) {
      if (
        err instanceof ApiError &&
        err.code === 'MFA_REQUIRED' &&
        typeof err.payload?.mfaChallengeToken === 'string'
      ) {
        setMfaViaSdk(true);
        setMfaChallengeToken(err.payload.mfaChallengeToken);
        setStatus('mfa');
        return;
      }
      setErrorMsg(formatUserError(err, 'Unable to complete direct Pi Browser sign-in.'));
    } finally {
      setSdkRetryBusy(false);
    }
  };

  const handleMfaSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMsg('');
    setMfaBusy(true);
    try {
      const cleaned = mfaInput.trim();
      const digitsOnly = cleaned.replace(/\s+/g, '');
      const isSixDigits = /^\d{6}$/.test(digitsOnly);
      const endpoint = mfaViaSdk ? '/api/v1/auth/pi-sdk-login' : '/api/v1/auth/pi-oauth/callback';
      const res = await apiRequest<{
        user: AuthUser;
        csrfToken: string;
        webviewSessionToken?: string;
      }>(
        endpoint,
        {
          method: 'POST',
          body: JSON.stringify({
            mfaChallengeToken,
            mfaCode: isSixDigits ? digitsOnly : undefined,
            recoveryCode: !isSixDigits ? cleaned : undefined,
          }),
        }
      );
      if (res.webviewSessionToken) setWebViewSessionToken(res.webviewSessionToken);
      setCsrfToken(res.csrfToken);
      onAuthChange(res.user);
      setStatus('success');
      setSuccessMsg(`Signed in via Pi Network as @${res.user.piUsername || 'pioneer'}.`);
      setTimeout(() => onNavigate('listings'), 500);
    } catch (err) {
      setErrorMsg(formatUserError(err));
    } finally {
      setMfaBusy(false);
    }
  };

  return (
    <div className="mx-auto max-w-lg px-4 sm:px-6 py-16">
      <Card className="space-y-5 text-center">
        {status === 'verifying' && (
          <>
            <Sparkles className="mx-auto h-8 w-8 text-accent animate-pulse" />
            <h1 className="font-display text-xl font-bold text-ink">Verifying Pi Network Identity...</h1>
            <p className="text-xs text-ink-2">
              Checking your Pi token directly with the server and validating OAuth CSRF state.
            </p>
          </>
        )}

        {status === 'mfa' && (
          <form onSubmit={handleMfaSubmit} className="space-y-4 text-left">
            <div className="text-center space-y-1">
              <Shield className="mx-auto h-7 w-7 text-accent" />
              <h1 className="font-display text-lg font-bold text-ink">Two-Factor Code Required</h1>
              <p className="text-xs text-ink-2">
                Your Pi Network identity was verified. Enter your 6-digit authenticator code or 8-character recovery code to complete sign-in.
              </p>
            </div>
            {errorMsg && <AlertBanner variant="error" message={errorMsg} onDismiss={() => setErrorMsg('')} />}
            <InputField
              label="Authenticator or Recovery Code"
              required
              maxLength={16}
              placeholder="123456 or ABCD-EFGH"
              value={mfaInput}
              onChange={(e) => setMfaInput(e.target.value)}
              className="font-mono"
            />
            <div className="flex gap-2">
              <Button type="submit" disabled={mfaBusy} className="flex-1">
                {mfaBusy ? 'Verifying...' : 'Complete Pi Sign-In'}
              </Button>
              <Button type="button" variant="secondary" onClick={() => onNavigate('register', 'login')}>
                Cancel
              </Button>
            </div>
          </form>
        )}

        {status === 'success' && (
          <>
            <CheckCircle2 className="mx-auto h-8 w-8 text-good" />
            <h1 className="font-display text-xl font-bold text-ink">Verification Complete</h1>
            <p className="text-xs text-ink-2">{successMsg}</p>
          </>
        )}

        {status === 'error' && (
          <>
            <AlertBanner variant="error" title="Pi Sign-In Could Not Complete" message={errorMsg} />
            <div className="flex flex-wrap justify-center gap-3 pt-2">
              {canRetryInPiBrowser && (
                <Button
                  type="button"
                  disabled={sdkRetryBusy}
                  onClick={() => void handleCompleteInPiBrowser()}
                >
                  {sdkRetryBusy ? 'Connecting Pi Browser...' : 'Complete Sign-In Directly in Pi Browser'}
                </Button>
              )}
              <Button type="button" variant={canRetryInPiBrowser ? 'secondary' : 'primary'} onClick={() => onNavigate('register', 'login')}>
                Back to Sign In
              </Button>
              <Button type="button" variant="secondary" onClick={() => onNavigate('home')}>
                Return Home
              </Button>
            </div>
          </>
        )}
      </Card>
    </div>
  );
}
