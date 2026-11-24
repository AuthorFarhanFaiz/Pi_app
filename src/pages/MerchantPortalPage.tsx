import { useEffect, useState } from 'react';
import {
  Bell,
  CalendarClock,
  CheckCircle2,
  Circle,
  Download,
  Fingerprint,
  KeyRound,
  Package,
  QrCode,
  Search,
  Send,
  ShieldCheck,
  Star,
  Store,
  Trash2,
  Webhook,
} from 'lucide-react';
import {
  browserSupportsWebAuthn,
  startAuthentication,
  startRegistration,
} from '@simplewebauthn/browser';
import { ApiError, apiRequest, asArray, type AuthUser, type PageRoute } from '../lib/api';
import { formatUserError } from '../lib/errors';
import { formatDateTime, formatInteger, formatPi, humanizeStatus } from '../lib/format';
import { PrivacyMask, PrivacyModeToggle } from '../lib/privacy';
import {
  downloadAuditCsv,
  type ActiveSessionItem,
  type AuditLogEntry,
  type WebAuthnCredentialItem,
} from '../lib/portal-types';
import { GuidanceBanner } from '../components/GuidanceBanner';
import { IdleTimeoutPreferenceControl, type IdlePolicy } from '../components/IdleSessionManager';
import {
  AlertBanner,
  Button,
  ConfirmDialog,
  EmptyState,
  PageHeader,
  StatusText,
} from '../components/ui';

type MerchantSectionId =
  | 'overview'
  | 'catalog'
  | 'orders'
  | 'stores'
  | 'developers'
  | 'recurring'
  | 'quick-send'
  | 'kyb'
  | 'audit';

interface CategoryItem {
  id: string;
  name: string;
}

interface MerchantListingSummary {
  id: string;
  merchant_id: string;
  listingType: 'PRODUCT' | 'SERVICE';
  title: string;
  pricePi: string;
  category_name: string;
  quantity_available?: number;
  billing_unit?: string;
}

