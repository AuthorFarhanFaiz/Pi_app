import { useEffect, useState } from 'react';
import {
  CheckCircle2,
  Download,
  KeyRound,
  RefreshCw,
  Search,
  Shield,
  ShieldAlert,
  ShieldCheck,
} from 'lucide-react';
import { PrivacyMask, PrivacyModeToggle } from '../lib/privacy';
import {
  AlertBanner,
  Button,
  Card,
  ConfirmDialog,
  EmptyState,
  InputField,
  LoadingGrid,
  PageHeader,
  PasswordInput,
  SegmentedTabs,
  SelectField,
  StatusText,
} from '../components/ui';
import { apiRequest, asArray, type AuthUser, type PageRoute } from '../lib/api';
import { formatUserError } from '../lib/errors';
import {
  formatDateTime,
  formatInteger,
  formatPi,
  humanizeNetworkMode,
  humanizeRole,
  humanizeStatus,
} from '../lib/format';
import {
  downloadAuditCsv,
  type AuditLogEntry,
  type ChainVerificationResult,
} from '../lib/portal-types';

type AdminTab = 'kyb' | 'disputes' | 'compliance' | 'a2u' | 'users' | 'environment' | 'audit';

interface TestnetA2uStatus {
  piNetworkMode: string;
  mainnetBlocked: boolean;
  testnetA2uEligibilityEnabled: boolean;
  custodialA2uPayoutsEnabled: boolean;
  piApiKeyConfigured: boolean;
  testnetWalletSeedConfigured: boolean;
  testnetA2uExecutorConfigured: boolean;
  nodeSdkRuntimeAvailable: boolean;
  readyForExecution: boolean;
  eligibilityProgress: {
    completedUniquePiUids: number;
    completedUniqueWallets: number;
    targetUniqueWallets: number;
    eligibleForMainnetWalletApplication: boolean;
    totalCompletedPayouts: number;
    totalCompletedStroops: number;
    totalCompletedPi: string;
  };
  payouts: Array<{
    id: string;
    purpose: string;
    recipient_user_id: string;
    recipient_pi_uid: string;
    recipient_pi_username: string | null;
    recipient_wallet_address: string | null;
    amount_stroops: number;
    amountPi: string;
    memo: string;
    pi_a2u_payment_id: string | null;
    txid: string | null;
    to_address: string | null;
    status: string;
    error_code: string | null;
    error_message: string | null;
    retry_count: number;
    created_at: string;
    completed_at: string | null;
  }>;
  verifiedTestnetUsers: Array<{
    id: string;
    fullName: string;
    piUid: string;
    piUsername: string | null;
    piWalletAddress: string | null;
    piLinkedAt: string | null;
    role: string;
    alreadyPaidForEligibility: boolean;
    inFlightPayoutId: string | null;
    eligibleInCurrentMode: boolean;
  }>;
}

interface GovernanceUserRow {
  id: string;
  email: string | null;
  pi_username?: string | null;
  has_password?: number;
  full_name: string;
  role: 'BUYER' | 'MERCHANT' | 'ADMIN' | 'SUPER_ADMIN';
  status: 'ACTIVE' | 'SUSPENDED' | 'LOCKED';
  email_verified: number;
  mfa_enabled: number;
  created_at: string;
  merchant_id: string | null;
  business_name: string | null;
}

interface ConfigDiagnostics {
  overallReady: boolean;
  nodeEnv: string;
  runtime: { architecture: string; cloudflareWorkersNote: string };
  piNetwork: {
    effectiveMode: string;
    piSdkSandboxMode: boolean;
    sandboxHarnessActive: boolean;
    appIdConfigured: boolean;
    appId: string;
    serverApiKeyConfigured: boolean;
    apiBaseUrl: string;
  };
  complianceGates: {
    highValuePaymentsEnabled: boolean;
    custodialA2uPayoutsEnabled: boolean;
    mainnetCommercialReady: boolean;
  };
  errors: string[];
  warnings: string[];
  variables: Array<{
    name: string;
    category: string;
    scope: string;
    requiredInProduction: boolean;
    configured: boolean;
    valid: boolean;
    status: string;
    source: string;
    note: string;
  }>;
}

interface ConnectivityResult {
  reachable: boolean;
  httpStatus?: number;
  apiBaseUrl: string;
  checkedAt: string;
  note?: string;
  error?: string;
}

function statusTone(status: string): 'good' | 'gold' | 'warn' | 'bad' | 'neutral' {
  const s = status.toUpperCase();
  if (['VERIFIED', 'RESOLVED_BUYER', 'RESOLVED_MERCHANT', 'COMPLETED', 'CONFIGURED', 'DERIVED'].includes(s)) {
    return 'good';
  }
  if (['PENDING', 'PENDING_REVIEW', 'UNDER_ADMIN_REVIEW', 'OPEN', 'WARNING'].includes(s)) {
    return 'warn';
  }
  if (['REJECTED', 'SUSPENDED', 'HIGH', 'CRITICAL', 'MISSING', 'INVALID'].includes(s)) {
    return 'bad';
  }
  if (['CLOSED', 'DEFAULT'].includes(s)) {
    return 'neutral';
  }
  return 'gold';
}