export function MerchantDashboardPage({
  user,
  onAuthChange,
  onNavigate,
  idlePolicy = { timeoutSeconds: 900, warningSeconds: 60 },
  initialSection,
}: {
  user: AuthUser | null;
  onAuthChange?: (u: AuthUser | null) => void;
  onNavigate: (p: PageRoute, subTab?: string) => void;
  idlePolicy?: IdlePolicy;
  initialSection?: string;
}) {
  const [section, setSection] = useState<MerchantSectionId>('overview');
  const [data, setData] = useState<Record<string, unknown> | null>(null);
  const [categories, setCategories] = useState<CategoryItem[]>([]);
  const [myListings, setMyListings] = useState<MerchantListingSummary[]>([]);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [confirmState, setConfirmState] = useState<{
    open: boolean;
    title: string;
    message: string;
    confirmLabel: string;
    danger?: boolean;
    action: () => Promise<void>;
  } | null>(null);
  const [confirmBusy, setConfirmBusy] = useState(false);

  useEffect(() => {
    const valid = new Set<MerchantSectionId>([
      'overview',
      'stores',
      'catalog',
      'orders',
      'recurring',
      'quick-send',
      'developers',
      'kyb',
      'audit',
    ]);
    if (initialSection && valid.has(initialSection as MerchantSectionId)) {
      setSection(initialSection as MerchantSectionId);
    }
  }, [initialSection]);

  // Store form
  const [storeName, setStoreName] = useState('');
  const [storePlatform, setStorePlatform] = useState('WOOCOMMERCE');
  const [storeUrl, setStoreUrl] = useState('https://');

  // Product & Service catalog publishing forms
  const [listingMode, setListingMode] = useState<'PRODUCT' | 'SERVICE'>('PRODUCT');
  const [listingCatId, setListingCatId] = useState('cat_electronics');
  const [sku, setSku] = useState('');
  const [prodTitle, setProdTitle] = useState('');
  const [prodDesc, setProdDesc] = useState('');
  const [prodPricePi, setProdPricePi] = useState('12.5');
  const [prodStock, setProdStock] = useState(10);
  const [prodDiscountPct, setProdDiscountPct] = useState('0');
  const [listingRegions, setListingRegions] = useState('GLOBAL');
  const [srvCode, setSrvCode] = useState('');
  const [srvTitle, setSrvTitle] = useState('');
  const [srvDesc, setSrvDesc] = useState('');
  const [srvRatePi, setSrvRatePi] = useState('25');
  const [srvBillingUnit, setSrvBillingUnit] = useState<'FIXED' | 'HOURLY' | 'MILESTONE'>('FIXED');
  const [srvDeliveryDays, setSrvDeliveryDays] = useState(5);

  // API key & Webhook
  const [keyLabel, setKeyLabel] = useState('WooCommerce Production Key');
  const [newPlaintextKey, setNewPlaintextKey] = useState('');
  const [webhookUrl, setWebhookUrl] = useState('https://example.com/?wc-api=ptc_pi_webhook');
  const [newWebhookSecret, setNewWebhookSecret] = useState('');

  // KYB, Plan, Profile & Security
  const [kybDoc, setKybDoc] = useState('');
  const [kybJurisdiction, setKybJurisdiction] = useState('US');
  const [planBusy, setPlanBusy] = useState(false);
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
      const [res, sessRes, waRes, catRes, listRes] = await Promise.all([
        apiRequest<Record<string, unknown>>('/api/v1/merchants/dashboard'),
        apiRequest<{ sessions?: ActiveSessionItem[] }>('/api/v1/auth/sessions').catch(() => ({ sessions: [] })),
        apiRequest<{ credentials?: WebAuthnCredentialItem[]; stepUpActive?: boolean }>('/api/v1/auth/webauthn/credentials').catch(() => ({
          credentials: [],
          stepUpActive: false,
        })),
        apiRequest<{ categories?: CategoryItem[] }>('/api/v1/commerce/categories').catch(() => ({ categories: [] })),
        apiRequest<{ products?: MerchantListingSummary[]; services?: MerchantListingSummary[] }>('/api/v1/commerce/listings').catch(() => ({
          products: [],
          services: [],
        })),
      ]);
      setData(res);
      setSessions(asArray<ActiveSessionItem>(sessRes.sessions));
      setWebauthnCreds(asArray<WebAuthnCredentialItem>(waRes.credentials));
      setStepUpActive(Boolean(waRes.stepUpActive));
      const loadedCats = asArray<CategoryItem>(catRes.categories);
      setCategories(loadedCats);
      if (loadedCats.length > 0 && !loadedCats.some((c) => c.id === listingCatId)) {
        setListingCatId(loadedCats[0].id);
      }

      if (typeof res.mfaEnabled === 'boolean') {
        setMfaEnabledState(res.mfaEnabled);
      }
      const m = (res.merchant && typeof res.merchant === 'object' ? res.merchant : {}) as Record<string, unknown>;
      const mId = String(m.id || '');
      if (mId) {
        const own = [...asArray<MerchantListingSummary>(listRes.products), ...asArray<MerchantListingSummary>(listRes.services)].filter(
          (l) => l.merchant_id === mId
        );
        setMyListings(own);
      }
      setProfSupportEmail((prev) => prev || String(m.support_email || ''));
      setProfWebsiteUrl((prev) => prev || String(m.website_url || ''));
      setProfWalletPublic((prev) => prev || String(m.pi_app_wallet_public || ''));
      setProfCountry((prev) => prev || String(m.country || ''));
      const plans = asArray<Record<string, unknown>>(res.recurringPlans);
      if (plans.length > 0 && !subPlanId) {
        setSubPlanId(String(plans[0].id));
      }
    } catch (e) {
      setError(formatUserError(e, 'Unable to load your merchant workspace.'));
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
      <div className="mx-auto max-w-2xl px-4 sm:px-6 py-20">
        <EmptyState
          icon={<Store className="h-9 w-9" />}
          title="Merchant Account Required"
          description="Register or sign in with a Merchant account to publish listings, connect WooCommerce stores, issue API keys, and manage payouts."
          actionLabel="Register / Sign In as Merchant"
          onAction={() => onNavigate('register', 'merchant')}
        />
      </div>
    );
  }

  const merchant = (data?.merchant && typeof data.merchant === 'object' ? data.merchant : {}) as Record<string, unknown>;
  const metrics = (data?.metrics && typeof data.metrics === 'object' ? data.metrics : {}) as Record<string, string | number>;
  const stores = asArray<Record<string, unknown>>(data?.stores);
  const apiKeys = asArray<Record<string, unknown>>(data?.apiKeys);
  const webhooks = asArray<Record<string, unknown>>(data?.webhooks);
  const webhookLogs = asArray<Record<string, unknown>>(data?.webhookLogs);
  const recentOrders = asArray<Record<string, unknown>>(data?.recentOrders);
  const disputes = asArray<Record<string, unknown>>(data?.disputes);
  const notifications = asArray<Record<string, unknown>>(data?.notifications);
  const recurringPlans = asArray<Record<string, unknown>>(data?.recurringPlans);
  const customerSubscriptions = asArray<Record<string, unknown>>(data?.customerSubscriptions);
  const recurringInvoices = asArray<Record<string, unknown>>(data?.recurringInvoices);
  const favoriteWallets = asArray<Record<string, unknown>>(data?.favoriteWallets);
  const quickSends = asArray<Record<string, unknown>>(data?.quickSends);
  const custodialA2uEnabled = Boolean(data?.custodialA2uEnabled);
  const activityLogs = asArray<AuditLogEntry>(data?.activityLogs);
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

  // Progressive Setup Checklist state
  const kybStatus = String(merchant.verification_status || 'UNVERIFIED');
  const setupChecklist = [
    {
      id: '2fa',
      label: 'Enable Two-Factor Authentication',
      done: mfaEnabledState,
      target: 'kyb' as MerchantSectionId,
    },
    {
      id: 'wallet',
      label: 'Save public Pi settlement wallet',
      done: Boolean(String(merchant.pi_app_wallet_public || '').trim()),
      target: 'kyb' as MerchantSectionId,
    },
    {
      id: 'store',
      label: 'Connect a storefront or WooCommerce site',
      done: stores.length > 0,
      target: 'stores' as MerchantSectionId,
    },
    {
      id: 'kyb',
      label: 'Submit Business KYB verification',
      done: kybStatus === 'PENDING_REVIEW' || kybStatus === 'VERIFIED',
      target: 'kyb' as MerchantSectionId,
    },
    {
      id: 'listing',
      label: 'Publish a product or service to the marketplace',
      done: myListings.length > 0,
      target: 'catalog' as MerchantSectionId,
    },
  ];
  const completedChecklistCount = setupChecklist.filter((s) => s.done).length;

  const parseRegionsArray = (raw: string) => {
    const parts = raw
      .split(',')
      .map((s) => s.trim().toUpperCase())
      .filter(Boolean);
    return parts.length > 0 ? parts : ['GLOBAL'];
  };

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
      setNotice('Storefront connected in Testnet mode.');
      await loadDashboard();
    } catch (e) {
      setError(formatUserError(e));
    }
  };

  const handleCreateProduct = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    setNotice('');
    const discountBps = Math.max(0, Math.min(5000, Math.round((Number(prodDiscountPct) || 0) * 100)));
    try {
      await apiRequest('/api/v1/merchants/products', {
        method: 'POST',
        body: JSON.stringify({
          sku,
          title: prodTitle,
          description: prodDesc,
          categoryId: listingCatId,
          pricePi: prodPricePi,
          stock: prodStock,
          discountBps,
          deliveryRegions: parseRegionsArray(listingRegions),
        }),
      });
      setSku('');
      setProdTitle('');
      setProdDesc('');
      setProdDiscountPct('0');
      setNotice('Product published to the marketplace.');
      await loadDashboard();
    } catch (e) {
      setError(formatUserError(e));
    }
  };

  const handleCreateService = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    setNotice('');
    try {
      await apiRequest('/api/v1/merchants/services', {
        method: 'POST',
        body: JSON.stringify({
          serviceCode: srvCode,
          title: srvTitle,
          description: srvDesc,
          categoryId: listingCatId,
          ratePi: srvRatePi,
          billingUnit: srvBillingUnit,
          deliveryDays: srvDeliveryDays,
          deliveryRegions: parseRegionsArray(listingRegions),
        }),
      });
      setSrvCode('');
      setSrvTitle('');
      setSrvDesc('');
      setNotice('Service published to the marketplace.');
      await loadDashboard();
    } catch (e) {
      setError(formatUserError(e));
    }
  };

  const handleChangePlanTier = async (planTier: 'FREE' | 'STARTER' | 'PROFESSIONAL' | 'ENTERPRISE') => {
    setError('');
    setNotice('');
    setPlanBusy(true);
    try {
      await apiRequest('/api/v1/merchants/subscription', {
        method: 'POST',
        body: JSON.stringify({ planTier }),
      });
      setNotice(`Subscription plan switched to ${planTier}.`);
      await loadDashboard();
    } catch (e) {
      setError(formatUserError(e));
    } finally {
      setPlanBusy(false);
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
      setError(formatUserError(e));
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
      setError(formatUserError(e));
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
      setNotice('Webhook endpoint added with HMAC-SHA256 signing.');
      await loadDashboard();
    } catch (e) {
      setError(formatUserError(e));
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
        setNotice(`Test webhook delivered cleanly (HTTP ${d.httpStatus ?? 200}).`);
      } else {
        setError(`Test webhook delivery failed: ${d?.lastError || 'Endpoint unreachable'}`);
      }
      await loadDashboard();
    } catch (e) {
      setError(formatUserError(e));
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
      setError(formatUserError(e));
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
      setNotice('Merchant profile & settlement wallet saved.');
      await loadDashboard();
    } catch (e) {
      setError(formatUserError(e));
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
      setError(formatUserError(e));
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
      setError(formatUserError(e));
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
      setNotice('Two-Factor Authentication enabled and protecting your merchant account.');
      await loadDashboard();
    } catch (e) {
      setError(formatUserError(e));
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
      setNotice('Two-Factor Authentication disabled on account.');
    } catch (e) {
      setError(formatUserError(e));
    }
  };

  const handleMerchantEnrollWebAuthn = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    setNotice('');
    if (!browserSupportsWebAuthn()) {
      setError('Biometric passkeys are not supported in this browser.');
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
      setNotice('Biometric hardware passkey enrolled.');
      await loadDashboard();
    } catch (e) {
      setError(formatUserError(e, 'Passkey registration failed.'));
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
      setNotice('Biometric verification active for 15 minutes.');
      await loadDashboard();
    } catch (e) {
      setError(formatUserError(e, 'Biometric confirmation failed.'));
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
      setNotice('Removed passkey credential.');
      await loadDashboard();
    } catch (e) {
      setError(formatUserError(e));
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
      setNotice(`Password updated. ${r.revokedOtherSessions} other active session(s) signed out.`);
      await loadDashboard();
    } catch (e) {
      setError(formatUserError(e));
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
      setNotice('Device session signed out.');
      await loadDashboard();
    } catch (e) {
      setError(formatUserError(e));
    }
  };

  const handleMarkNotificationRead = async (id: string) => {
    try {
      await apiRequest(`/api/v1/merchants/notifications/${encodeURIComponent(id)}/read`, { method: 'POST' });
      await loadDashboard();
    } catch (e) {
      setError(formatUserError(e));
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
      setNotice('Dispute response recorded and buyer notified.');
      setDisputeResponses((prev) => ({ ...prev, [disputeId]: '' }));
      await loadDashboard();
    } catch (e) {
      setError(formatUserError(e));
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
      setNotice(`Created recurring plan "${String(res.plan.plan_name)}".`);
      await loadDashboard();
    } catch (e) {
      setError(formatUserError(e));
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
      setError(formatUserError(e));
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
          ? `Customer enrolled and invoice ${res.invoiceOrder.orderReference} (${formatPi(res.invoiceOrder.totalPi)}) issued.`
          : 'Customer recurring subscription created.'
      );
      await loadDashboard();
    } catch (e) {
      setError(formatUserError(e));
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
      setNotice(`Issued billing cycle #${res.cyclesBilled} invoice ${res.invoiceOrder.orderReference}.`);
      await loadDashboard();
    } catch (e) {
      setError(formatUserError(e));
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
      setNotice(`Subscription marked as ${humanizeStatus(status)}.`);
      await loadDashboard();
    } catch (e) {
      setError(formatUserError(e));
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
      setNotice(`Quick Send created (${res.quickSend.orderReference} · ${formatPi(res.quickSend.amountPi)}).`);
      setQsAmountPi('5.0');
      await loadDashboard();
    } catch (e) {
      if (e instanceof ApiError && e.code === 'WEBAUTHN_STEP_UP_REQUIRED') {
        setNeedsQsStepUp(true);
      }
      setError(formatUserError(e));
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
      setError(formatUserError(e));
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
      setError(formatUserError(e));
    }
  };

  // Mandatory 2FA Setup Gate for Merchant accounts before workspace access
  if (user.role === 'MERCHANT' && data !== null && !mfaEnabledState) {
    return (
      <div className="mx-auto max-w-2xl px-4 sm:px-6 py-12 sm:py-14 space-y-6">
        <div className="rounded-lg border border-[#D4AF37]/40 bg-[#121620] p-6 sm:p-8 space-y-6">
          <div className="flex items-start gap-3">
            <ShieldCheck className="h-7 w-7 text-[#D4AF37] shrink-0 mt-0.5" />
            <div className="space-y-1">
              <div className="text-xs font-semibold text-[#D4AF37]">Step 1 of Merchant Setup</div>
              <h1 className="font-display text-2xl font-bold text-[#F1F3F7]">
                Enable Two-Factor Authentication (TOTP)
              </h1>
              <p className="text-xs leading-relaxed text-[#A3ACBE]">
                For buyer and merchant security, every Merchant account activates authenticator 2FA before connecting stores, generating API keys, or publishing products.
              </p>
            </div>
          </div>

          {error && <AlertBanner variant="error" message={error} onDismiss={() => setError('')} />}
          {notice && <AlertBanner variant="success" message={notice} onDismiss={() => setNotice('')} />}

          {!mfaSecret ? (
            <Button type="button" onClick={handleSetupMfa}>
              <QrCode className="h-4 w-4" />
              <span>Generate Authenticator QR Code</span>
            </Button>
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
                  <div className="font-semibold text-[#F1F3F7]">1. Scan QR Code with Authenticator App</div>
                  <p className="text-[#9AA3B5]">
                    Use Google Authenticator, Authy, 1Password, or Apple Passwords—or copy this secret manually:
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
                    className="flex-1 min-h-[44px] rounded-md border border-white/15 bg-[#0B0D12] px-3 py-2.5 font-mono text-sm tracking-widest text-[#F1F3F7]"
                  />
                  <Button type="submit">
                    Verify &amp; Unlock Workspace
                  </Button>
                </div>
              </div>
            </form>
          )}
        </div>
      </div>
    );
  }

  const navItems: Array<{ id: MerchantSectionId; label: string }> = [
    { id: 'overview', label: 'Overview' },
    { id: 'catalog', label: `Products & Services (${myListings.length})` },
    { id: 'orders', label: openDisputesCount > 0 ? `Orders & Disputes (${openDisputesCount})` : 'Orders & Disputes' },
    { id: 'stores', label: `Storefronts (${stores.length})` },
    { id: 'developers', label: 'API Keys & Webhooks' },
    { id: 'recurring', label: 'Recurring & Invoices' },
    { id: 'quick-send', label: `Quick Send (${favoriteWallets.length})` },
    { id: 'kyb', label: 'Plan, KYB & Security' },
    { id: 'audit', label: `Audit Trail (${activityLogs.length})` },
  ];

  return (
    <div className="mx-auto max-w-7xl px-4 sm:px-6 py-8 sm:py-10 space-y-6">
      <PageHeader
        eyebrow="Merchant Operations Portal"
        title={String(merchant.business_name || user.businessName || user.fullName)}
        subtitle={`Plan: ${String(merchant.plan_tier || 'FREE')} · Business Status: ${humanizeStatus(kybStatus)}`}
        breadcrumbs={[
          { label: 'Home', page: 'home' },
          { label: 'Merchant Workspace' },
        ]}
        onNavigate={onNavigate}
        actions={<PrivacyModeToggle compact />}
      />

      <div className="grid grid-cols-1 gap-6 lg:gap-8 lg:grid-cols-12">
        <aside className="lg:col-span-3 space-y-3">
          <nav
            aria-label="Merchant workspace sections"
            className="flex lg:block overflow-x-auto lg:overflow-visible gap-1.5 rounded-lg border border-white/10 bg-[#121620] p-2 lg:space-y-1"
          >
            {navItems.map((item) => (
              <button
                key={item.id}
                type="button"
                onClick={() => setSection(item.id)}
                className={`shrink-0 lg:block lg:w-full min-h-[40px] rounded-md px-3 py-2 text-left text-xs font-medium whitespace-nowrap lg:truncate cursor-pointer transition-colors ${
                  section === item.id
                    ? 'bg-[#D4AF37] text-[#0B0D12] font-semibold'
                    : 'text-[#A3ACBE] hover:bg-white/5 hover:text-white'
                }`}
              >
                {item.label}
              </button>
            ))}
          </nav>
        </aside>

        <div className="lg:col-span-9 space-y-6 min-w-0">
          {error && <AlertBanner variant="error" message={error} onRetry={loadDashboard} onDismiss={() => setError('')} />}
          {notice && <AlertBanner variant="success" message={notice} onDismiss={() => setNotice('')} />}

          {section === 'overview' && (
            <div className="space-y-6">
              <GuidanceBanner
                storageKey="merchant_workspace"
                title="Merchant launch essentials"
                description="Everything needed to start accepting Pi safely."
                steps={[
                  { title: 'Save Pi wallet', detail: 'Set your public Pi settlement wallet and support contact under Plan & KYB.' },
                  { title: 'Publish catalog', detail: 'List products or services in real marketplace categories.' },
                  { title: 'Connect storefront', detail: 'Link WooCommerce or issue API keys + webhooks for automated checkout.' },
                ]}
              />

              {/* Progressive 5-Step Setup Checklist */}
              <div className="rounded-lg border border-white/10 bg-[#121620] p-5 sm:p-6 space-y-4">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <h2 className="font-display text-base font-semibold text-[#F1F3F7]">
                      Store Readiness Checklist
                    </h2>
                    <p className="text-xs text-[#9AA3B5]">
                      {completedChecklistCount} of {setupChecklist.length} recommended setup steps complete
                    </p>
                  </div>
                  <span className="font-mono text-xs font-semibold text-[#D4AF37] tabular-nums">
                    {Math.round((completedChecklistCount / setupChecklist.length) * 100)}%
                  </span>
                </div>
                <div className="h-1.5 w-full overflow-hidden rounded-full bg-[#0B0D12]">
                  <div
                    className="h-full bg-[#D4AF37] transition-all"
                    style={{ width: `${Math.round((completedChecklistCount / setupChecklist.length) * 100)}%` }}
                  />
                </div>
                <div className="divide-y divide-white/5">
                  {setupChecklist.map((item) => (
                    <div key={item.id} className="flex items-center justify-between gap-3 py-2.5 text-xs">
                      <div className="flex items-center gap-2.5 min-w-0">
                        {item.done ? (
                          <CheckCircle2 className="h-4 w-4 text-emerald-400 shrink-0" />
                        ) : (
                          <Circle className="h-4 w-4 text-[#5C6475] shrink-0" />
                        )}
                        <span className={item.done ? 'text-[#A3ACBE] line-through' : 'text-[#F1F3F7] font-medium'}>
                          {item.label}
                        </span>
                      </div>
                      {!item.done && (
                        <button
                          type="button"
                          onClick={() => setSection(item.target)}
                          className="text-xs font-semibold text-[#D4AF37] hover:underline shrink-0 cursor-pointer"
                        >
                          Complete &rarr;
                        </button>
                      )}
                    </div>
                  ))}
                </div>
              </div>

              <div className="grid grid-cols-2 gap-4 md:grid-cols-4">
                <div className="rounded-lg border border-white/10 bg-[#121620] p-4">
                  <div className="text-xs text-[#9AA3B5]">Total Orders</div>
                  <div className="mt-1 font-mono text-2xl font-semibold text-[#F1F3F7] tabular-nums">
                    {formatInteger(metrics.totalOrders ?? 0)}
                  </div>
                </div>
                <div className="rounded-lg border border-white/10 bg-[#121620] p-4">
                  <div className="text-xs text-[#9AA3B5]">Gross Volume</div>
                  <div className="mt-1 font-mono text-2xl font-semibold text-[#D4AF37] tabular-nums">
                    <PrivacyMask>{formatPi(metrics.grossPi ?? '0')}</PrivacyMask>
                  </div>
                </div>
                <div className="rounded-lg border border-white/10 bg-[#121620] p-4">
                  <div className="text-xs text-[#9AA3B5]">Service Fees</div>
                  <div className="mt-1 font-mono text-2xl font-semibold text-[#F1F3F7] tabular-nums">
                    <PrivacyMask>{formatPi(metrics.feesPi ?? '0')}</PrivacyMask>
                  </div>
                </div>
                <div className="rounded-lg border border-white/10 bg-[#121620] p-4">
                  <div className="text-xs text-[#9AA3B5]">Net Earnings</div>
                  <div className="mt-1 font-mono text-2xl font-semibold text-[#F1F3F7] tabular-nums">
                    <PrivacyMask>{formatPi(metrics.netSellerPi ?? '0')}</PrivacyMask>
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
                          <div className="text-[11px] text-[#7E8799]">
                            {String(n.category)} · {formatDateTime(n.created_at)}
                          </div>
                        </div>
                        <div className="flex items-center gap-2 shrink-0">
                          {String(n.category) === 'DISPUTE' && (
                            <Button type="button" variant="danger" size="sm" onClick={() => setSection('orders')}>
                              Review Dispute
                            </Button>
                          )}
                          {!n.is_read && (
                            <Button
                              type="button"
                              variant="secondary"
                              size="sm"
                              onClick={() => handleMarkNotificationRead(String(n.id))}
                            >
                              Mark Read
                            </Button>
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
                      <h2 className="font-display text-base font-semibold text-[#F1F3F7]">Quick Send to Saved Wallets</h2>
                    </div>
                    <p className="text-xs text-[#9AA3B5]">
                      Create tracked payment requests for suppliers or frequent Pi counterparties.
                    </p>
                  </div>
                  <Button type="button" variant="secondary" size="sm" onClick={() => setSection('quick-send')}>
                    Open Quick Send
                  </Button>
                </div>

                {favoriteWallets.length === 0 ? (
                  <p className="text-xs text-[#9AA3B5]">
                    No saved wallets yet. Save frequent counterparties inside Quick Send.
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
                        className="inline-flex min-h-[40px] items-center gap-2 rounded-md border border-white/15 bg-[#0B0D12] px-3 py-2 text-xs text-[#F1F3F7] hover:border-[#D4AF37] cursor-pointer"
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
                <h2 className="font-display text-base font-semibold text-[#F1F3F7]">Recent Activity</h2>
                {activityLogs.length === 0 ? (
                  <p className="text-xs text-[#9AA3B5]">No activity recorded yet.</p>
                ) : (
                  <div className="divide-y divide-white/5 text-xs">
                    {activityLogs.slice(0, 8).map((l) => (
                      <div key={String(l.id)} className="flex justify-between gap-3 py-2">
                        <span className="font-mono text-[#D1D7E3] truncate">{String(l.action)}</span>
                        <span className="text-[#7E8799] shrink-0">{formatDateTime(l.created_at)}</span>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>
          )}

          {section === 'catalog' && (
            <div className="space-y-6">
              <div className="rounded-lg border border-white/10 bg-[#121620] p-6 space-y-5">
                <div className="flex flex-wrap items-center justify-between gap-3 border-b border-white/10 pb-4">
                  <div>
                    <h2 className="font-display text-lg font-semibold text-[#F1F3F7]">
                      Publish a Product or Service
                    </h2>
                    <p className="text-xs text-[#9AA3B5]">
                      Choose whether you are selling a physical/digital product with stock tracking or a bookable service.
                    </p>
                  </div>
                  <div className="flex rounded-md border border-white/10 bg-[#0B0D12] p-1">
                    <button
                      type="button"
                      onClick={() => setListingMode('PRODUCT')}
                      className={`rounded px-3 py-1.5 text-xs font-medium cursor-pointer ${
                        listingMode === 'PRODUCT' ? 'bg-[#D4AF37] text-[#0B0D12] font-semibold' : 'text-[#A3ACBE]'
                      }`}
                    >
                      Physical / Digital Product
                    </button>
                    <button
                      type="button"
                      onClick={() => setListingMode('SERVICE')}
                      className={`rounded px-3 py-1.5 text-xs font-medium cursor-pointer ${
                        listingMode === 'SERVICE' ? 'bg-[#D4AF37] text-[#0B0D12] font-semibold' : 'text-[#A3ACBE]'
                      }`}
                    >
                      Professional Service
                    </button>
                  </div>
                </div>

                {listingMode === 'PRODUCT' ? (
                  <form onSubmit={handleCreateProduct} className="space-y-4">
                    <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
                      <label className="block space-y-1.5 text-xs text-[#A3ACBE]">
                        <span>SKU / Product Code</span>
                        <input
                          required
                          placeholder="e.g. DAC-01"
                          value={sku}
                          onChange={(e) => setSku(e.target.value)}
                          className="w-full min-h-[42px] rounded-md border border-white/15 bg-[#0B0D12] px-3 py-2 text-xs text-[#F1F3F7]"
                        />
                      </label>
                      <label className="block space-y-1.5 text-xs text-[#A3ACBE]">
                        <span>Marketplace Category</span>
                        <select
                          value={listingCatId}
                          onChange={(e) => setListingCatId(e.target.value)}
                          className="w-full min-h-[42px] rounded-md border border-white/15 bg-[#0B0D12] px-3 py-2 text-xs text-[#F1F3F7]"
                        >
                          {categories.map((c) => (
                            <option key={c.id} value={c.id}>
                              {c.name}
                            </option>
                          ))}
                        </select>
                      </label>
                      <label className="block space-y-1.5 text-xs text-[#A3ACBE] md:col-span-2">
                        <span>Product Title</span>
                        <input
                          required
                          minLength={3}
                          placeholder="e.g. Mechanical Keyboard or WordPress Theme License"
                          value={prodTitle}
                          onChange={(e) => setProdTitle(e.target.value)}
                          className="w-full min-h-[42px] rounded-md border border-white/15 bg-[#0B0D12] px-3 py-2 text-xs text-[#F1F3F7]"
                        />
                      </label>
                      <label className="block space-y-1.5 text-xs text-[#A3ACBE]">
                        <span>Unit Price (Pi)</span>
                        <input
                          required
                          type="number"
                          step="0.01"
                          min="0.01"
                          value={prodPricePi}
                          onChange={(e) => setProdPricePi(e.target.value)}
                          className="w-full min-h-[42px] rounded-md border border-white/15 bg-[#0B0D12] px-3 py-2 font-mono text-xs text-[#F1F3F7]"
                        />
                      </label>
                      <label className="block space-y-1.5 text-xs text-[#A3ACBE]">
                        <span>Available Stock Quantity</span>
                        <input
                          required
                          type="number"
                          min="0"
                          value={prodStock}
                          onChange={(e) => setProdStock(Number(e.target.value))}
                          className="w-full min-h-[42px] rounded-md border border-white/15 bg-[#0B0D12] px-3 py-2 font-mono text-xs text-[#F1F3F7]"
                        />
                      </label>
                      <label className="block space-y-1.5 text-xs text-[#A3ACBE]">
                        <span>Promotional Discount (%)</span>
                        <input
                          type="number"
                          min="0"
                          max="50"
                          step="0.5"
                          value={prodDiscountPct}
                          onChange={(e) => setProdDiscountPct(e.target.value)}
                          className="w-full min-h-[42px] rounded-md border border-white/15 bg-[#0B0D12] px-3 py-2 font-mono text-xs text-[#F1F3F7]"
                        />
                      </label>
                      <label className="block space-y-1.5 text-xs text-[#A3ACBE]">
                        <span>Shipping Regions (comma-separated)</span>
                        <input
                          value={listingRegions}
                          onChange={(e) => setListingRegions(e.target.value)}
                          placeholder="GLOBAL, US, EU"
                          className="w-full min-h-[42px] rounded-md border border-white/15 bg-[#0B0D12] px-3 py-2 font-mono text-xs text-[#F1F3F7]"
                        />
                      </label>
                    </div>
                    <label className="block space-y-1.5 text-xs text-[#A3ACBE]">
                      <span>Product Description &amp; Fulfillment Details (min 10 chars)</span>
                      <textarea
                        required
                        minLength={10}
                        rows={3}
                        placeholder="Describe features, condition, shipping speed, or digital delivery method..."
                        value={prodDesc}
                        onChange={(e) => setProdDesc(e.target.value)}
                        className="w-full rounded-md border border-white/15 bg-[#0B0D12] px-3 py-2 text-xs text-[#F1F3F7]"
                      />
                    </label>
                    <Button type="submit">Publish Product</Button>
                  </form>
                ) : (
                  <form onSubmit={handleCreateService} className="space-y-4">
                    <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
                      <label className="block space-y-1.5 text-xs text-[#A3ACBE]">
                        <span>Service Code</span>
                        <input
                          required
                          placeholder="e.g. SRV-AUDIT-01"
                          value={srvCode}
                          onChange={(e) => setSrvCode(e.target.value)}
                          className="w-full min-h-[42px] rounded-md border border-white/15 bg-[#0B0D12] px-3 py-2 text-xs text-[#F1F3F7]"
                        />
                      </label>
                      <label className="block space-y-1.5 text-xs text-[#A3ACBE]">
                        <span>Marketplace Category</span>
                        <select
                          value={listingCatId}
                          onChange={(e) => setListingCatId(e.target.value)}
                          className="w-full min-h-[42px] rounded-md border border-white/15 bg-[#0B0D12] px-3 py-2 text-xs text-[#F1F3F7]"
                        >
                          {categories.map((c) => (
                            <option key={c.id} value={c.id}>
                              {c.name}
                            </option>
                          ))}
                        </select>
                      </label>
                      <label className="block space-y-1.5 text-xs text-[#A3ACBE] md:col-span-2">
                        <span>Service Title</span>
                        <input
                          required
                          minLength={3}
                          placeholder="e.g. Full WooCommerce Store Setup & Speed Audit"
                          value={srvTitle}
                          onChange={(e) => setSrvTitle(e.target.value)}
                          className="w-full min-h-[42px] rounded-md border border-white/15 bg-[#0B0D12] px-3 py-2 text-xs text-[#F1F3F7]"
                        />
                      </label>
                      <label className="block space-y-1.5 text-xs text-[#A3ACBE]">
                        <span>Service Rate (Pi)</span>
                        <input
                          required
                          type="number"
                          step="0.01"
                          min="0.01"
                          value={srvRatePi}
                          onChange={(e) => setSrvRatePi(e.target.value)}
                          className="w-full min-h-[42px] rounded-md border border-white/15 bg-[#0B0D12] px-3 py-2 font-mono text-xs text-[#F1F3F7]"
                        />
                      </label>
                      <label className="block space-y-1.5 text-xs text-[#A3ACBE]">
                        <span>Billing Unit</span>
                        <select
                          value={srvBillingUnit}
                          onChange={(e) => setSrvBillingUnit(e.target.value as 'FIXED' | 'HOURLY' | 'MILESTONE')}
                          className="w-full min-h-[42px] rounded-md border border-white/15 bg-[#0B0D12] px-3 py-2 text-xs text-[#F1F3F7]"
                        >
                          <option value="FIXED">Fixed Price</option>
                          <option value="HOURLY">Hourly Rate</option>
                          <option value="MILESTONE">Per Milestone</option>
                        </select>
                      </label>
                      <label className="block space-y-1.5 text-xs text-[#A3ACBE]">
                        <span>Estimated Delivery Days</span>
                        <input
                          required
                          type="number"
                          min="1"
                          max="365"
                          value={srvDeliveryDays}
                          onChange={(e) => setSrvDeliveryDays(Number(e.target.value))}
                          className="w-full min-h-[42px] rounded-md border border-white/15 bg-[#0B0D12] px-3 py-2 font-mono text-xs text-[#F1F3F7]"
                        />
                      </label>
                      <label className="block space-y-1.5 text-xs text-[#A3ACBE]">
                        <span>Service Regions (comma-separated)</span>
                        <input
                          value={listingRegions}
                          onChange={(e) => setListingRegions(e.target.value)}
                          placeholder="GLOBAL, US, SG"
                          className="w-full min-h-[42px] rounded-md border border-white/15 bg-[#0B0D12] px-3 py-2 font-mono text-xs text-[#F1F3F7]"
                        />
                      </label>
                    </div>
                    <label className="block space-y-1.5 text-xs text-[#A3ACBE]">
                      <span>Scope &amp; Deliverables (min 10 chars)</span>
                      <textarea
                        required
                        minLength={10}
                        rows={3}
                        placeholder="Explain what clients receive, revision rounds, and handoff deliverables..."
                        value={srvDesc}
                        onChange={(e) => setSrvDesc(e.target.value)}
                        className="w-full rounded-md border border-white/15 bg-[#0B0D12] px-3 py-2 text-xs text-[#F1F3F7]"
                      />
                    </label>
                    <Button type="submit">Publish Service</Button>
                  </form>
                )}
              </div>

              <div className="rounded-lg border border-white/10 bg-[#121620] p-6 space-y-3">
                <div className="flex items-center justify-between gap-2">
                  <h3 className="font-display text-base font-semibold text-[#F1F3F7]">
                    Your Active Marketplace Listings
                  </h3>
                  <Button type="button" variant="ghost" size="sm" onClick={() => onNavigate('listings')}>
                    View Public Storefront &rarr;
                  </Button>
                </div>
                {myListings.length === 0 ? (
                  <div className="flex items-center gap-3 py-4 text-xs text-[#9AA3B5]">
                    <Package className="h-4 w-4 shrink-0 text-[#7E8799]" />
                    <span>You have not published any products or services yet. Use the form above to go live.</span>
                  </div>
                ) : (
                  <div className="divide-y divide-white/5 text-xs">
                    {myListings.map((l) => (
                      <div key={l.id} className="flex flex-wrap items-center justify-between gap-3 py-3">
                        <div className="space-y-0.5">
                          <div className="font-semibold text-[#F1F3F7]">{l.title}</div>
                          <div className="text-[#9AA3B5]">
                            {l.listingType === 'SERVICE' ? 'Service' : 'Product'} · {l.category_name} ·{' '}
                            {l.listingType === 'PRODUCT'
                              ? `${formatInteger(l.quantity_available ?? 0)} in stock`
                              : l.billing_unit || 'Fixed'}
                          </div>
                        </div>
                        <div className="font-mono font-semibold text-[#D4AF37] tabular-nums">
                          {formatPi(l.pricePi)}
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>
          )}

          {section === 'orders' && (
            <div className="space-y-6">
              <div className="rounded-lg border border-white/10 bg-[#121620] p-6 space-y-4">
                <h2 className="font-display text-lg font-semibold text-[#F1F3F7]">Orders &amp; Payment Reconciliation</h2>
                {recentOrders.length === 0 ? (
                  <p className="text-xs text-[#9AA3B5]">No buyer orders received yet.</p>
                ) : (
                  <>
                    <div className="md:hidden space-y-2.5">
                      {recentOrders.map((o) => (
                        <div key={String(o.id)} className="rounded-md border border-white/10 bg-[#0B0D12] p-3 text-xs space-y-1">
                          <div className="flex items-center justify-between font-mono">
                            <span className="text-[#F1F3F7]">
                              <PrivacyMask>{String(o.order_reference)}</PrivacyMask>
                            </span>
                            <StatusText tone={o.status === 'PAID' ? 'good' : 'gold'}>
                              {humanizeStatus(o.status)}
                            </StatusText>
                          </div>
                          <div className="text-[#A3ACBE] truncate">{String(o.buyer_email)}</div>
                          <div className="text-[#7E8799]">Payment: {humanizeStatus(o.payment_status || 'UNPAID')}</div>
                        </div>
                      ))}
                    </div>
                    <div className="hidden md:block overflow-x-auto">
                      <table className="w-full text-left text-xs">
                        <thead className="border-b border-white/10 text-[#9AA3B5]">
                          <tr>
                            <th className="py-2">Order Ref</th>
                            <th className="py-2">Buyer</th>
                            <th className="py-2">Order Status</th>
                            <th className="py-2">Pi Payment</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-white/5 font-mono">
                          {recentOrders.map((o) => (
                            <tr key={String(o.id)}>
                              <td className="py-2.5 text-[#F1F3F7]">
                                <PrivacyMask>{String(o.order_reference)}</PrivacyMask>
                              </td>
                              <td className="py-2.5 font-sans text-[#A3ACBE]">{String(o.buyer_email)}</td>
                              <td className="py-2.5 text-[#D4AF37]">{humanizeStatus(o.status)}</td>
                              <td className="py-2.5 text-[#9AA3B5]">{humanizeStatus(o.payment_status || 'UNPAID')}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  </>
                )}
              </div>

              <div className="rounded-lg border border-white/10 bg-[#121620] p-6 space-y-4">
                <div className="flex items-center justify-between gap-2">
                  <h3 className="font-display text-base font-semibold text-[#F1F3F7]">Buyer Disputes &amp; Evidence</h3>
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
                                <PrivacyMask>{String(d.order_reference)}</PrivacyMask> ·{' '}
                                <PrivacyMask>{formatPi(String(d.amountPi || '0'))}</PrivacyMask> · {String(d.reason_category)}
                              </div>
                              <div className="text-[#9AA3B5]">Buyer: {String(d.buyer_email)}</div>
                            </div>
                            <StatusText tone="bad">{humanizeStatus(d.status)}</StatusText>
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
                                placeholder="Enter response or delivery tracking proof..."
                                value={disputeResponses[String(d.id)] || ''}
                                onChange={(e) =>
                                  setDisputeResponses((prev) => ({ ...prev, [String(d.id)]: e.target.value }))
                                }
                                className="flex-1 min-h-[40px] rounded-md border border-white/15 bg-[#0B0D12] px-3 py-2 text-xs text-[#F1F3F7]"
                              />
                              <Button type="button" size="sm" onClick={() => handleRespondDispute(String(d.id))}>
                                Submit Response
                              </Button>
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

          {section === 'stores' && (
            <div className="space-y-6">
              <form onSubmit={handleConnectStore} className="rounded-lg border border-white/10 bg-[#121620] p-6 space-y-4">
                <h2 className="font-display text-lg font-semibold text-[#F1F3F7]">Connect Storefront</h2>
                <p className="text-xs text-[#9AA3B5]">
                  Register your WooCommerce website or custom e-commerce storefront to connect API checkout.
                </p>
                <div className="grid grid-cols-1 gap-4 md:grid-cols-3">
                  <input
                    required
                    placeholder="Store Name"
                    value={storeName}
                    onChange={(e) => setStoreName(e.target.value)}
                    className="min-h-[42px] rounded-md border border-white/15 bg-[#0B0D12] px-3 py-2 text-xs text-[#F1F3F7]"
                  />
                  <select
                    value={storePlatform}
                    onChange={(e) => setStorePlatform(e.target.value)}
                    className="min-h-[42px] rounded-md border border-white/15 bg-[#0B0D12] px-3 py-2 text-xs text-[#F1F3F7]"
                  >
                    <option value="WOOCOMMERCE">WooCommerce</option>
                    <option value="SHOPIFY">Shopify</option>
                    <option value="OPENCART">OpenCart</option>
                    <option value="MAGENTO">Magento</option>
                    <option value="CUSTOM_JS">Custom JS Storefront</option>
                    <option value="CUSTOM_PHP">Custom PHP Storefront</option>
                  </select>
                  <input
                    required
                    type="url"
                    placeholder="https://yourstore.com"
                    value={storeUrl}
                    onChange={(e) => setStoreUrl(e.target.value)}
                    className="min-h-[42px] rounded-md border border-white/15 bg-[#0B0D12] px-3 py-2 text-xs text-[#F1F3F7]"
                  />
                </div>
                <Button type="submit">Connect Store (Testnet)</Button>
              </form>

              <div className="rounded-lg border border-white/10 bg-[#121620] p-6 space-y-3">
                <div className="flex items-center justify-between">
                  <h3 className="font-display text-base font-semibold text-[#F1F3F7]">Connected Storefronts</h3>
                  <Button type="button" variant="ghost" size="sm" onClick={() => onNavigate('woocommerce')}>
                    WooCommerce Setup Guide &rarr;
                  </Button>
                </div>
                {stores.length === 0 ? (
                  <p className="text-xs text-[#9AA3B5]">No storefronts connected yet.</p>
                ) : (
                  stores.map((s) => (
                    <div key={String(s.id)} className="flex flex-wrap items-center justify-between gap-2 border-b border-white/5 py-2.5 text-xs">
                      <div>
                        <div className="font-semibold text-[#F1F3F7]">{String(s.store_name)}</div>
                        <div className="font-mono text-[#9AA3B5]">
                          {String(s.platform)} · {String(s.store_url)}
                        </div>
                      </div>
                      <StatusText tone="gold">
                        {String(s.environment)} · {humanizeStatus(s.integration_status)}
                      </StatusText>
                    </div>
                  ))
                )}
              </div>
            </div>
          )}

          {section === 'developers' && (
            <div className="space-y-6">
              <form onSubmit={handleCreateKey} className="rounded-lg border border-white/10 bg-[#121620] p-6 space-y-4">
                <div className="flex items-center gap-2 text-base font-semibold text-[#F1F3F7]">
                  <KeyRound className="h-4 w-4 text-[#D4AF37]" />
                  <span>Merchant API Keys</span>
                </div>
                <div className="flex flex-col gap-3 sm:flex-row">
                  <input
                    required
                    value={keyLabel}
                    onChange={(e) => setKeyLabel(e.target.value)}
                    className="flex-1 min-h-[42px] rounded-md border border-white/15 bg-[#0B0D12] px-3 py-2 text-xs text-[#F1F3F7]"
                  />
                  <Button type="submit">Generate Key</Button>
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
                        <StatusText tone={k.is_active ? 'good' : 'bad'}>
                          {k.is_active ? 'Active' : 'Revoked'}
                        </StatusText>
                        {Boolean(k.is_active) && (
                          <Button
                            type="button"
                            variant="danger"
                            size="sm"
                            onClick={() =>
                              setConfirmState({
                                open: true,
                                title: 'Revoke Merchant API Key',
                                message: `Revoke "${String(k.label)}" (${String(k.key_prefix)}...)? Connected WooCommerce or custom stores using this key will stop authenticating immediately.`,
                                confirmLabel: 'Revoke API Key',
                                danger: true,
                                action: () => handleRevokeKey(String(k.id)),
                              })
                            }
                          >
                            Revoke
                          </Button>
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
                    <h3 className="font-display text-base font-semibold text-[#F1F3F7]">Webhook Endpoints</h3>
                  </div>
                  <span className="text-[11px] text-[#9AA3B5]">HTTPS · HMAC-SHA256</span>
                </div>
                <div className="flex flex-col gap-3 sm:flex-row">
                  <input
                    required
                    type="url"
                    value={webhookUrl}
                    onChange={(e) => setWebhookUrl(e.target.value)}
                    className="flex-1 min-h-[42px] rounded-md border border-white/15 bg-[#0B0D12] px-3 py-2 font-mono text-xs text-[#F1F3F7]"
                  />
                  <Button type="submit" variant="secondary">
                    Add Endpoint
                  </Button>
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
                        <Button type="button" variant="secondary" size="sm" onClick={() => handleTestWebhook(String(w.id))}>
                          Send Test
                        </Button>
                        <Button
                          type="button"
                          variant="danger"
                          size="sm"
                          aria-label="Delete Webhook Endpoint"
                          onClick={() =>
                            setConfirmState({
                              open: true,
                              title: 'Remove Webhook Endpoint',
                              message: `Delete outbound webhook endpoint ${String(w.url)}? Payment notifications will stop immediately.`,
                              confirmLabel: 'Delete Endpoint',
                              danger: true,
                              action: () => handleDeleteWebhook(String(w.id)),
                            })
                          }
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </Button>
                      </div>
                    </div>
                  ))}
                </div>
              </form>

              <div className="rounded-lg border border-white/10 bg-[#121620] p-6 space-y-3">
                <h3 className="font-display text-base font-semibold text-[#F1F3F7]">Recent Webhook Deliveries</h3>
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
                          <th className="py-2">Details</th>
                          <th className="py-2">Time</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-white/5 font-mono">
                        {webhookLogs.map((log) => (
                          <tr key={String(log.id)}>
                            <td className="py-2 text-[#F1F3F7]">{String(log.event_type)}</td>
                            <td
                              className={`py-2 ${
                                log.delivery_status === 'DELIVERED'
                                  ? 'text-emerald-300'
                                  : log.delivery_status === 'FAILED'
                                    ? 'text-red-300'
                                    : 'text-[#D4AF37]'
                              }`}
                            >
                              {humanizeStatus(log.delivery_status)}
                            </td>
                            <td className="py-2 text-[#9AA3B5]">{log.http_status ? String(log.http_status) : '—'}</td>
                            <td className="py-2 text-[#9AA3B5] max-w-xs truncate">{String(log.last_error || 'OK')}</td>
                            <td className="py-2 text-[#7E8799]">{formatDateTime(log.created_at)}</td>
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
                  <h2 className="font-display text-lg font-semibold text-[#F1F3F7]">Create Recurring Billing Plan</h2>
                </div>
                <p className="text-xs text-[#9AA3B5]">
                  Create subscription plans and bill customers with Pi invoice orders.
                </p>
                <div className="grid grid-cols-1 gap-4 md:grid-cols-3">
                  <input
                    required
                    placeholder="Plan Name (e.g. Monthly Cloud Hosting)"
                    value={planName}
                    onChange={(e) => setPlanName(e.target.value)}
                    className="min-h-[42px] rounded-md border border-white/15 bg-[#0B0D12] px-3 py-2 text-xs text-[#F1F3F7]"
                  />
                  <select
                    value={planInterval}
                    onChange={(e) => setPlanInterval(e.target.value as typeof planInterval)}
                    className="min-h-[42px] rounded-md border border-white/15 bg-[#0B0D12] px-3 py-2 text-xs text-[#F1F3F7]"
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
                    className="min-h-[42px] rounded-md border border-white/15 bg-[#0B0D12] px-3 py-2 font-mono text-xs text-[#F1F3F7]"
                  />
                </div>
                <input
                  placeholder="Optional billing terms or deliverable description"
                  value={planDesc}
                  onChange={(e) => setPlanDesc(e.target.value)}
                  className="w-full min-h-[42px] rounded-md border border-white/15 bg-[#0B0D12] px-3 py-2 text-xs text-[#F1F3F7]"
                />
                <Button type="submit">Create Recurring Plan</Button>
              </form>

              <div className="rounded-lg border border-white/10 bg-[#121620] p-6 space-y-3">
                <h3 className="font-display text-base font-semibold text-[#F1F3F7]">Configured Plans</h3>
                {recurringPlans.length === 0 ? (
                  <p className="text-xs text-[#9AA3B5]">No recurring plans created yet.</p>
                ) : (
                  <div className="divide-y divide-white/5 text-xs">
                    {recurringPlans.map((pl) => (
                      <div key={String(pl.id)} className="flex flex-wrap items-center justify-between gap-3 py-2.5">
                        <div className="space-y-0.5">
                          <div className="font-semibold text-[#F1F3F7]">{String(pl.plan_name)}</div>
                          <div className="font-mono text-[#9AA3B5]">
                            {formatPi(String(pl.amountPi))} · {String(pl.interval)} · {pl.is_active ? 'Active' : 'Paused'}
                          </div>
                        </div>
                        <Button
                          type="button"
                          variant="secondary"
                          size="sm"
                          onClick={() => handleTogglePlanActive(String(pl.id), Boolean(pl.is_active))}
                        >
                          {pl.is_active ? 'Pause Plan' : 'Activate Plan'}
                        </Button>
                      </div>
                    ))}
                  </div>
                )}
              </div>

              <form onSubmit={handleEnrollSubscription} className="rounded-lg border border-white/10 bg-[#121620] p-6 space-y-4">
                <h3 className="font-display text-base font-semibold text-[#F1F3F7]">Issue Customer Invoice</h3>
                <div className="grid grid-cols-1 gap-4 md:grid-cols-3">
                  <select
                    required
                    value={subPlanId}
                    onChange={(e) => setSubPlanId(e.target.value)}
                    className="min-h-[42px] rounded-md border border-white/15 bg-[#0B0D12] px-3 py-2 text-xs text-[#F1F3F7]"
                  >
                    <option value="">Select recurring plan...</option>
                    {recurringPlans
                      .filter((pl) => Boolean(pl.is_active))
                      .map((pl) => (
                        <option key={String(pl.id)} value={String(pl.id)}>
                          {String(pl.plan_name)} ({formatPi(String(pl.amountPi))} / {String(pl.interval)})
                        </option>
                      ))}
                  </select>
                  <input
                    required
                    type="email"
                    placeholder="Customer Email"
                    value={subCustomerEmail}
                    onChange={(e) => setSubCustomerEmail(e.target.value)}
                    className="min-h-[42px] rounded-md border border-white/15 bg-[#0B0D12] px-3 py-2 text-xs text-[#F1F3F7]"
                  />
                  <input
                    placeholder="Customer Pi Wallet (optional)"
                    value={subCustomerWallet}
                    onChange={(e) => setSubCustomerWallet(e.target.value)}
                    className="min-h-[42px] rounded-md border border-white/15 bg-[#0B0D12] px-3 py-2 font-mono text-xs text-[#F1F3F7]"
                  />
                </div>
                <label className="flex items-center gap-2 text-xs text-[#A3ACBE] cursor-pointer">
                  <input
                    type="checkbox"
                    checked={issueInitialInvoice}
                    onChange={(e) => setIssueInitialInvoice(e.target.checked)}
                    className="accent-[#D4AF37]"
                  />
                  <span>Generate first invoice immediately</span>
                </label>
                <Button type="submit">Enroll Customer &amp; Issue Invoice</Button>
              </form>

              <div className="rounded-lg border border-white/10 bg-[#121620] p-6 space-y-3">
                <h3 className="font-display text-base font-semibold text-[#F1F3F7]">Customer Subscriptions</h3>
                {customerSubscriptions.length === 0 ? (
                  <p className="text-xs text-[#9AA3B5]">No customers enrolled yet.</p>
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
                            <td className="py-2.5 pr-4 text-right text-[#D4AF37] tabular-nums whitespace-nowrap">
                              {formatPi(String(sub.amountPi))}
                            </td>
                            <td className="py-2.5 pr-4 text-[#9AA3B5] tabular-nums">{String(sub.cycles_billed ?? 0)}</td>
                            <td className="py-2.5 pr-4 text-[#9AA3B5] tabular-nums whitespace-nowrap">
                              {String(sub.next_billing_at).slice(0, 10)}
                            </td>
                            <td className="py-2.5 pr-4 text-[#D1D7E3] whitespace-nowrap">{humanizeStatus(sub.status)}</td>
                            <td className="py-2.5 text-right space-x-2 whitespace-nowrap font-sans">
                              {sub.status === 'ACTIVE' && (
                                <>
                                  <button
                                    type="button"
                                    onClick={() => handleGenerateNextInvoice(String(sub.id))}
                                    className="text-xs font-semibold text-[#D4AF37] hover:underline cursor-pointer"
                                  >
                                    Issue Invoice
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
                                  onClick={() =>
                                    setConfirmState({
                                      open: true,
                                      title: 'Cancel Customer Subscription',
                                      message: `Cancel recurring billing for ${String(sub.customer_email)}? Future billing stops immediately.`,
                                      confirmLabel: 'Cancel Subscription',
                                      danger: true,
                                      action: () => handleUpdateSubscriptionStatus(String(sub.id), 'CANCELLED'),
                                    })
                                  }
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
                <h3 className="font-display text-base font-semibold text-[#F1F3F7]">Issued Invoices</h3>
                {recurringInvoices.length === 0 ? (
                  <p className="text-xs text-[#9AA3B5]">No invoices issued yet.</p>
                ) : (
                  <div className="overflow-x-auto">
                    <table className="w-full text-left text-xs">
                      <thead className="border-b border-white/10 text-[#9AA3B5]">
                        <tr>
                          <th className="py-2 pr-4">Invoice Ref</th>
                          <th className="py-2 pr-4">Customer</th>
                          <th className="py-2 pr-4">Cycle</th>
                          <th className="py-2 pr-4 text-right">Amount</th>
                          <th className="py-2 pr-4">Status</th>
                          <th className="py-2">Payment</th>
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
                              <PrivacyMask>{formatPi(String(inv.totalPi))}</PrivacyMask>
                            </td>
                            <td className="py-2.5 pr-4 text-[#D1D7E3] whitespace-nowrap">{humanizeStatus(inv.status)}</td>
                            <td className="py-2.5 text-[#9AA3B5] whitespace-nowrap">
                              {humanizeStatus(inv.payment_status || 'AWAITING_CHECKOUT')}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>
            </div>
          )}

          {section === 'quick-send' && (
            <div className="space-y-6">
              <div className="rounded-lg border border-white/10 bg-[#121620] p-6 space-y-4">
                <div>
                  <h2 className="font-display text-lg font-semibold text-[#F1F3F7]">Quick Send Payment Request</h2>
                  <p className="text-xs text-[#9AA3B5]">
                    {custodialA2uEnabled
                      ? 'Custodial payout mode enabled: dispatches queue for Pi App-to-User settlement.'
                      : 'Creates a tracked Pi payment request awaiting customer or partner confirmation.'}
                  </p>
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
                        className="w-full min-h-[42px] rounded-md border border-white/15 bg-[#0B0D12] px-3 py-2 font-mono text-xs text-[#F1F3F7] focus:border-[#D4AF37] focus:outline-none"
                      />
                    </label>
                    <label className="block space-y-1.5">
                      <span className="block text-[11px] font-medium text-[#A3ACBE]">Recipient Label</span>
                      <input
                        placeholder="e.g. Verified Logistics Partner"
                        value={qsLabel}
                        onChange={(e) => setQsLabel(e.target.value)}
                        className="w-full min-h-[42px] rounded-md border border-white/15 bg-[#0B0D12] px-3 py-2 text-xs text-[#F1F3F7] focus:border-[#D4AF37] focus:outline-none"
                      />
                    </label>
                    <label className="block space-y-1.5">
                      <span className="block text-[11px] font-medium text-[#A3ACBE]">Recipient Email (Optional)</span>
                      <input
                        type="email"
                        placeholder="recipient@example.com"
                        value={qsEmail}
                        onChange={(e) => setQsEmail(e.target.value)}
                        className="w-full min-h-[42px] rounded-md border border-white/15 bg-[#0B0D12] px-3 py-2 text-xs text-[#F1F3F7] focus:border-[#D4AF37] focus:outline-none"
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
                        className="w-full min-h-[42px] rounded-md border border-white/15 bg-[#0B0D12] px-3 py-2 font-mono text-xs text-[#F1F3F7] focus:border-[#D4AF37] focus:outline-none"
                      />
                    </label>
                  </div>
                  <label className="block space-y-1.5">
                    <span className="block text-[11px] font-medium text-[#A3ACBE]">Memo / Reference</span>
                    <input
                      maxLength={240}
                      value={qsMemo}
                      onChange={(e) => setQsMemo(e.target.value)}
                      className="w-full min-h-[42px] rounded-md border border-white/15 bg-[#0B0D12] px-3 py-2 text-xs text-[#F1F3F7] focus:border-[#D4AF37] focus:outline-none"
                    />
                  </label>
                  {needsQsStepUp && (
                    <div className="rounded-md border border-[#D4AF37]/40 bg-[#D4AF37]/10 p-3.5 flex flex-wrap items-center justify-between gap-3 text-xs">
                      <div className="flex items-center gap-2 text-[#F1F3F7]">
                        <Fingerprint className="h-4 w-4 text-[#D4AF37] shrink-0" />
                        <span>Dispatches of 100 Pi or more require biometric confirmation.</span>
                      </div>
                      <Button type="button" size="sm" disabled={biometricBusy} onClick={handleMerchantStepUp}>
                        {biometricBusy ? 'Verifying...' : 'Confirm Passkey'}
                      </Button>
                    </div>
                  )}

                  <Button type="submit">
                    <Send className="h-3.5 w-3.5" />
                    <span>Send Request</span>
                  </Button>
                </form>
              </div>

              <div className="rounded-lg border border-white/10 bg-[#121620] p-6 space-y-4">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <Star className="h-4 w-4 text-[#D4AF37] fill-current shrink-0" />
                    <h3 className="font-display text-base font-semibold text-[#F1F3F7]">Saved Wallet Bookmarks</h3>
                  </div>
                  <span className="font-mono text-xs text-[#9AA3B5] tabular-nums">{favoriteWallets.length} saved</span>
                </div>

                <form onSubmit={handleAddFavoriteWallet} className="grid grid-cols-1 gap-3 sm:grid-cols-12">
                  <input
                    required
                    placeholder="Pi wallet address to bookmark..."
                    value={favAddressInput}
                    onChange={(e) => setFavAddressInput(e.target.value)}
                    className="sm:col-span-6 min-h-[42px] rounded-md border border-white/15 bg-[#0B0D12] px-3 py-2 font-mono text-xs text-[#F1F3F7]"
                  />
                  <input
                    placeholder="Label (e.g. Supplier A)"
                    value={favLabelInput}
                    onChange={(e) => setFavLabelInput(e.target.value)}
                    className="sm:col-span-4 min-h-[42px] rounded-md border border-white/15 bg-[#0B0D12] px-3 py-2 text-xs text-[#F1F3F7]"
                  />
                  <Button type="submit" variant="secondary" className="sm:col-span-2">
                    Save
                  </Button>
                </form>

                {favoriteWallets.length === 0 ? (
                  <p className="text-xs text-[#9AA3B5]">No saved wallets yet.</p>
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
                          <Button
                            type="button"
                            variant="secondary"
                            size="sm"
                            onClick={() => {
                              setQsAddress(String(fw.wallet_address));
                              setQsLabel(String(fw.label || fw.business_name || ''));
                            }}
                          >
                            Use Address
                          </Button>
                          <Button
                            type="button"
                            variant="ghost"
                            size="sm"
                            aria-label={`Remove ${String(fw.wallet_address)}`}
                            onClick={() => handleRemoveFavoriteWallet(String(fw.wallet_address))}
                          >
                            <Trash2 className="h-3.5 w-3.5 text-red-300" />
                          </Button>
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>

              <div className="rounded-lg border border-white/10 bg-[#121620] p-6 space-y-3">
                <h3 className="font-display text-base font-semibold text-[#F1F3F7]">Recent Quick Send History</h3>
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
                              <PrivacyMask>{formatPi(String(q.amountPi))}</PrivacyMask>
                            </td>
                            <td className="py-2.5 pr-4 text-[#9AA3B5] whitespace-nowrap">{String(q.mode)}</td>
                            <td className="py-2.5 pr-4 text-[#D1D7E3] whitespace-nowrap">
                              {humanizeStatus(q.order_status || q.status)}
                            </td>
                            <td className="py-2.5 text-[#7E8799] tabular-nums whitespace-nowrap">
                              {formatDateTime(q.created_at)}
                            </td>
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
                    <h2 className="font-display text-base font-semibold text-[#F1F3F7]">Account Security Summary</h2>
                  </div>
                  <StatusText tone={kybStatus === 'VERIFIED' ? 'good' : 'gold'}>
                    {humanizeStatus(kybStatus)}
                  </StatusText>
                </div>
                <div className="grid grid-cols-2 gap-3 sm:grid-cols-4 text-xs">
                  <div className="rounded-md border border-white/10 bg-[#0B0D12] p-3">
                    <div className="text-[#7E8799]">Email</div>
                    <div className={`mt-1 font-mono font-semibold ${user.email ? (user.emailVerified ? 'text-emerald-300' : 'text-amber-300') : 'text-emerald-300'}`}>
                      {user.email ? (user.emailVerified ? 'Verified' : 'Unverified') : 'Pi OAuth'}
                    </div>
                  </div>
                  <div className="rounded-md border border-white/10 bg-[#0B0D12] p-3">
                    <div className="text-[#7E8799]">Two-Factor Auth</div>
                    <div className={`mt-1 font-mono font-semibold ${mfaEnabledState ? 'text-emerald-300' : 'text-amber-300'}`}>
                      {mfaEnabledState ? 'Active' : 'Disabled'}
                    </div>
                  </div>
                  <div className="rounded-md border border-white/10 bg-[#0B0D12] p-3">
                    <div className="text-[#7E8799]">Active Sessions</div>
                    <div className="mt-1 font-mono font-semibold text-[#F1F3F7] tabular-nums">{sessions.length}</div>
                  </div>
                  <div className="rounded-md border border-white/10 bg-[#0B0D12] p-3">
                    <div className="text-[#7E8799]">Session Protection</div>
                    <div className="mt-1 font-mono font-semibold text-emerald-300">Encrypted</div>
                  </div>
                </div>
              </div>

              {/* Subscription Plan Tier Selector */}
              <div className="rounded-lg border border-white/10 bg-[#121620] p-6 space-y-4">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <h2 className="font-display text-lg font-semibold text-[#F1F3F7]">Merchant Plan &amp; Fee Tier</h2>
                    <p className="text-xs text-[#9AA3B5]">
                      Current plan: <strong className="text-[#D4AF37]">{String(merchant.plan_tier || 'FREE')}</strong>. Upgrade or downgrade anytime.
                    </p>
                  </div>
                </div>
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
                  {(
                    [
                      { id: 'FREE', name: 'Free', fee: '2.0% fee', price: '$0/mo' },
                      { id: 'STARTER', name: 'Starter', fee: '1.25% fee', price: '$19/mo' },
                      { id: 'PROFESSIONAL', name: 'Professional', fee: '0.75% fee', price: '$49/mo' },
                      { id: 'ENTERPRISE', name: 'Enterprise', fee: '0.40% fee', price: 'Custom' },
                    ] as const
                  ).map((tier) => {
                    const isCurrent = String(merchant.plan_tier || 'FREE') === tier.id;
                    return (
                      <div
                        key={tier.id}
                        className={`rounded-md border p-4 space-y-2 ${
                          isCurrent ? 'border-[#D4AF37] bg-[#D4AF37]/10' : 'border-white/10 bg-[#0B0D12]'
                        }`}
                      >
                        <div className="font-display text-sm font-semibold text-[#F1F3F7]">{tier.name}</div>
                        <div className="font-mono text-xs text-[#D4AF37]">{tier.fee}</div>
                        <div className="text-xs text-[#9AA3B5]">{tier.price}</div>
                        <Button
                          type="button"
                          variant={isCurrent ? 'secondary' : 'primary'}
                          size="sm"
                          disabled={isCurrent || planBusy}
                          onClick={() => handleChangePlanTier(tier.id)}
                          className="w-full mt-2"
                        >
                          {isCurrent ? 'Current Plan' : 'Select Plan'}
                        </Button>
                      </div>
                    );
                  })}
                </div>
              </div>

              <form onSubmit={handleUpdateProfile} className="rounded-lg border border-white/10 bg-[#121620] p-6 space-y-4">
                <h2 className="font-display text-lg font-semibold text-[#F1F3F7]">Business Profile &amp; Public Pi Wallet</h2>
                <p className="text-xs text-[#9AA3B5]">
                  Displayed on verified buyer receipts and order records.
                </p>
                <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                  <input
                    placeholder="Pi Public App Wallet (e.g. G... or @merchant)"
                    value={profWalletPublic}
                    onChange={(e) => setProfWalletPublic(e.target.value)}
                    className="min-h-[42px] rounded-md border border-white/15 bg-[#0B0D12] px-3 py-2 font-mono text-xs text-[#F1F3F7] sm:col-span-2"
                  />
                  <input
                    type="email"
                    placeholder="Support Email"
                    value={profSupportEmail}
                    onChange={(e) => setProfSupportEmail(e.target.value)}
                    className="min-h-[42px] rounded-md border border-white/15 bg-[#0B0D12] px-3 py-2 text-xs text-[#F1F3F7]"
                  />
                  <input
                    placeholder="Country / Jurisdiction"
                    value={profCountry}
                    onChange={(e) => setProfCountry(e.target.value)}
                    className="min-h-[42px] rounded-md border border-white/15 bg-[#0B0D12] px-3 py-2 text-xs text-[#F1F3F7]"
                  />
                  <input
                    type="url"
                    placeholder="Storefront Website URL (optional)"
                    value={profWebsiteUrl}
                    onChange={(e) => setProfWebsiteUrl(e.target.value)}
                    className="min-h-[42px] rounded-md border border-white/15 bg-[#0B0D12] px-3 py-2 text-xs text-[#F1F3F7] sm:col-span-2"
                  />
                </div>
                <Button type="submit">Save Profile &amp; Wallet</Button>
              </form>

              <form onSubmit={handleSubmitKyb} className="rounded-lg border border-white/10 bg-[#121620] p-6 space-y-4">
                <h2 className="font-display text-lg font-semibold text-[#F1F3F7]">Business Verification (KYB)</h2>
                <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                  <input
                    required
                    placeholder="Business Registration / Tax Reference"
                    value={kybDoc}
                    onChange={(e) => setKybDoc(e.target.value)}
                    className="min-h-[42px] rounded-md border border-white/15 bg-[#0B0D12] px-3 py-2 text-xs text-[#F1F3F7]"
                  />
                  <input
                    required
                    placeholder="Jurisdiction (e.g. US, SG, DE)"
                    value={kybJurisdiction}
                    onChange={(e) => setKybJurisdiction(e.target.value)}
                    className="min-h-[42px] rounded-md border border-white/15 bg-[#0B0D12] px-3 py-2 text-xs text-[#F1F3F7]"
                  />
                </div>
                <Button type="submit">Submit for Review</Button>
              </form>

              <div className="grid grid-cols-1 gap-6 md:grid-cols-2">
                <div className="rounded-lg border border-white/10 bg-[#121620] p-6 space-y-4">
                  <div className="flex items-center justify-between gap-2">
                    <h3 className="font-display text-base font-semibold text-[#F1F3F7]">Two-Factor Authentication</h3>
                    {user.role === 'MERCHANT' && <StatusText tone="good">REQUIRED</StatusText>}
                  </div>
                  {mfaEnabledState && (
                    <div className="text-xs text-emerald-300">
                      Authenticator 2FA is active on your merchant account.
                    </div>
                  )}
                  <Button type="button" variant="secondary" onClick={handleSetupMfa}>
                    <QrCode className="h-3.5 w-3.5 text-[#D4AF37]" />
                    <span>{mfaEnabledState ? 'Rotate 2FA Secret' : 'Generate 2FA QR Code'}</span>
                  </Button>
                  {mfaSecret && (
                    <form onSubmit={handleEnableMfa} className="space-y-3 rounded-md border border-white/10 bg-[#0B0D12] p-3">
                      {mfaQrUrl && (
                        <img src={mfaQrUrl} alt="TOTP 2FA QR Code" className="h-36 w-36 rounded bg-white p-1.5" />
                      )}
                      <div className="font-mono text-xs text-[#D4AF37] break-all">Secret: {mfaSecret}</div>
                      <div className="flex gap-2">
                        <input
                          required
                          maxLength={6}
                          placeholder="6-digit code"
                          value={mfaCode}
                          onChange={(e) => setMfaCode(e.target.value)}
                          className="flex-1 min-h-[40px] rounded-md border border-white/15 bg-[#121620] px-3 py-2 font-mono text-xs text-[#F1F3F7]"
                        />
                        <Button type="submit" size="sm">Confirm</Button>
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
                        className="w-full min-h-[40px] rounded-md border border-white/15 bg-[#0B0D12] px-3 py-2 text-xs text-[#F1F3F7]"
                      />
                      <div className="flex gap-2">
                        <input
                          required
                          maxLength={6}
                          placeholder="Current 6-digit MFA code"
                          value={disableMfaCode}
                          onChange={(e) => setDisableMfaCode(e.target.value)}
                          className="flex-1 min-h-[40px] rounded-md border border-white/15 bg-[#0B0D12] px-3 py-2 font-mono text-xs text-[#F1F3F7]"
                        />
                        <Button type="submit" variant="danger" size="sm">Disable MFA</Button>
                      </div>
                    </form>
                  )}
                </div>

                <form onSubmit={handleMerchantChangePassword} className="rounded-lg border border-white/10 bg-[#121620] p-6 space-y-3">
                  <h3 className="font-display text-base font-semibold text-[#F1F3F7]">Update Password</h3>
                  <input
                    required
                    type="password"
                    placeholder="Current Password"
                    value={changePwCurrent}
                    onChange={(e) => setChangePwCurrent(e.target.value)}
                    className="w-full min-h-[42px] rounded-md border border-white/15 bg-[#0B0D12] px-3 py-2 text-xs text-[#F1F3F7]"
                  />
                  <input
                    required
                    type="password"
                    minLength={8}
                    placeholder="New Password (upper, lower & number)"
                    value={changePwNext}
                    onChange={(e) => setChangePwNext(e.target.value)}
                    className="w-full min-h-[42px] rounded-md border border-white/15 bg-[#0B0D12] px-3 py-2 text-xs text-[#F1F3F7]"
                  />
                  <Button type="submit">Update Password</Button>
                </form>
              </div>

              <div className="rounded-lg border border-white/10 bg-[#121620] p-6 space-y-4">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <Fingerprint className="h-4 w-4 text-[#D4AF37]" />
                    <h3 className="font-display text-base font-semibold text-[#F1F3F7]">Biometric Passkeys</h3>
                  </div>
                  {webauthnCreds.length > 0 && (
                    <div className="flex items-center gap-2">
                      <StatusText tone={stepUpActive ? 'good' : 'warn'}>
                        {stepUpActive ? 'HIGH-VALUE APPROVAL ACTIVE' : 'REQUIRED FOR >=100 PI'}
                      </StatusText>
                      {!stepUpActive && (
                        <Button type="button" variant="secondary" size="sm" disabled={biometricBusy} onClick={handleMerchantStepUp}>
                          Verify Passkey
                        </Button>
                      )}
                    </div>
                  )}
                </div>
                <form onSubmit={handleMerchantEnrollWebAuthn} className="flex flex-col gap-3 sm:flex-row">
                  <input
                    required
                    minLength={2}
                    placeholder="Passkey Label"
                    value={deviceLabel}
                    onChange={(e) => setDeviceLabel(e.target.value)}
                    className="flex-1 min-h-[42px] rounded-md border border-white/15 bg-[#0B0D12] px-3 py-2 text-xs text-[#F1F3F7]"
                  />
                  <Button type="submit" disabled={biometricBusy}>
                    {biometricBusy ? 'Waiting for Device...' : 'Add Passkey'}
                  </Button>
                </form>
                {webauthnCreds.length > 0 && (
                  <div className="divide-y divide-white/5 text-xs">
                    {webauthnCreds.map((c) => (
                      <div key={c.id} className="flex items-center justify-between py-2">
                        <div>
                          <div className="text-[#F1F3F7] font-medium">{c.deviceLabel}</div>
                          <div className="font-mono text-[11px] text-[#7E8799]">
                            {c.deviceType} · {formatDateTime(c.createdAt)}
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
                              message: `Remove "${c.deviceLabel}" from your merchant account?`,
                              confirmLabel: 'Remove Passkey',
                              danger: true,
                              action: () => handleMerchantDeleteWebAuthn(c.id),
                            })
                          }
                        >
                          Remove
                        </Button>
                      </div>
                    ))}
                  </div>
                )}
              </div>

              <div className="rounded-lg border border-white/10 bg-[#121620] p-6 space-y-3">
                <h3 className="font-display text-base font-semibold text-[#F1F3F7]">Active Device Sessions</h3>
                <div className="divide-y divide-white/5 text-xs">
                  {sessions.map((s) => (
                    <div key={s.id} className="flex items-center justify-between gap-2 py-2.5">
                      <div className="min-w-0">
                        <div className="font-mono text-[#F1F3F7]">
                          {s.ipAddress} {s.isCurrent ? '(Current)' : ''}
                        </div>
                        <div className="text-[11px] text-[#7E8799] truncate">{s.userAgent}</div>
                      </div>
                      <Button type="button" variant="ghost" size="sm" onClick={() => handleRevokeSession(s.id)}>
                        Revoke
                      </Button>
                    </div>
                  ))}
                </div>
              </div>

              <IdleTimeoutPreferenceControl serverPolicy={idlePolicy} />
            </div>
          )}

          {section === 'audit' && (
            <div className="rounded-lg border border-white/10 bg-[#121620] p-6 space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div>
                  <h2 className="font-display text-lg font-semibold text-[#F1F3F7]">Merchant Activity Audit Trail</h2>
                  <p className="text-xs text-[#9AA3B5]">
                    Tamper-evident SHA-256 hash-chained log of sensitive store, key, and order events.
                  </p>
                </div>
                <Button
                  type="button"
                  variant="secondary"
                  size="sm"
                  onClick={() => downloadAuditCsv('merchant-immutable-audit-log.csv', filteredMerchantAuditLogs)}
                >
                  <Download className="h-3.5 w-3.5" />
                  <span>Export CSV</span>
                </Button>
              </div>

              <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                <div className="relative sm:col-span-2">
                  <Search className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[#7E8799]" />
                  <input
                    placeholder="Search action, IP address, or change description..."
                    value={auditSearch}
                    onChange={(e) => setAuditSearch(e.target.value)}
                    className="w-full min-h-[40px] rounded-md border border-white/15 bg-[#0B0D12] pl-9 pr-3 py-2 text-xs text-[#F1F3F7]"
                  />
                </div>
                <select
                  value={auditActionFilter}
                  onChange={(e) => setAuditActionFilter(e.target.value)}
                  className="min-h-[40px] rounded-md border border-white/15 bg-[#0B0D12] px-3 py-2 text-xs text-[#F1F3F7]"
                >
                  <option value="">All Actions</option>
                  {Array.from(new Set(activityLogs.map((l) => l.action))).map((act) => (
                    <option key={act} value={act}>
                      {act}
                    </option>
                  ))}
                </select>
              </div>

              <div className="overflow-x-auto">
                <table className="w-full text-left text-xs">
                  <thead className="border-b border-white/10 text-[#9AA3B5]">
                    <tr>
                      <th className="py-2 pr-3">Time</th>
                      <th className="py-2 pr-3">Action</th>
                      <th className="py-2 pr-3">Details</th>
                      <th className="py-2 pr-3">IP Address</th>
                      <th className="py-2">Hash Proof</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-white/5">
                    {filteredMerchantAuditLogs.map((log) => (
                      <tr key={log.id}>
                        <td className="py-2.5 pr-3 text-[#7E8799] whitespace-nowrap">{formatDateTime(log.created_at)}</td>
                        <td className="py-2.5 pr-3 font-mono text-[#D4AF37] whitespace-nowrap">{log.action}</td>
                        <td className="py-2.5 pr-3 text-[#D1D7E3]">
                          <div>{log.nature_of_change || `${log.entity_type}:${log.entity_id}`}</div>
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