export function AdminDashboardPage({
  user,
  onNavigate,
  initialTab,
}: {
  user: AuthUser | null;
  onNavigate: (p: PageRoute, subTab?: string) => void;
  initialTab?: string;
}) {
  const normalizedInitialTab: AdminTab =
    initialTab === 'disputes' ||
    initialTab === 'compliance' ||
    initialTab === 'a2u' ||
    initialTab === 'users' ||
    initialTab === 'environment' ||
    initialTab === 'audit'
      ? initialTab
      : 'kyb';

  const [activeTab, setActiveTab] = useState<AdminTab>(normalizedInitialTab);
  const [data, setData] = useState<Record<string, unknown> | null>(null);
  const [loading, setLoading] = useState(false);
  const [err, setErr] = useState('');
  const [msg, setMsg] = useState('');
  const [disputeNote, setDisputeNote] = useState<Record<string, string>>({});
  const [settingReason, setSettingReason] = useState('Routine compliance governance update');
  const [stepUpMfaCode, setStepUpMfaCode] = useState('');
  const [stepUpPassword, setStepUpPassword] = useState('');
  const [governanceUsers, setGovernanceUsers] = useState<GovernanceUserRow[]>([]);
  const [roleReason, setRoleReason] = useState('Super Admin role governance adjustment');
  const [sessionReview, setSessionReview] = useState<{
    userId: string;
    userLabel: string;
    sessions: Array<{ ip_address: string | null; user_agent: string | null; created_at: string; expires_at: string }>;
  } | null>(null);
  const [sessionReviewLoading, setSessionReviewLoading] = useState(false);
  const [auditLogsState, setAuditLogsState] = useState<AuditLogEntry[]>([]);
  const [chainStatus, setChainStatus] = useState<ChainVerificationResult | null>(null);
  const [auditQuery, setAuditQuery] = useState('');
  const [auditRoleFilter, setAuditRoleFilter] = useState('');
  const [auditActionFilter, setAuditActionFilter] = useState('');
  const [configDiag, setConfigDiag] = useState<ConfigDiagnostics | null>(null);
  const [connectivityResult, setConnectivityResult] = useState<ConnectivityResult | null>(null);
  const [probingPi, setProbingPi] = useState(false);
  const [kybLegacyCount, setKybLegacyCount] = useState<number | null>(null);
  const [kybBackupReference, setKybBackupReference] = useState('');
  const [kybBackfillBusy, setKybBackfillBusy] = useState(false);
  const [a2uStatus, setA2uStatus] = useState<TestnetA2uStatus | null>(null);
  const [a2uRecipientId, setA2uRecipientId] = useState('');
  const [recipientClaimWallet, setRecipientClaimWallet] = useState('');
  const [recipientClaimUrl, setRecipientClaimUrl] = useState('');
  const [recipientClaimBusy, setRecipientClaimBusy] = useState(false);
  const [a2uAmountPi, setA2uAmountPi] = useState('0.1');
  const [a2uMemo, setA2uMemo] = useState('TRADE CONNECT PI Testnet eligibility payout');
  const [a2uBusy, setA2uBusy] = useState(false);
  const [a2uIncompleteList, setA2uIncompleteList] = useState<
    Array<{
      identifier: string;
      user_uid: string;
      amount: number;
      txid: string | null;
      localPayoutId: string | null;
      localStatus: string | null;
    }> | null
  >(null);
  const [confirmState, setConfirmState] = useState<{
    open: boolean;
    title: string;
    message: string;
    confirmLabel: string;
    danger?: boolean;
    action: () => Promise<void>;
  } | null>(null);
  const [confirmBusy, setConfirmBusy] = useState(false);

  const isSuperAdmin = user?.role === 'SUPER_ADMIN';

  const loadOverview = async () => {
    setErr('');
    setLoading(true);
    try {
      const [r, diagRes, usersRes, a2uRes, kybRes] = await Promise.all([
        apiRequest<Record<string, unknown>>('/api/v1/admin/overview'),
        apiRequest<ConfigDiagnostics>('/api/v1/admin/config-status').catch(() => null),
        user?.role === 'SUPER_ADMIN'
          ? apiRequest<{ users?: GovernanceUserRow[] }>('/api/v1/admin/users').catch(() => null)
          : Promise.resolve(null),
        apiRequest<TestnetA2uStatus>('/api/v1/admin/a2u/testnet/status').catch(() => null),
        user?.role === 'SUPER_ADMIN'
          ? apiRequest<{ legacyPlaintextReferences: number }>('/api/v1/admin/kyb/legacy-encryption/status').catch(() => null)
          : Promise.resolve(null),
      ]);
      setData(r);
      if (kybRes) setKybLegacyCount(Number(kybRes.legacyPlaintextReferences || 0));
      setAuditLogsState(asArray<AuditLogEntry>(r.auditLogs));
      if (r.chainVerification && typeof r.chainVerification === 'object') {
        setChainStatus(r.chainVerification as ChainVerificationResult);
      }
      if (diagRes) {
        setConfigDiag(diagRes);
      }
      if (usersRes?.users) {
        setGovernanceUsers(asArray<GovernanceUserRow>(usersRes.users));
      }
      if (a2uRes) {
        setA2uStatus(a2uRes);
        if (!a2uRecipientId) {
          const nextCandidate = a2uRes.verifiedTestnetUsers.find(
            (u) => u.eligibleInCurrentMode && !u.alreadyPaidForEligibility && !u.inFlightPayoutId
          );
          if (nextCandidate) setA2uRecipientId(nextCandidate.id);
        }
      }
    } catch (e) {
      setErr(formatUserError(e, 'Unable to load the administration overview right now.'));
    } finally {
      setLoading(false);
    }
  };

  const handleProbePiApi = async () => {
    setErr('');
    setProbingPi(true);
    try {
      const res = await apiRequest<ConnectivityResult>('/api/v1/admin/pi-connectivity-check', {
        method: 'POST',
      });
      setConnectivityResult(res);
    } catch (e) {
      setErr(formatUserError(e, 'Unable to reach the Pi Network API check endpoint.'));
    } finally {
      setProbingPi(false);
    }
  };

  const loadFilteredAuditLogs = async (
    nextQ = auditQuery,
    nextRole = auditRoleFilter,
    nextAction = auditActionFilter
  ) => {
    try {
      const params = new URLSearchParams();
      if (nextQ.trim()) params.set('q', nextQ.trim());
      if (nextRole) params.set('actorRole', nextRole);
      if (nextAction) params.set('action', nextAction);
      const res = await apiRequest<{
        logs?: AuditLogEntry[];
        chainVerification?: ChainVerificationResult;
      }>(`/api/v1/admin/audit-logs?${params.toString()}`);
      setAuditLogsState(asArray<AuditLogEntry>(res.logs));
      if (res.chainVerification) setChainStatus(res.chainVerification);
    } catch (e) {
      setErr(formatUserError(e));
    }
  };

  useEffect(() => {
    if (user && (user.role === 'ADMIN' || user.role === 'SUPER_ADMIN')) {
      void loadOverview();
    }
  }, [user]);

  useEffect(() => {
    if (
      initialTab === 'kyb' ||
      initialTab === 'disputes' ||
      initialTab === 'compliance' ||
      initialTab === 'a2u' ||
      initialTab === 'users' ||
      initialTab === 'environment' ||
      initialTab === 'audit'
    ) {
      setActiveTab(initialTab);
    }
  }, [initialTab]);

  if (!user || (user.role !== 'ADMIN' && user.role !== 'SUPER_ADMIN')) {
    return (
      <div className="mx-auto max-w-2xl px-4 sm:px-6 py-20 text-center space-y-4">
        <Shield className="mx-auto h-8 w-8 text-ink-muted" />
        <h1 className="font-display text-2xl font-bold text-ink">
          Administrator Access Restricted
        </h1>
        <p className="text-sm text-ink-2">
          Only signed-in administrators or super admins can inspect merchant approvals, disputes,
          risk alerts, and compliance logs.
        </p>
        <Button type="button" onClick={() => onNavigate('register', 'login')}>
          Sign In as Administrator
        </Button>
      </div>
    );
  }

  const overview = (
    data?.overview && typeof data.overview === 'object' ? data.overview : {}
  ) as Record<string, string | number>;
  const merchants = asArray<Record<string, unknown>>(data?.merchants);
  const riskAlerts = asArray<Record<string, unknown>>(data?.riskAlerts);
  const disputes = asArray<Record<string, unknown>>(data?.disputes);
  const syncJobs = asArray<Record<string, unknown>>(data?.syncJobs);
  const returnRequests = asArray<Record<string, unknown>>(data?.returnRequests);
  const auditLogs =
    auditLogsState.length > 0 ? auditLogsState : asArray<AuditLogEntry>(data?.auditLogs);
  const settings = asArray<Record<string, unknown>>(data?.systemSettings);

  const pendingMerchantsCount = merchants.filter(
    (m) => String(m.verification_status || '').toUpperCase() === 'PENDING_REVIEW'
  ).length;
  const openDisputesCount = disputes.filter(
    (d) => !String(d.status || '').startsWith('RESOLVED') && String(d.status || '') !== 'CLOSED'
  ).length;
  const openRiskCount = riskAlerts.filter((r) => !r.resolved).length;

  const handleLegacyKybBackfill = async () => {
    if (!kybBackupReference.trim()) {
      setErr('Enter the verified Cloudflare D1 backup reference before starting the encryption migration.');
      return;
    }
    if (!stepUpMfaCode.trim() && !stepUpPassword) {
      setErr('Enter a fresh Super Admin MFA code or re-enter your password to authorize this migration.');
      return;
    }
    setErr('');
    setMsg('');
    setKybBackfillBusy(true);
    try {
      const result = await apiRequest<{ migrated: number; remaining: number; complete: boolean }>(
        '/api/v1/admin/kyb/legacy-encryption/run',
        {
          method: 'POST',
          body: JSON.stringify({
            reason: 'Encrypt legacy merchant business verification references at rest',
            backupReference: kybBackupReference.trim(),
            limit: 25,
            ...(stepUpMfaCode.trim() ? { mfaCode: stepUpMfaCode.trim() } : {}),
            ...(stepUpPassword ? { reauthPassword: stepUpPassword } : {}),
          }),
        }
      );
      setKybLegacyCount(result.remaining);
      setStepUpMfaCode('');
      setStepUpPassword('');
      setMsg(`Encrypted ${result.migrated} legacy KYB references. ${result.remaining} remaining.`);
      await loadOverview();
    } catch (e) {
      setErr(formatUserError(e));
    } finally {
      setKybBackfillBusy(false);
    }
  };

  const handleReviewMerchant = async (
    id: string,
    decision: 'VERIFIED' | 'REJECTED' | 'SUSPENDED'
  ) => {
    setErr('');
    setMsg('');
    try {
      await apiRequest(`/api/v1/admin/merchants/${id}/review`, {
        method: 'POST',
        body: JSON.stringify({
          decision,
          notes: `Admin ${decision} via Admin Console`,
          ...(stepUpMfaCode.trim() ? { mfaCode: stepUpMfaCode.trim() } : {}),
          ...(stepUpPassword ? { reauthPassword: stepUpPassword } : {}),
        }),
      });
      setStepUpMfaCode('');
      setStepUpPassword('');
      setMsg(`Merchant application updated to ${humanizeStatus(decision)}.`);
      await loadOverview();
    } catch (e) {
      setErr(formatUserError(e));
    }
  };

  const handleResolveDispute = async (
    id: string,
    status: 'UNDER_ADMIN_REVIEW' | 'RESOLVED_BUYER' | 'RESOLVED_MERCHANT' | 'CLOSED'
  ) => {
    const notes = (disputeNote[id] || `Admin updated dispute to ${status}`).trim();
    if (notes.length < 5) {
      setErr('Please enter at least 5 characters of arbitration notes before saving.');
      return;
    }
    setErr('');
    setMsg('');
    try {
      await apiRequest(`/api/v1/admin/disputes/${encodeURIComponent(id)}/resolve`, {
        method: 'POST',
        body: JSON.stringify({ status, resolutionNotes: notes }),
      });
      setMsg(`Dispute ${id} updated to ${humanizeStatus(status)}.`);
      await loadOverview();
    } catch (e) {
      setErr(formatUserError(e));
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
      setMsg(`Risk alert ${id} marked resolved.`);
      await loadOverview();
    } catch (e) {
      setErr(formatUserError(e));
    }
  };

  const handleToggleSetting = async (
    key: string,
    currentValue: string,
    explicitNextValue?: string
  ) => {
    setErr('');
    setMsg('');
    let nextValue = explicitNextValue ?? currentValue;
    if (!explicitNextValue) {
      if (currentValue === 'true' || currentValue === 'false') {
        nextValue = currentValue === 'true' ? 'false' : 'true';
      } else if (key === 'pi_network_mode') {
        nextValue = currentValue === 'testnet_sandbox' ? 'testnet_live' : 'testnet_sandbox';
      } else {
        return;
      }
    }

    try {
      await apiRequest('/api/v1/admin/settings', {
        method: 'PATCH',
        body: JSON.stringify({
          key,
          value: nextValue,
          reason:
            settingReason.trim().length >= 5
              ? settingReason.trim()
              : 'Admin Console governance change',
          ...(stepUpMfaCode.trim() ? { mfaCode: stepUpMfaCode.trim() } : {}),
          ...(stepUpPassword ? { reauthPassword: stepUpPassword } : {}),
        }),
      });
      setStepUpMfaCode('');
      setStepUpPassword('');
      setMsg(`Updated setting "${key}" to "${nextValue}".`);
      await loadOverview();
    } catch (e) {
      setErr(formatUserError(e));
    }
  };

  const handleUpdateUserRole = async (
    targetUser: GovernanceUserRow,
    nextRole: 'BUYER' | 'ADMIN'
  ) => {
    setErr('');
    setMsg('');
    try {
      await apiRequest(`/api/v1/admin/users/${encodeURIComponent(targetUser.id)}/role`, {
        method: 'PATCH',
        body: JSON.stringify({
          role: nextRole,
          reason:
            roleReason.trim().length >= 5
              ? roleReason.trim()
              : `Role changed to ${nextRole} via Super Admin Governance`,
          ...(stepUpMfaCode.trim() ? { mfaCode: stepUpMfaCode.trim() } : {}),
          ...(stepUpPassword ? { reauthPassword: stepUpPassword } : {}),
        }),
      });
      setStepUpMfaCode('');
      setStepUpPassword('');
      const targetLabel = targetUser.email || (targetUser.pi_username ? `@${targetUser.pi_username}` : targetUser.id);
      setMsg(`Updated ${targetLabel} role to ${humanizeRole(nextRole)} and revoked active sessions.`);
      await loadOverview();
    } catch (e) {
      setErr(formatUserError(e));
    }
  };

  const handleReviewUserSessions = async (targetUser: GovernanceUserRow) => {
    setErr('');
    setSessionReviewLoading(true);
    try {
      const res = await apiRequest<{
        user: { id: string; email: string | null; fullName: string };
        sessions: Array<{ ip_address: string | null; user_agent: string | null; created_at: string; expires_at: string }>;
      }>(
        `/api/v1/admin/users/${encodeURIComponent(targetUser.id)}/sessions`,
        {
          method: 'POST',
          body: JSON.stringify({
            ...(stepUpMfaCode.trim() ? { mfaCode: stepUpMfaCode.trim() } : {}),
            ...(stepUpPassword ? { reauthPassword: stepUpPassword } : {}),
          }),
        }
      );
      setSessionReview({
        userId: targetUser.id,
        userLabel: targetUser.email || targetUser.full_name,
        sessions: res.sessions || [],
      });
    } catch (e) {
      setErr(formatUserError(e));
    } finally {
      setStepUpMfaCode('');
      setStepUpPassword('');
      setSessionReviewLoading(false);
    }
  };

  const handleRevokeUserSessions = async (targetUser: GovernanceUserRow) => {
    setErr('');
    setMsg('');
    try {
      const res = await apiRequest<{ sessionsRevoked: number }>(
        `/api/v1/admin/users/${encodeURIComponent(targetUser.id)}/revoke-sessions`,
        {
          method: 'POST',
          body: JSON.stringify({
            reason: roleReason.trim().length >= 5 ? roleReason.trim() : 'Security review: revoke user sessions',
            ...(stepUpMfaCode.trim() ? { mfaCode: stepUpMfaCode.trim() } : {}),
            ...(stepUpPassword ? { reauthPassword: stepUpPassword } : {}),
          }),
        }
      );
      setSessionReview(null);
      setMsg(`Revoked ${res.sessionsRevoked} active session(s) for ${targetUser.email || targetUser.full_name}.`);
      await loadOverview();
    } catch (e) {
      setErr(formatUserError(e));
    } finally {
      setStepUpMfaCode('');
      setStepUpPassword('');
    }
  };

  const handleUpdateUserStatus = async (
    targetUser: GovernanceUserRow,
    nextStatus: 'ACTIVE' | 'SUSPENDED' | 'LOCKED'
  ) => {
    setErr('');
    setMsg('');
    try {
      await apiRequest(`/api/v1/admin/users/${encodeURIComponent(targetUser.id)}/status`, {
        method: 'PATCH',
        body: JSON.stringify({
          status: nextStatus,
          reason: roleReason.trim().length >= 5 ? roleReason.trim() : `Account status changed to ${nextStatus}`,
          ...(stepUpMfaCode.trim() ? { mfaCode: stepUpMfaCode.trim() } : {}),
          ...(stepUpPassword ? { reauthPassword: stepUpPassword } : {}),
        }),
      });
      setMsg(`Updated ${targetUser.email || targetUser.full_name} account status to ${nextStatus}.`);
      await loadOverview();
    } catch (e) {
      setErr(formatUserError(e));
    } finally {
      setStepUpMfaCode('');
      setStepUpPassword('');
    }
  };


  const handleCreateRecipientClaim = async () => {
    setErr('');
    setMsg('');
    setRecipientClaimBusy(true);
    try {
      const result = await apiRequest<{ claimUrl: string; expiresAt: string }>(
        '/api/v1/auth/recipient-claims',
        { method: 'POST', body: JSON.stringify({ expectedWalletAddress: recipientClaimWallet.trim() }) }
      );
      setRecipientClaimUrl(result.claimUrl);
      setMsg('Single-use Pi recipient claim created. Share the link within 30 minutes.');
    } catch (e) {
      setErr(formatUserError(e));
    } finally {
      setRecipientClaimBusy(false);
    }
  };

  const handleExecuteTestnetA2u = async () => {
    setErr('');
    setMsg('');
    setA2uBusy(true);
    try {
      const res = await apiRequest<{
        idempotent?: boolean;
        payout: { id: string; recipient_pi_uid: string; amountPi: string; txid: string | null };
        eligibilityProgress: TestnetA2uStatus['eligibilityProgress'];
      }>('/api/v1/admin/a2u/testnet/payouts', {
        method: 'POST',
        body: JSON.stringify({
          recipientUserId: a2uRecipientId,
          amountPi: a2uAmountPi.trim(),
          memo: a2uMemo.trim(),
          purpose: 'ELIGIBILITY_FIVE_WALLETS',
          ...(stepUpMfaCode.trim() ? { mfaCode: stepUpMfaCode.trim() } : {}),
          ...(stepUpPassword ? { reauthPassword: stepUpPassword } : {}),
        }),
      });
      setStepUpMfaCode('');
      setStepUpPassword('');
      setMsg(
        `Testnet A2U completed (${res.payout.amountPi} Pi to ${res.payout.recipient_pi_uid}). Unique wallets: ${res.eligibilityProgress.completedUniquePiUids}/${res.eligibilityProgress.targetUniqueWallets}.`
      );
      await loadOverview();
    } catch (e) {
      setErr(formatUserError(e));
      await loadOverview().catch(() => null);
    } finally {
      setA2uBusy(false);
    }
  };

  const handleRecoverTestnetA2u = async (payoutId: string) => {
    setErr('');
    setMsg('');
    setA2uBusy(true);
    try {
      const res = await apiRequest<{
        payout: { id: string; status: string; txid: string | null };
      }>(`/api/v1/admin/a2u/testnet/payouts/${encodeURIComponent(payoutId)}/recover`, {
        method: 'POST',
        body: JSON.stringify({
          ...(stepUpMfaCode.trim() ? { mfaCode: stepUpMfaCode.trim() } : {}),
          ...(stepUpPassword ? { reauthPassword: stepUpPassword } : {}),
        }),
      });
      setMsg(`Synced A2U payout ${res.payout.id} -> ${res.payout.status}.`);
      await loadOverview();
    } catch (e) {
      setErr(formatUserError(e));
    } finally {
      setA2uBusy(false);
    }
  };

  const handleCancelTestnetA2u = async (payoutId: string) => {
    setErr('');
    setMsg('');
    setA2uBusy(true);
    try {
      await apiRequest(`/api/v1/admin/a2u/testnet/payouts/${encodeURIComponent(payoutId)}/cancel`, {
        method: 'POST',
        body: JSON.stringify({
          reason: 'Cancelled unsubmitted Testnet A2U payout via Admin Console',
          ...(stepUpMfaCode.trim() ? { mfaCode: stepUpMfaCode.trim() } : {}),
          ...(stepUpPassword ? { reauthPassword: stepUpPassword } : {}),
        }),
      });
      setMsg(`Cancelled unsubmitted A2U payout ${payoutId}.`);
      await loadOverview();
    } catch (e) {
      setErr(formatUserError(e));
    } finally {
      setA2uBusy(false);
    }
  };

  const handleCheckIncompleteA2u = async () => {
    setErr('');
    setMsg('');
    setA2uBusy(true);
    try {
      const res = await apiRequest<{
        incompletePayments: Array<{
          identifier: string;
          user_uid: string;
          amount: number;
          txid: string | null;
          localPayoutId: string | null;
          localStatus: string | null;
        }>;
      }>('/api/v1/admin/a2u/testnet/reconcile-incomplete', { method: 'POST' });
      setA2uIncompleteList(res.incompletePayments || []);
      setMsg(
        `Checked Pi Testnet server A2U payments: ${res.incompletePayments.length} incomplete payment(s) found.`
      );
    } catch (e) {
      setErr(formatUserError(e));
    } finally {
      setA2uBusy(false);
    }
  };

  return (
    <div className="mx-auto max-w-7xl space-y-6 px-4 sm:px-6 py-8 sm:py-12">
      <PageHeader
        eyebrow="Platform Governance & Audit"
        title="Admin Control Panel"
        subtitle="Verify business applications, arbitrate buyer–merchant disputes, audit payment safety settings, and inspect the cryptographic audit trail."
        breadcrumbs={[
          { label: 'Home', page: 'home' },
          { label: 'Admin Console' },
        ]}
        onNavigate={onNavigate}
        actions={
          <div className="flex items-center gap-2">
            <PrivacyModeToggle />
            <Button
              type="button"
              variant="secondary"
              size="sm"
              disabled={loading}
              onClick={() => void loadOverview()}
            >
              <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
              Refresh
            </Button>
          </div>
        }
      />

      {err && (
        <AlertBanner
          variant="error"
          message={err}
          onRetry={loadOverview}
          onDismiss={() => setErr('')}
        />
      )}
      {msg && <AlertBanner variant="success" message={msg} onDismiss={() => setMsg('')} />}

      <div className="grid grid-cols-2 gap-4 md:grid-cols-4">
        <Card>
          <div className="text-xs text-ink-muted">Verified Merchants</div>
          <div className="mt-1 font-mono text-xl font-semibold text-ink tabular-nums">
            {formatInteger(overview.verifiedMerchants ?? 0)} /{' '}
            {formatInteger(overview.totalMerchants ?? 0)}
          </div>
        </Card>
        <Card>
          <div className="text-xs text-ink-muted">Completed Volume</div>
          <div className="mt-1 font-mono text-xl font-semibold text-accent tabular-nums">
            <PrivacyMask>{formatPi(overview.transactionVolumePi ?? 0)}</PrivacyMask>
          </div>
        </Card>
        <Card>
          <div className="text-xs text-ink-muted">Platform Fees Earned</div>
          <div className="mt-1 font-mono text-xl font-semibold text-ink tabular-nums">
            <PrivacyMask>{formatPi(overview.commissionRevenuePi ?? 0)}</PrivacyMask>
          </div>
        </Card>
        <Card>
          <div className="text-xs text-ink-muted">Monthly Recurring Plan Value</div>
          <div className="mt-1 font-mono text-xl font-semibold text-ink tabular-nums">
            <PrivacyMask>${overview.subscriptionMrrUsd ?? '0.00'}</PrivacyMask>
          </div>
        </Card>
      </div>

      <SegmentedTabs
        ariaLabel="Admin governance sections"
        activeId={activeTab}
        onChange={(id) => setActiveTab(id as AdminTab)}
        tabs={[
          {
            id: 'kyb',
            label: 'Merchant Approvals',
            count: pendingMerchantsCount > 0 ? pendingMerchantsCount : merchants.length,
          },
          { id: 'disputes', label: 'Disputes', count: openDisputesCount },
          { id: 'compliance', label: 'Safety & Risk', count: openRiskCount },
          {
            id: 'a2u',
            label: 'Testnet A2U (5-Wallet)',
            count: a2uStatus ? a2uStatus.eligibilityProgress.completedUniquePiUids : undefined,
          },
          ...(isSuperAdmin
            ? [{ id: 'users', label: 'User Governance', count: governanceUsers.length }]
            : []),
          { id: 'environment', label: 'Pi & Env Status' },
          { id: 'audit', label: 'Audit Trail', count: auditLogs.length },
        ]}
      />

      {loading && !data ? (
        <LoadingGrid rows={3} />
      ) : (
        <>
          {activeTab === 'kyb' && (
            <Card className="space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <h2 className="font-display text-lg font-semibold text-ink">
                    Merchant Verification Queue
                  </h2>
                  <p className="text-xs text-ink-2">
                    Approve legitimate businesses or suspend accounts that violate marketplace rules.
                  </p>
                </div>
                <StatusText tone="neutral">
                  {formatInteger(merchants.length)} registered merchants
                </StatusText>
              </div>

              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 rounded-lg border border-subtle bg-surface-alt p-3">
                  <InputField
                    label="Step-Up 6-Digit 2FA Code"
                    placeholder="Fresh authenticator code"
                    value={stepUpMfaCode}
                    onChange={(e) => setStepUpMfaCode(e.target.value)}
                    className="font-mono"
                  />
                  <PasswordInput
                    label="Or Re-enter Account Password"
                    placeholder="Alternative step-up confirmation"
                    value={stepUpPassword}
                    onChange={(e) => setStepUpPassword(e.target.value)}
                  />
                </div>

              {isSuperAdmin && (
                <div className="rounded-lg border border-subtle bg-surface-alt p-3 space-y-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div>
                      <h3 className="text-sm font-semibold text-ink">Legacy KYB Reference Encryption</h3>
                      <p className="text-xs text-ink-2">
                        Encrypts existing business registry references in batches of 25. It does not verify personal identity.
                      </p>
                    </div>
                    <StatusText tone={kybLegacyCount === 0 ? 'good' : 'warn'}>
                      {kybLegacyCount === null ? 'Checking' : `${formatInteger(kybLegacyCount)} plaintext references`}
                    </StatusText>
                  </div>
                  {kybLegacyCount !== null && kybLegacyCount > 0 && (
                    <>
                      <InputField
                        label="D1 Backup Export Reference (backup must already exist)"
                        placeholder="Backup export filename or backup ID"
                        value={kybBackupReference}
                        onChange={(e) => setKybBackupReference(e.target.value)}
                      />
                      <Button type="button" onClick={() => void handleLegacyKybBackfill()} disabled={kybBackfillBusy}>
                        {kybBackfillBusy ? 'Encrypting…' : 'Encrypt Next 25 References'}
                      </Button>
                    </>
                  )}
                </div>
              )}

              {merchants.length === 0 ? (
                <EmptyState
                  title="No merchants registered yet"
                  description="New business signups and verification submissions will appear here for review."
                />
              ) : (
                <>
                  {/* Mobile cards */}
                  <div className="space-y-3 md:hidden">
                    {merchants.map((m) => {
                      const status = String(m.verification_status || '');
                      return (
                        <div
                          key={String(m.id)}
                          className="rounded-lg border border-subtle bg-surface-alt p-4 space-y-3 text-xs"
                        >
                          <div className="flex items-start justify-between gap-2">
                            <div>
                              <div className="font-semibold text-ink">
                                {String(m.business_name)}
                              </div>
                              <div className="text-ink-2">{String(m.country)}</div>
                            </div>
                            <StatusText tone={statusTone(status)}>
                              {humanizeStatus(status)}
                            </StatusText>
                          </div>
                          <div className="font-mono text-[11px] text-ink-muted">
                            Verification reference: {String(m.latest_kyb_doc || 'Not submitted')}
                          </div>
                          <div className="grid grid-cols-3 gap-2 pt-1">
                            <Button
                              type="button"
                              size="sm"
                              onClick={() => handleReviewMerchant(String(m.id), 'VERIFIED')}
                            >
                              Approve
                            </Button>
                            <Button
                              type="button"
                              size="sm"
                              variant="danger"
                              onClick={() =>
                                setConfirmState({
                                  open: true,
                                  title: 'Decline Merchant Verification',
                                  message: `Decline verification for ${String(m.business_name)}?`,
                                  confirmLabel: 'Decline',
                                  danger: true,
                                  action: () => handleReviewMerchant(String(m.id), 'REJECTED'),
                                })
                              }
                            >
                              Decline
                            </Button>
                            <Button
                              type="button"
                              size="sm"
                              variant="secondary"
                              onClick={() =>
                                setConfirmState({
                                  open: true,
                                  title: 'Suspend Merchant Account',
                                  message: `Suspend ${String(m.business_name)}? Storefront checkouts and API keys will pause until reinstated.`,
                                  confirmLabel: 'Suspend',
                                  danger: true,
                                  action: () => handleReviewMerchant(String(m.id), 'SUSPENDED'),
                                })
                              }
                            >
                              Suspend
                            </Button>
                          </div>
                        </div>
                      );
                    })}
                  </div>

                  {/* Desktop table */}
                  <div className="hidden md:block overflow-x-auto">
                    <table className="w-full text-left text-xs">
                      <thead className="border-b border-subtle text-ink-muted">
                        <tr>
                          <th className="py-2.5 pr-4">Business</th>
                          <th className="py-2.5 pr-4">Country</th>
                          <th className="py-2.5 pr-4">Verification Status</th>
                          <th className="py-2.5 pr-4">Verification Reference</th>
                          <th className="py-2.5 text-right">Actions</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-subtle">
                        {merchants.map((m) => {
                          const status = String(m.verification_status || '');
                          return (
                            <tr key={String(m.id)}>
                              <td className="py-3 pr-4 font-medium text-ink">
                                {String(m.business_name)}
                              </td>
                              <td className="py-3 pr-4 text-ink-2">{String(m.country)}</td>
                              <td className="py-3 pr-4">
                                <StatusText tone={statusTone(status)}>
                                  {humanizeStatus(status)}
                                </StatusText>
                              </td>
                              <td className="py-3 pr-4 font-mono text-ink-2">
                                {String(m.latest_kyb_doc || '—')}
                              </td>
                              <td className="py-3 text-right space-x-3 whitespace-nowrap">
                                <button
                                  type="button"
                                  onClick={() => handleReviewMerchant(String(m.id), 'VERIFIED')}
                                  className="text-good hover:underline cursor-pointer font-medium"
                                >
                                  Approve
                                </button>
                                <button
                                  type="button"
                                  onClick={() =>
                                    setConfirmState({
                                      open: true,
                                      title: 'Decline Merchant Verification',
                                      message: `Decline verification for ${String(m.business_name)}?`,
                                      confirmLabel: 'Decline',
                                      danger: true,
                                      action: () =>
                                        handleReviewMerchant(String(m.id), 'REJECTED'),
                                    })
                                  }
                                  className="text-bad hover:underline cursor-pointer font-medium"
                                >
                                  Decline
                                </button>
                                <button
                                  type="button"
                                  onClick={() =>
                                    setConfirmState({
                                      open: true,
                                      title: 'Suspend Merchant Account',
                                      message: `Suspend ${String(m.business_name)}? Storefront checkouts and API keys will pause until reinstated.`,
                                      confirmLabel: 'Suspend Merchant',
                                      danger: true,
                                      action: () =>
                                        handleReviewMerchant(String(m.id), 'SUSPENDED'),
                                    })
                                  }
                                  className="text-warn hover:underline cursor-pointer font-medium"
                                >
                                  Suspend
                                </button>
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                </>
              )}
            </Card>
          )}

          {activeTab === 'disputes' && (
            <Card className="space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <h2 className="font-display text-lg font-semibold text-ink">
                    Buyer &amp; Merchant Dispute Arbitration
                  </h2>
                  <p className="text-xs text-ink-2">
                    Inspect buyer claims and seller responses, record arbitration notes, and issue a
                    final resolution.
                  </p>
                </div>
                <StatusText tone="neutral">{formatInteger(disputes.length)} total disputes</StatusText>
              </div>

              {disputes.length === 0 ? (
                <EmptyState
                  icon={<CheckCircle2 className="h-7 w-7 text-good" />}
                  title="No disputes on record"
                  description="When a shopper opens an order dispute, it appears here for arbitration."
                />
              ) : (
                <div className="divide-y divide-subtle">
                  {disputes.map((d) => {
                    const status = String(d.status || '');
                    const id = String(d.id);
                    return (
                      <div key={id} className="py-4 space-y-3 text-xs">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div className="font-mono text-ink">
                            <PrivacyMask>{String(d.order_reference)}</PrivacyMask> ·{' '}
                            {String(d.business_name)} · {humanizeStatus(d.reason_category)}
                          </div>
                          <StatusText tone={statusTone(status)}>
                            {humanizeStatus(status)}
                          </StatusText>
                        </div>
                        <div className="text-sm text-ink-2 leading-relaxed">
                          {String(d.description)}
                        </div>
                        {Boolean(d.merchant_response) && (
                          <div className="rounded-md border border-good-border bg-good-soft p-3 text-good">
                            <span className="font-semibold">Merchant response:</span>{' '}
                            {String(d.merchant_response)}
                          </div>
                        )}
                        <div className="flex flex-col gap-2 sm:flex-row sm:items-center pt-1">
                          <input
                            aria-label={`Arbitration notes for ${String(d.order_reference)}`}
                            placeholder="Write admin arbitration notes (min 5 characters)..."
                            value={disputeNote[id] || ''}
                            onChange={(e) =>
                              setDisputeNote((prev) => ({
                                ...prev,
                                [id]: e.target.value,
                              }))
                            }
                            className="flex-1 min-h-[44px] rounded-md border border-strong bg-surface-alt px-3 py-2 text-xs text-ink placeholder:text-ink-muted focus:border-accent focus:outline-none"
                          />
                          <div className="flex flex-wrap gap-2">
                            <Button
                              type="button"
                              size="sm"
                              variant="secondary"
                              onClick={() => handleResolveDispute(id, 'UNDER_ADMIN_REVIEW')}
                            >
                              Mark In Review
                            </Button>
                            <Button
                              type="button"
                              size="sm"
                              onClick={() => handleResolveDispute(id, 'RESOLVED_BUYER')}
                            >
                              Favor Buyer
                            </Button>
                            <Button
                              type="button"
                              size="sm"
                              variant="secondary"
                              onClick={() => handleResolveDispute(id, 'RESOLVED_MERCHANT')}
                            >
                              Favor Merchant
                            </Button>
                          </div>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </Card>
          )}

          {activeTab === 'compliance' && (
            <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
              <Card className="space-y-4">
                <div>
                  <h2 className="font-display text-lg font-semibold text-ink">
                    System Safety &amp; Network Controls
                  </h2>
                  <p className="text-xs text-ink-2">
                    Every governance change requires a documented reason and is appended to the
                    immutable audit chain.
                  </p>
                </div>

                <InputField
                  label="Audit Reason for Setting Change"
                  placeholder="Explain why this setting is changing"
                  value={settingReason}
                  onChange={(e) => setSettingReason(e.target.value)}
                />

                {isSuperAdmin ? (
                  <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 rounded-md border border-accent/35 bg-surface-alt p-3">
                    <InputField
                      label="Step-Up 6-Digit 2FA Code"
                      placeholder="Required unless passkey active"
                      value={stepUpMfaCode}
                      onChange={(e) => setStepUpMfaCode(e.target.value)}
                      className="font-mono"
                    />
                    <PasswordInput
                      label="Or Re-enter Account Password"
                      placeholder="Alternative step-up confirmation"
                      value={stepUpPassword}
                      onChange={(e) => setStepUpPassword(e.target.value)}
                    />
                  </div>
                ) : (
                  <AlertBanner
                    variant="warning"
                    message="Only the verified Super Admin account with step-up confirmation can modify system safety and network controls."
                  />
                )}

                <div className="divide-y divide-subtle text-xs">
                  {settings.map((s) => {
                    const k = String(s.key);
                    const v = String(s.value);
                    const toggleable = v === 'true' || v === 'false';
                    return (
                      <div key={k} className="flex items-center justify-between py-3 gap-3">
                        <div className="min-w-0">
                          <div className="font-mono text-ink truncate">{k}</div>
                          {k === 'pi_network_mode' && (
                            <div className="text-[11px] text-ink-muted">
                              {humanizeNetworkMode(v)}
                            </div>
                          )}
                        </div>
                        <div className="flex items-center gap-2 shrink-0">
                          {k === 'pi_network_mode' ? (
                            <select
                              aria-label="Pi network mode"
                              value={v}
                              onChange={(e) => {
                                const targetMode = e.target.value;
                                setConfirmState({
                                  open: true,
                                  title: `Switch Network Mode to ${humanizeNetworkMode(targetMode)}`,
                                  message: `Switch pi_network_mode from "${v}" to "${targetMode}"? Live Testnet and Mainnet modes require valid server PI_API_KEY configuration and turn off sandbox checkout helpers.`,
                                  confirmLabel: `Switch to ${targetMode}`,
                                  danger: targetMode === 'mainnet',
                                  action: () => handleToggleSetting(k, v, targetMode),
                                });
                              }}
                              className="min-h-[38px] rounded-md border border-strong bg-surface-alt px-2.5 py-1.5 font-mono text-xs text-accent focus:border-accent focus:outline-none"
                            >
                              <option value="testnet_sandbox">testnet_sandbox</option>
                              <option value="testnet_live">testnet_live</option>
                              <option value="mainnet">mainnet</option>
                            </select>
                          ) : (
                            <>
                              <StatusText tone={v === 'true' ? 'good' : 'neutral'}>
                                {v === 'true' ? 'Enabled' : v === 'false' ? 'Locked / Off' : v}
                              </StatusText>
                              {toggleable && (
                                <Button
                                  type="button"
                                  size="sm"
                                  variant="secondary"
                                  onClick={() =>
                                    setConfirmState({
                                      open: true,
                                      title: `Change Compliance Control: ${k}`,
                                      message: `Toggle system compliance setting "${k}" from "${v}"? This action is recorded in the immutable SHA-256 admin audit log.`,
                                      confirmLabel: 'Apply Governance Change',
                                      danger: v === 'false',
                                      action: () => handleToggleSetting(k, v),
                                    })
                                  }
                                >
                                  Toggle
                                </Button>
                              )}
                            </>
                          )}
                        </div>
                      </div>
                    );
                  })}
                </div>
              </Card>

              <Card className="space-y-4">
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <ShieldAlert className="h-4 w-4 text-warn" />
                    <h2 className="font-display text-lg font-semibold text-ink">
                      Transaction Risk Alerts
                    </h2>
                  </div>
                  <StatusText tone={openRiskCount > 0 ? 'warn' : 'good'}>
                    {openRiskCount} active alerts
                  </StatusText>
                </div>

                {riskAlerts.length === 0 ? (
                  <EmptyState
                    icon={<ShieldCheck className="h-7 w-7 text-good" />}
                    title="No flagged risk events"
                    description="Automated checks review order velocity, amounts, and account signals in real time."
                  />
                ) : (
                  <div className="divide-y divide-subtle text-xs max-h-96 overflow-y-auto">
                    {riskAlerts.map((r) => (
                      <div key={String(r.id)} className="flex items-center justify-between gap-3 py-3">
                        <div className="min-w-0 space-y-1">
                          <div className="flex items-center gap-2 font-mono text-ink">
                            <StatusText tone={statusTone(String(r.risk_level))}>
                              {humanizeStatus(r.risk_level)}
                            </StatusText>
                            <span className="text-ink-2">Score {String(r.risk_score)}</span>
                          </div>
                          <div className="text-[11px] text-ink-2 break-words">
                            {String(r.reasons_json)}
                          </div>
                        </div>
                        {r.resolved ? (
                          <StatusText tone="good">Resolved</StatusText>
                        ) : (
                          <Button
                            type="button"
                            size="sm"
                            variant="secondary"
                            onClick={() => handleResolveRisk(String(r.id))}
                          >
                            Mark Resolved
                          </Button>
                        )}
                      </div>
                    ))}
                  </div>
                )}
              </Card>

              <Card className="space-y-4">
                <div className="flex items-center justify-between gap-2">
                  <div>
                    <h2 className="font-display text-lg font-semibold text-ink">
                      Merchant Inventory Sync Jobs
                    </h2>
                    <p className="text-xs text-ink-2">
                      Recent external catalog imports, delta syncs, and bounded retry statuses.
                    </p>
                  </div>
                  <StatusText tone="neutral">{formatInteger(syncJobs.length)} recent</StatusText>
                </div>
                {syncJobs.length === 0 ? (
                  <p className="text-xs text-ink-muted">No connector sync jobs recorded yet.</p>
                ) : (
                  <div className="divide-y divide-subtle text-xs max-h-72 overflow-y-auto">
                    {syncJobs.slice(0, 20).map((job) => (
                      <div key={String(job.id)} className="flex flex-wrap items-center justify-between gap-2 py-2.5">
                        <div className="min-w-0">
                          <div className="font-medium text-ink truncate">
                            {String(job.store_name || job.business_name || job.store_id)} · {humanizeStatus(job.sync_type)}
                          </div>
                          <div className="font-mono text-[11px] text-ink-muted">
                            Created {String(job.items_created ?? 0)} · Updated {String(job.items_updated ?? 0)} · Skipped{' '}
                            {String(job.items_skipped ?? 0)} · Failed {String(job.items_failed ?? 0)}
                          </div>
                        </div>
                        <StatusText
                          tone={
                            job.status === 'SUCCEEDED'
                              ? 'good'
                              : job.status === 'FAILED'
                                ? 'bad'
                                : 'warn'
                          }
                        >
                          {humanizeStatus(job.status)}
                        </StatusText>
                      </div>
                    ))}
                  </div>
                )}
              </Card>

              <Card className="space-y-4">
                <div className="flex items-center justify-between gap-2">
                  <div>
                    <h2 className="font-display text-lg font-semibold text-ink">
                      Buyer Return Requests (RMA)
                    </h2>
                    <p className="text-xs text-ink-2">
                      Platform-wide buyer returns and Pi refund linkage state.
                    </p>
                  </div>
                  <StatusText tone="neutral">{formatInteger(returnRequests.length)} recent</StatusText>
                </div>
                {returnRequests.length === 0 ? (
                  <p className="text-xs text-ink-muted">No buyer return requests recorded yet.</p>
                ) : (
                  <div className="divide-y divide-subtle text-xs max-h-72 overflow-y-auto">
                    {returnRequests.slice(0, 20).map((ret) => (
                      <div key={String(ret.id)} className="flex flex-wrap items-center justify-between gap-2 py-2.5">
                        <div className="min-w-0">
                          <div className="font-mono text-ink">
                            <PrivacyMask>{String(ret.order_reference || ret.order_id)}</PrivacyMask> ·{' '}
                            {humanizeStatus(ret.reason_category)}
                          </div>
                          <div className="text-[11px] text-ink-muted truncate">
                            {String(ret.business_name || '')} · {String(ret.description || '')}
                          </div>
                        </div>
                        <StatusText
                          tone={
                            ret.status === 'REJECTED'
                              ? 'bad'
                              : ret.status === 'APPROVED' || ret.status === 'RETURNED' || ret.status === 'REFUND_LINKED'
                                ? 'good'
                                : 'warn'
                          }
                        >
                          {humanizeStatus(ret.status)}
                        </StatusText>
                      </div>
                    ))}
                  </div>
                )}
              </Card>
            </div>
          )}

          {activeTab === 'a2u' && (
            <div className="space-y-6">
              {a2uStatus?.mainnetBlocked ? (
                <AlertBanner
                  variant="warning"
                  message="Mainnet Isolation Active: App-to-User (A2U) Testnet eligibility disbursements are strictly disabled in Mainnet mode."
                />
              ) : null}


              <Card className="space-y-3">
                <div>
                  <h2 className="font-display text-lg font-semibold text-ink">Create One-Time Pi Recipient Claim</h2>
                  <p className="text-xs text-ink-2">
                    Enter the recipient's exact public Pi Testnet wallet address. The recipient must sign in to their own Trade Connect account and authenticate inside Pi Browser. The claim expires in 30 minutes and can be used once.
                  </p>
                </div>
                <InputField
                  label="Expected Pi Testnet Wallet Address"
                  value={recipientClaimWallet}
                  onChange={(e) => setRecipientClaimWallet(e.target.value.toUpperCase())}
                  placeholder="G…"
                  className="font-mono"
                />
                <Button
                  type="button"
                  size="sm"
                  disabled={recipientClaimBusy || !/^G[A-Z2-7]{55}$/.test(recipientClaimWallet.trim())}
                  onClick={() => void handleCreateRecipientClaim()}
                >
                  {recipientClaimBusy ? 'Creating secure claim…' : 'Generate One-Time Claim Link'}
                </Button>
                {recipientClaimUrl && (
                  <div className="space-y-2 rounded-md border border-subtle bg-surface-alt p-3">
                    <p className="text-xs font-semibold text-ink">Recipient claim link</p>
                    <a className="break-all text-xs text-accent underline" href={recipientClaimUrl} target="_blank" rel="noreferrer">{recipientClaimUrl}</a>
                    <Button type="button" size="sm" variant="secondary" onClick={() => void navigator.clipboard?.writeText(recipientClaimUrl)}>
                      Copy Claim Link
                    </Button>
                  </div>
                )}
              </Card>

              <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
                <Card className="space-y-4">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div>
                      <h2 className="font-display text-lg font-semibold text-ink">
                        5-Unique-Wallet Testnet Eligibility Progress
                      </h2>
                      <p className="text-xs text-ink-2">
                        Pi Developer Portal requires 5 completed Testnet A2U transactions to 5 unique verified Testnet Pioneer UIDs before requesting the Mainnet App Wallet.
                      </p>
                    </div>
                    <StatusText
                      tone={
                        a2uStatus?.eligibilityProgress.eligibleForMainnetWalletApplication
                          ? 'good'
                          : 'gold'
                      }
                    >
                      {a2uStatus?.eligibilityProgress.eligibleForMainnetWalletApplication
                        ? '5/5 Eligible'
                        : `${a2uStatus?.eligibilityProgress.completedUniquePiUids ?? 0} / ${a2uStatus?.eligibilityProgress.targetUniqueWallets ?? 5} Wallets`}
                    </StatusText>
                  </div>

                  <div className="space-y-2">
                    <div className="h-2.5 w-full overflow-hidden rounded-full bg-surface-alt border border-subtle">
                      <div
                        className="h-full bg-accent transition-all duration-300"
                        style={{
                          width: `${Math.min(
                            100,
                            Math.round(
                              ((a2uStatus?.eligibilityProgress.completedUniquePiUids ?? 0) /
                                Math.max(
                                  1,
                                  a2uStatus?.eligibilityProgress.targetUniqueWallets ?? 5
                                )) *
                                100
                            )
                          )}%`,
                        }}
                      />
                    </div>
                    <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-ink-2">
                      <span>
                        Completed transactions:{' '}
                        <strong className="text-ink">
                          {formatInteger(a2uStatus?.eligibilityProgress.totalCompletedPayouts ?? 0)}
                        </strong>
                      </span>
                      <span>
                        Total disbursed:{' '}
                        <strong className="font-mono text-ink">
                          {formatPi(a2uStatus?.eligibilityProgress.totalCompletedPi ?? 0)}
                        </strong>
                      </span>
                    </div>
                  </div>

                  <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2 text-xs pt-1">
                    <div className="rounded-md border border-subtle bg-surface-alt p-3 flex items-center justify-between">
                      <span className="text-ink-2">Governance Gate</span>
                      <StatusText tone={a2uStatus?.testnetA2uEligibilityEnabled ? 'good' : 'warn'}>
                        {a2uStatus?.testnetA2uEligibilityEnabled ? 'Enabled (Testnet)' : 'Locked Off'}
                      </StatusText>
                    </div>
                    <div className="rounded-md border border-subtle bg-surface-alt p-3 flex items-center justify-between">
                      <span className="text-ink-2">Pi Server API Key</span>
                      <StatusText tone={a2uStatus?.piApiKeyConfigured ? 'good' : 'bad'}>
                        {a2uStatus?.piApiKeyConfigured ? 'Configured' : 'Missing'}
                      </StatusText>
                    </div>
                    <div className="rounded-md border border-subtle bg-surface-alt p-3 flex items-center justify-between">
                      <span className="text-ink-2">Signing Backend</span>
                      <StatusText
                        tone={
                          a2uStatus?.testnetA2uExecutorConfigured ||
                          (a2uStatus?.nodeSdkRuntimeAvailable && a2uStatus?.testnetWalletSeedConfigured)
                            ? 'good'
                            : 'warn'
                        }
                      >
                        {a2uStatus?.nodeSdkRuntimeAvailable
                          ? a2uStatus?.testnetWalletSeedConfigured
                            ? 'Node Seed Ready'
                            : 'Seed Missing'
                          : a2uStatus?.testnetA2uExecutorConfigured
                            ? 'Node Delegator Ready'
                            : 'Node URL Needed'}
                      </StatusText>
                    </div>
                    <div className="rounded-md border border-subtle bg-surface-alt p-3 flex items-center justify-between">
                      <span className="text-ink-2">Network Mode</span>
                      <StatusText tone={a2uStatus?.mainnetBlocked ? 'bad' : 'good'}>
                        {humanizeNetworkMode(a2uStatus?.piNetworkMode || 'testnet_sandbox')}
                      </StatusText>
                    </div>
                  </div>
                </Card>

                <Card className="space-y-4">
                  <div>
                    <h2 className="font-display text-lg font-semibold text-ink">
                      Execute Verified Testnet A2U Payout
                    </h2>
                    <p className="text-xs text-ink-2">
                      Select an authenticated Pioneer account, confirm step-up authorization, and execute create → blockchain submit → server complete via official Pi SDK.
                    </p>
                  </div>

                  <SelectField
                    label="Verified Testnet Recipient (Authenticated Pi UID)"
                    value={a2uRecipientId}
                    onChange={(e) => setA2uRecipientId(e.target.value)}
                  >
                    <option value="">Select verified Testnet Pioneer...</option>
                    {(a2uStatus?.verifiedTestnetUsers || []).map((u) => (
                      <option
                        key={u.id}
                        value={u.id}
                        disabled={!u.eligibleInCurrentMode || u.alreadyPaidForEligibility}
                      >
                        @{u.piUsername || 'pioneer'} ({u.piUid.slice(0, 12)}…)
                        {u.alreadyPaidForEligibility
                          ? ' — Already Paid'
                          : !u.eligibleInCurrentMode
                            ? ' — Sandbox UID Blocked'
                            : ''}
                      </option>
                    ))}
                  </SelectField>

                  <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                    <InputField
                      label="Amount (Testnet Pi, max 10)"
                      value={a2uAmountPi}
                      onChange={(e) => setA2uAmountPi(e.target.value)}
                      placeholder="0.1"
                      className="font-mono"
                    />
                    <InputField
                      label="Payment Memo"
                      value={a2uMemo}
                      onChange={(e) => setA2uMemo(e.target.value)}
                      placeholder="Testnet A2U eligibility transfer"
                    />
                  </div>

                  <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 rounded-md border border-accent/30 bg-surface-alt p-3">
                    <InputField
                      label="Step-Up 6-Digit 2FA Code"
                      placeholder="Required unless passkey active"
                      value={stepUpMfaCode}
                      onChange={(e) => setStepUpMfaCode(e.target.value)}
                      className="font-mono"
                    />
                    <PasswordInput
                      label="Or Re-enter Admin Password"
                      placeholder="Alternative step-up confirmation"
                      value={stepUpPassword}
                      onChange={(e) => setStepUpPassword(e.target.value)}
                    />
                  </div>

                  <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                    <Button
                      type="button"
                      size="sm"
                      variant="secondary"
                      disabled={a2uBusy || Boolean(a2uStatus?.mainnetBlocked)}
                      onClick={() => void handleCheckIncompleteA2u()}
                    >
                      Check Incomplete Server Payments
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      disabled={
                        a2uBusy ||
                        !a2uRecipientId ||
                        Boolean(a2uStatus?.mainnetBlocked)
                      }
                      onClick={() =>
                        setConfirmState({
                          open: true,
                          title: 'Execute Testnet A2U Eligibility Payout',
                          message: `Create, sign on Pi Testnet blockchain, and complete an A2U payout of ${a2uAmountPi} Pi to selected user (${a2uRecipientId})? This action submits a Testnet blockchain transaction.`,
                          confirmLabel: 'Execute Testnet A2U',
                          action: () => handleExecuteTestnetA2u(),
                        })
                      }
                    >
                      {a2uBusy ? 'Processing…' : 'Send Testnet A2U Payout'}
                    </Button>
                  </div>

                  {a2uIncompleteList && (
                    <div className="rounded-md border border-subtle bg-surface-alt p-3 text-xs space-y-1.5">
                      <div className="font-semibold text-ink">
                        Incomplete Pi Server A2U Payments ({a2uIncompleteList.length})
                      </div>
                      {a2uIncompleteList.length === 0 ? (
                        <div className="text-ink-muted">No incomplete Testnet A2U payments on Pi Platform.</div>
                      ) : (
                        a2uIncompleteList.map((inc) => (
                          <div key={inc.identifier} className="font-mono text-[11px] text-ink-2">
                            {inc.identifier} · UID {inc.user_uid} · {inc.amount} Pi ·{' '}
                            {inc.txid ? `TXID ${inc.txid.slice(0, 12)}…` : 'No TXID'} (Local:{' '}
                            {inc.localStatus || 'Unmatched'})
                          </div>
                        ))
                      )}
                    </div>
                  )}
                </Card>
              </div>

              <Card className="space-y-4">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <h2 className="font-display text-lg font-semibold text-ink">
                      Testnet A2U Disbursement Ledger &amp; Recovery
                    </h2>
                    <p className="text-xs text-ink-2">
                      Persistent payment IDs, Testnet blockchain TXIDs, and safe recovery controls for interrupted payouts.
                    </p>
                  </div>
                  <StatusText tone="neutral">
                    {formatInteger(a2uStatus?.payouts.length ?? 0)} records
                  </StatusText>
                </div>

                {!a2uStatus || a2uStatus.payouts.length === 0 ? (
                  <EmptyState
                    title="No Testnet A2U payouts recorded yet"
                    description="Enable testnet_a2u_eligibility_enabled under Safety & Risk and submit a verified Testnet Pioneer transfer above."
                  />
                ) : (
                  <div className="overflow-x-auto">
                    <table className="w-full text-left text-xs">
                      <thead className="border-b border-subtle text-ink-muted">
                        <tr>
                          <th className="py-2.5 pr-3">Recipient</th>
                          <th className="py-2.5 pr-3">Amount</th>
                          <th className="py-2.5 pr-3">Status</th>
                          <th className="py-2.5 pr-3">Pi Payment ID &amp; TXID</th>
                          <th className="py-2.5 text-right">Recovery</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-subtle">
                        {a2uStatus.payouts.map((p) => {
                          const canRecover =
                            Boolean(p.pi_a2u_payment_id) &&
                            ['PAYMENT_CREATED', 'TX_SUBMITTED', 'FAILED'].includes(p.status);
                          const canCancel =
                            !p.txid &&
                            ['PENDING_CREATE', 'PAYMENT_CREATED', 'FAILED'].includes(p.status);
                          return (
                            <tr key={p.id}>
                              <td className="py-3 pr-3">
                                <div className="font-medium text-ink">
                                  @{p.recipient_pi_username || 'pioneer'}
                                </div>
                                <div className="font-mono text-[10px] text-ink-muted">
                                  {p.recipient_pi_uid}
                                </div>
                              </td>
                              <td className="py-3 pr-3 font-mono text-ink whitespace-nowrap">
                                {formatPi(p.amountPi)}
                              </td>
                              <td className="py-3 pr-3 whitespace-nowrap">
                                <StatusText tone={statusTone(p.status)}>
                                  {humanizeStatus(p.status)}
                                </StatusText>
                                {p.error_message && (
                                  <div className="mt-0.5 max-w-xs truncate text-[10px] text-bad">
                                    {p.error_message}
                                  </div>
                                )}
                              </td>
                              <td className="py-3 pr-3 font-mono text-[11px] text-ink-2">
                                <div>Pi ID: {p.pi_a2u_payment_id || '—'}</div>
                                <div>TXID: {p.txid || '—'}</div>
                              </td>
                              <td className="py-3 text-right space-x-2 whitespace-nowrap">
                                {canRecover && (
                                  <Button
                                    type="button"
                                    size="sm"
                                    variant="secondary"
                                    disabled={a2uBusy}
                                    onClick={() => void handleRecoverTestnetA2u(p.id)}
                                  >
                                    Recover
                                  </Button>
                                )}
                                {canCancel && (
                                  <Button
                                    type="button"
                                    size="sm"
                                    variant="danger"
                                    disabled={a2uBusy}
                                    onClick={() => void handleCancelTestnetA2u(p.id)}
                                  >
                                    Cancel
                                  </Button>
                                )}
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                )}
              </Card>
            </div>
          )}

          {activeTab === 'users' && isSuperAdmin && (
            <Card className="space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <h2 className="font-display text-lg font-semibold text-ink">
                    Super Admin User &amp; Role Governance
                  </h2>
                  <p className="text-xs text-ink-2">
                    Promote verified Buyer accounts to Administrator or revoke Administrator access. Merchant-linked accounts and the sole Super Admin are locked.
                  </p>
                </div>
                <StatusText tone="neutral">{formatInteger(governanceUsers.length)} users</StatusText>
              </div>

              <div className="grid grid-cols-1 gap-3 md:grid-cols-3 rounded-md border border-accent/35 bg-surface-alt p-3.5">
                <InputField
                  label="Audit Reason"
                  placeholder="Reason for role update (min 5 chars)"
                  value={roleReason}
                  onChange={(e) => setRoleReason(e.target.value)}
                />
                <InputField
                  label="Step-Up 6-Digit 2FA Code"
                  placeholder="123456 (or use active passkey)"
                  value={stepUpMfaCode}
                  onChange={(e) => setStepUpMfaCode(e.target.value)}
                  className="font-mono"
                />
                <PasswordInput
                  label="Or Re-enter Password"
                  placeholder="Confirm Super Admin password"
                  value={stepUpPassword}
                  onChange={(e) => setStepUpPassword(e.target.value)}
                />
              </div>

              {sessionReview && (
                <div className="rounded-md border border-subtle bg-surface-alt p-4 space-y-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div>
                      <h3 className="font-semibold text-ink">Active Sessions — {sessionReview.userLabel}</h3>
                      <p className="text-xs text-ink-2">Session tokens are never displayed. Only device and session metadata is shown.</p>
                    </div>
                    <div className="flex gap-2">
                      <StatusText tone="neutral">{sessionReview.sessions.length} active</StatusText>
                      <Button type="button" size="sm" variant="ghost" onClick={() => setSessionReview(null)}>Close</Button>
                    </div>
                  </div>
                  {sessionReview.sessions.length === 0 ? (
                    <p className="text-xs text-ink-muted">No active sessions found.</p>
                  ) : (
                    <div className="space-y-2">
                      {sessionReview.sessions.map((session, index) => (
                        <div key={`${session.created_at}-${index}`} className="rounded border border-subtle bg-surface p-3 text-xs">
                          <div className="font-medium text-ink">{session.user_agent || 'Unknown device'}</div>
                          <div className="text-ink-2">IP: {session.ip_address || 'Unavailable'} · Created: {formatDateTime(session.created_at)}</div>
                          <div className="text-ink-muted">Expires: {formatDateTime(session.expires_at)}</div>
                        </div>
                      ))}
                    </div>
                  )}
                  <Button type="button" size="sm" variant="danger"
                    onClick={() => {
                      const target = governanceUsers.find((candidate) => candidate.id === sessionReview.userId);
                      if (target) setConfirmState({
                        open: true,
                        title: 'Revoke All User Sessions',
                        message: `Sign out every active session for ${sessionReview.userLabel}?`,
                        confirmLabel: 'Revoke Sessions',
                        danger: true,
                        action: () => handleRevokeUserSessions(target),
                      });
                    }}>
                    Revoke All Sessions
                  </Button>
                </div>
              )}

              {governanceUsers.length === 0 ? (
                <EmptyState
                  title="No user records loaded"
                  description="Click Refresh to fetch governance user accounts."
                />
              ) : (
                <div className="overflow-x-auto">
                  <table className="w-full text-left text-xs">
                    <thead className="border-b border-subtle text-ink-muted">
                      <tr>
                        <th className="py-2.5 pr-4">User</th>
                        <th className="py-2.5 pr-4">Role</th>
                        <th className="py-2.5 pr-4">Security Status</th>
                        <th className="py-2.5 pr-4">Linked Store</th>
                        <th className="py-2.5 text-right">Governance</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-subtle">
                      {governanceUsers.map((u) => {
                        const isProtectedOwner =
                          u.role === 'SUPER_ADMIN' ||
                          (u.email || '').toLowerCase() === 'author.farhanfaiz@gmail.com';
                        const isMerchantLinked = u.role === 'MERCHANT' || Boolean(u.merchant_id);
                        const userIdentifier = u.email || (u.pi_username ? `@${u.pi_username}` : u.id);
                        return (
                          <tr key={u.id}>
                            <td className="py-3 pr-4">
                              <div className="font-medium text-ink">{u.full_name}</div>
                              <div className="font-mono text-[11px] text-ink-2">{userIdentifier}</div>
                            </td>
                            <td className="py-3 pr-4">
                              <StatusText
                                tone={
                                  u.role === 'SUPER_ADMIN'
                                    ? 'gold'
                                    : u.role === 'ADMIN'
                                    ? 'good'
                                    : 'neutral'
                                }
                              >
                                {humanizeRole(u.role)}
                              </StatusText>
                            </td>
                            <td className="py-3 pr-4 text-[11px] text-ink-2">
                              {u.email
                                ? u.email_verified
                                  ? 'Email Verified'
                                  : 'Unverified'
                                : u.pi_username
                                  ? `Pi @${u.pi_username}`
                                  : 'Pi OAuth'}{' '}
                              · {u.mfa_enabled ? '2FA Active' : '2FA Off'} · Account {humanizeStatus(u.status)}
                            </td>
                            <td className="py-3 pr-4 text-ink-2">
                              {u.business_name || '—'}
                            </td>
                            <td className="py-3 text-right whitespace-nowrap">
                              <div className="flex flex-wrap justify-end gap-2">
                                {isProtectedOwner ? (
                                  <span className="font-mono text-[11px] text-accent">Owner Locked</span>
                                ) : (
                                  <>
                                    <Button type="button" size="sm" variant="secondary" disabled={sessionReviewLoading}
                                      onClick={() => void handleReviewUserSessions(u)}>
                                      View Sessions
                                    </Button>
                                    {u.status === 'ACTIVE' ? (
                                      <Button type="button" size="sm" variant="danger"
                                        onClick={() => setConfirmState({
                                          open: true,
                                          title: 'Suspend Account',
                                          message: `Suspend ${userIdentifier}? This revokes active sessions and disables merchant API credentials.`,
                                          confirmLabel: 'Suspend Account',
                                          danger: true,
                                          action: () => handleUpdateUserStatus(u, 'SUSPENDED'),
                                        })}>
                                        Suspend
                                      </Button>
                                    ) : (
                                      <Button type="button" size="sm" variant="secondary"
                                        onClick={() => setConfirmState({
                                          open: true,
                                          title: 'Reactivate Account',
                                          message: `Reactivate ${userIdentifier}? Existing sessions and merchant API credentials will remain revoked.`,
                                          confirmLabel: 'Reactivate',
                                          action: () => handleUpdateUserStatus(u, 'ACTIVE'),
                                        })}>
                                        Reactivate
                                      </Button>
                                    )}
                                    {u.status !== 'LOCKED' && (
                                      <Button type="button" size="sm" variant="danger"
                                        onClick={() => setConfirmState({
                                          open: true,
                                          title: 'Lock Account',
                                          message: `Lock ${userIdentifier}? This immediately revokes all sessions and disables merchant API credentials. Reactivation will not restore them.`,
                                          confirmLabel: 'Lock Account',
                                          danger: true,
                                          action: () => handleUpdateUserStatus(u, 'LOCKED'),
                                        })}>
                                        Lock Account
                                      </Button>
                                    )}
                                    {u.role === 'ADMIN' ? (
                                      <Button type="button" size="sm" variant="danger"
                                        onClick={() => setConfirmState({
                                          open: true,
                                          title: 'Revoke Administrator Role',
                                          message: `Demote ${userIdentifier} from Administrator to Shopper (BUYER) and sign out their active sessions?`,
                                          confirmLabel: 'Demote to Shopper',
                                          danger: true,
                                          action: () => handleUpdateUserRole(u, 'BUYER'),
                                        })}>
                                        Demote to Buyer
                                      </Button>
                                    ) : !isMerchantLinked ? (
                                      <Button type="button" size="sm" variant="secondary"
                                        onClick={() => setConfirmState({
                                          open: true,
                                          title: 'Grant Administrator Role',
                                          message: `Promote ${userIdentifier} to Administrator (ADMIN) and refresh their active sessions?`,
                                          confirmLabel: 'Promote to Admin',
                                          action: () => handleUpdateUserRole(u, 'ADMIN'),
                                        })}>
                                        Promote to Admin
                                      </Button>
                                    ) : (
                                      <span className="font-mono text-[11px] text-ink-muted">Merchant role locked</span>
                                    )}
                                  </>
                                )}
                              </div>
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              )}
            </Card>
          )}

          {activeTab === 'environment' && configDiag && (
            <Card className="space-y-5">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="space-y-1">
                  <div className="flex items-center gap-2">
                    <KeyRound className="h-4 w-4 text-accent" />
                    <h2 className="font-display text-lg font-semibold text-ink">
                      Production Environment &amp; Live Pi Configuration Audit
                    </h2>
                  </div>
                  <p className="text-xs text-ink-2">
                    Server-side secret-free status across {configDiag.variables.length} environment
                    variables. No secret values are ever sent to browsers.
                  </p>
                </div>
                <div className="flex flex-wrap items-center gap-3">
                  <StatusText tone={configDiag.overallReady ? 'good' : 'warn'}>
                    {configDiag.overallReady
                      ? 'Configuration Validated'
                      : `${configDiag.errors.length} Action Required`}
                  </StatusText>
                  <Button
                    type="button"
                    size="sm"
                    disabled={probingPi}
                    onClick={handleProbePiApi}
                  >
                    {probingPi ? 'Checking...' : 'Check Pi API Host'}
                  </Button>
                </div>
              </div>

              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4 text-xs">
                <div className="rounded-lg border border-subtle bg-surface-alt p-3.5">
                  <div className="text-ink-muted">Pi Network Mode</div>
                  <div className="mt-1 font-medium text-accent">
                    {humanizeNetworkMode(configDiag.piNetwork.effectiveMode)}
                  </div>
                </div>
                <div className="rounded-lg border border-subtle bg-surface-alt p-3.5">
                  <div className="text-ink-muted">Pi App ID</div>
                  <div className="mt-1 font-mono text-ink truncate">
                    {configDiag.piNetwork.appIdConfigured
                      ? configDiag.piNetwork.appId
                      : 'Not configured'}
                  </div>
                </div>
                <div className="rounded-lg border border-subtle bg-surface-alt p-3.5">
                  <div className="text-ink-muted">Pi Server API Key</div>
                  <div className="mt-1">
                    <StatusText
                      tone={configDiag.piNetwork.serverApiKeyConfigured ? 'good' : 'warn'}
                    >
                      {configDiag.piNetwork.serverApiKeyConfigured
                        ? 'Configured (Server Only)'
                        : 'Not Configured'}
                    </StatusText>
                  </div>
                </div>
                <div className="rounded-lg border border-subtle bg-surface-alt p-3.5">
                  <div className="text-ink-muted">Mainnet Gate</div>
                  <div className="mt-1">
                    <StatusText
                      tone={configDiag.complianceGates.mainnetCommercialReady ? 'good' : 'neutral'}
                    >
                      {configDiag.complianceGates.mainnetCommercialReady
                        ? 'Enabled'
                        : 'Safely Gated (Testnet)'}
                    </StatusText>
                  </div>
                </div>
              </div>

              {connectivityResult && (
                <AlertBanner
                  variant={connectivityResult.reachable ? 'success' : 'error'}
                  message={
                    connectivityResult.reachable
                      ? `Live Pi API reachable (${connectivityResult.apiBaseUrl} -> HTTP ${connectivityResult.httpStatus}): ${connectivityResult.note || 'Connected'}`
                      : `Probe failed (${connectivityResult.apiBaseUrl}): ${connectivityResult.error}`
                  }
                />
              )}

              <div className="rounded-lg border border-subtle bg-surface-alt p-3.5 text-xs text-ink-2">
                <strong className="text-ink">Deployment Architecture:</strong>{' '}
                {configDiag.runtime.cloudflareWorkersNote}
              </div>

              {(configDiag.errors.length > 0 || configDiag.warnings.length > 0) && (
                <div className="space-y-2">
                  {configDiag.errors.map((er) => (
                    <AlertBanner key={er} variant="error" message={er} />
                  ))}
                  {configDiag.warnings.map((w) => (
                    <AlertBanner key={w} variant="warning" message={w} />
                  ))}
                </div>
              )}

              <div className="overflow-x-auto max-h-80 overflow-y-auto">
                <table className="w-full text-left text-xs">
                  <thead className="border-b border-subtle text-ink-muted">
                    <tr>
                      <th className="py-2 pr-3">Variable</th>
                      <th className="py-2 pr-3">Scope</th>
                      <th className="py-2 pr-3">Status</th>
                      <th className="py-2 pr-3">Source</th>
                      <th className="py-2">Usage &amp; Validation</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-subtle">
                    {configDiag.variables.map((v) => (
                      <tr key={v.name}>
                        <td className="py-2.5 pr-3 font-mono text-ink whitespace-nowrap">
                          {v.name}
                        </td>
                        <td className="py-2.5 pr-3 font-mono text-[11px] text-ink-muted whitespace-nowrap">
                          {v.scope}
                        </td>
                        <td className="py-2.5 pr-3 whitespace-nowrap">
                          <StatusText tone={statusTone(v.status)}>{v.status}</StatusText>
                        </td>
                        <td className="py-2.5 pr-3 font-mono text-[11px] text-ink-muted whitespace-nowrap">
                          {v.source}
                        </td>
                        <td className="py-2.5 text-ink-2">{v.note}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </Card>
          )}

          {activeTab === 'environment' && !configDiag && (
            <EmptyState
              title="Environment diagnostics unavailable"
              description="Click Refresh above to re-fetch server configuration diagnostics."
              actionLabel="Retry Audit Check"
              onAction={() => void loadOverview()}
            />
          )}

          {activeTab === 'audit' && (
            <Card className="space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="space-y-1">
                  <div className="flex items-center gap-2">
                    <ShieldCheck className="h-4 w-4 text-accent" />
                    <h2 className="font-display text-lg font-semibold text-ink">
                      Immutable Platform Audit Trail
                    </h2>
                  </div>
                  {chainStatus && (
                    <StatusText tone={chainStatus.valid ? 'good' : 'bad'}>
                      {chainStatus.valid
                        ? `SHA-256 hash chain verified · ${chainStatus.verifiedEntries}/${chainStatus.totalEntries} entries intact`
                        : `Integrity warning: ${chainStatus.brokenReason || 'chain mismatch'} at ${chainStatus.brokenEntryId}`}
                    </StatusText>
                  )}
                </div>
                <Button
                  type="button"
                  size="sm"
                  onClick={() => downloadAuditCsv('platform-immutable-audit-trail.csv', auditLogs)}
                >
                  <Download className="h-3.5 w-3.5" />
                  Export Audit CSV
                </Button>
              </div>

              <div className="grid grid-cols-1 gap-3 sm:grid-cols-4 items-end">
                <div className="sm:col-span-2 relative">
                  <label className="block space-y-1.5">
                    <span className="block text-xs font-medium text-ink-2">
                      Search Logs
                    </span>
                    <div className="relative">
                      <Search className="pointer-events-none absolute left-3 top-3.5 h-4 w-4 text-ink-muted" />
                      <input
                        placeholder="Search user ID, IP address, or change description..."
                        value={auditQuery}
                        onChange={(e) => {
                          setAuditQuery(e.target.value);
                          void loadFilteredAuditLogs(
                            e.target.value,
                            auditRoleFilter,
                            auditActionFilter
                          );
                        }}
                        className="w-full min-h-[44px] rounded-md border border-strong bg-surface-alt pl-9 pr-3 py-2 text-sm text-ink placeholder:text-ink-muted focus:border-accent focus:outline-none"
                      />
                    </div>
                  </label>
                </div>

                <SelectField
                  label="Actor Role"
                  value={auditRoleFilter}
                  onChange={(e) => {
                    setAuditRoleFilter(e.target.value);
                    void loadFilteredAuditLogs(auditQuery, e.target.value, auditActionFilter);
                  }}
                >
                  <option value="">All Roles</option>
                  <option value="SUPER_ADMIN">Super Admin</option>
                  <option value="ADMIN">Administrator</option>
                  <option value="MERCHANT">Merchant</option>
                  <option value="BUYER">Shopper</option>
                </SelectField>

                <SelectField
                  label="Action Type"
                  value={auditActionFilter}
                  onChange={(e) => {
                    setAuditActionFilter(e.target.value);
                    void loadFilteredAuditLogs(auditQuery, auditRoleFilter, e.target.value);
                  }}
                >
                  <option value="">All Actions</option>
                  {Array.from(new Set(auditLogs.map((l) => String(l.action)))).map((act) => (
                    <option key={act} value={act}>
                      {act}
                    </option>
                  ))}
                </SelectField>
              </div>

              {/* Mobile cards */}
              <div className="space-y-3 md:hidden">
                {auditLogs.map((log) => (
                  <div
                    key={String(log.id)}
                    className="rounded-lg border border-subtle bg-surface-alt p-3.5 space-y-1.5 text-xs"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-mono text-accent">{String(log.action)}</span>
                      <span className="text-[11px] text-ink-muted">
                        {formatDateTime(log.created_at)}
                      </span>
                    </div>
                    <div className="text-ink-2">
                      {String(log.nature_of_change || `${log.entity_type}:${log.entity_id}`)}
                    </div>
                    <div className="flex flex-wrap gap-x-3 text-[11px] text-ink-muted">
                      <span>{humanizeRole(log.actor_role)}</span>
                      <span>IP: {String(log.ip_address || '—')}</span>
                      {log.entry_hash && (
                        <span className="font-mono text-good">
                          Hash: {String(log.entry_hash).slice(0, 10)}...
                        </span>
                      )}
                    </div>
                  </div>
                ))}
              </div>

              {/* Desktop table */}
              <div className="hidden md:block overflow-x-auto max-h-96 overflow-y-auto">
                <table className="w-full text-left text-xs">
                  <thead className="border-b border-subtle text-ink-muted">
                    <tr>
                      <th className="py-2.5 pr-3">Timestamp</th>
                      <th className="py-2.5 pr-3">Actor</th>
                      <th className="py-2.5 pr-3">IP Address</th>
                      <th className="py-2.5 pr-3">Action</th>
                      <th className="py-2.5 pr-3">Details</th>
                      <th className="py-2.5">Hash Proof</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-subtle">
                    {auditLogs.map((log) => (
                      <tr key={String(log.id)}>
                        <td className="py-2.5 pr-3 font-mono text-[11px] text-ink-muted whitespace-nowrap">
                          {formatDateTime(log.created_at)}
                        </td>
                        <td className="py-2.5 pr-3 whitespace-nowrap">
                          <div className="text-ink">
                            {humanizeRole(log.actor_role || 'SYSTEM')}
                          </div>
                          <div className="font-mono text-[10px] text-ink-muted">
                            {String(log.actor_user_id || 'SYSTEM').slice(0, 16)}
                          </div>
                        </td>
                        <td className="py-2.5 pr-3 font-mono text-ink-2 whitespace-nowrap">
                          {String(log.ip_address || '—')}
                        </td>
                        <td className="py-2.5 pr-3 font-mono text-accent whitespace-nowrap">
                          {String(log.action)}
                        </td>
                        <td className="py-2.5 pr-3 text-ink-2">
                          <div>
                            {String(log.nature_of_change || `${log.entity_type}:${log.entity_id}`)}
                          </div>
                          <div className="font-mono text-[10px] text-ink-muted">
                            {String(log.entity_type)}:{String(log.entity_id).slice(0, 18)}
                          </div>
                        </td>
                        <td className="py-2.5 font-mono text-[10px] text-good whitespace-nowrap">
                          {log.entry_hash ? `${String(log.entry_hash).slice(0, 12)}...` : '—'}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </Card>
          )}
        </>
      )}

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
