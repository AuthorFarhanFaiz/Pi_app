import { useEffect, useState } from 'react';
import {
  Bell,
  CalendarClock,
  CheckCircle2,
  Circle,
  Copy,
  Download,
  ExternalLink,
  Eye,
  Fingerprint,
  KeyRound,
  Package,
  QrCode,
  RefreshCw,
  RotateCcw,
  Search,
  Send,
  ShieldCheck,
  Star,
  Store,
  Trash2,
  Truck,
  Upload,
  Webhook,
} from 'lucide-react';
import {
  startAuthentication,
  startRegistration,
} from '@simplewebauthn/browser';
import { getAllowedMerchantNextStages, STAGE_LABELS } from '../../packages/shared/src/order-lifecycle';
import { OrderLifecycleStage } from '../../packages/shared/src/types';
import {
  buildPiBlockExplorerTxUrl,
  getPiNetworkDisplayLabel,
  PI_BLOCK_EXPLORER_HOME,
} from '../../packages/shared/src/blockchain';
import { SUBSCRIPTION_PLANS } from '../../packages/shared/src/pi-constants';
import { ApiError, apiRequest, asArray, setCsrfToken, type AuthUser, type PageRoute } from '../lib/api';
import { formatUserError, formatWebAuthnBrowserError } from '../lib/errors';
import { formatDateTime, formatInteger, formatPi, humanizeStatus } from '../lib/format';
import { usePublicPiConfig } from '../lib/network';
import { detectWebAuthnCapabilities, getNetworkCopy, type WebAuthnCapabilities } from '../lib/pi-sdk';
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
  InputField,
  Modal,
  PageHeader,
  PasswordInput,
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
  description?: string;
  category_id?: string;
  pricePi: string;
  category_name: string;
  quantity_available?: number;
  discount_bps?: number;
  billing_unit?: 'FIXED' | 'HOURLY' | 'MILESTONE';
  delivery_days?: number;
  image_url?: string | null;
  is_active?: number;
  sku?: string | null;
  source_type?: string | null;
  availability_status?: string | null;
}

function downloadMerchantRecoveryCodes(codes: string[], merchantName: string) {
  const body = [
    'PI TRADE CONNECT — MERCHANT 2FA RECOVERY CODES',
    `Merchant: ${merchantName}`,
    `Generated: ${new Date().toISOString()}`,
    '',
    'Store these 10 single-use recovery codes in a secure password manager or offline vault.',
    'Each code can be used once if you lose access to your authenticator app.',
    '',
    ...codes.map((c, idx) => `${String(idx + 1).padStart(2, '0')}. ${c}`),
    '',
  ].join('\n');

  const blob = new Blob([body], { type: 'text/plain;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = 'pi-trade-connect-merchant-recovery-codes.txt';
  a.click();
  URL.revokeObjectURL(url);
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
  const { publicConfig } = usePublicPiConfig();
  const networkCopy = getNetworkCopy(publicConfig?.piNetworkMode);
  const activeStoreEnv = networkCopy.storeEnvironment;
  const activeEnvLabel = networkCopy.isMainnet ? 'Mainnet' : 'Testnet';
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
  const [editingStoreId, setEditingStoreId] = useState<string | null>(null);
  const [editStoreName, setEditStoreName] = useState('');
  const [editStorePlatform, setEditStorePlatform] = useState('WOOCOMMERCE');
  const [editStoreUrl, setEditStoreUrl] = useState('');
  const [editStoreStatus, setEditStoreStatus] = useState<'PENDING' | 'CONNECTED' | 'PAUSED'>('CONNECTED');
  const [editStoreBusy, setEditStoreBusy] = useState(false);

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
  const [listingImageUrl, setListingImageUrl] = useState('');
  const [srvCode, setSrvCode] = useState('');
  const [srvTitle, setSrvTitle] = useState('');
  const [srvDesc, setSrvDesc] = useState('');
  const [srvRatePi, setSrvRatePi] = useState('25');
  const [srvBillingUnit, setSrvBillingUnit] = useState<'FIXED' | 'HOURLY' | 'MILESTONE'>('FIXED');
  const [srvDeliveryDays, setSrvDeliveryDays] = useState(5);

  // Inline listing edit & order fulfillment state
  const [editingListingId, setEditingListingId] = useState<string | null>(null);
  const [editListingType, setEditListingType] = useState<'PRODUCT' | 'SERVICE'>('PRODUCT');
  const [editTitle, setEditTitle] = useState('');
  const [editDesc, setEditDesc] = useState('');
  const [editPricePi, setEditPricePi] = useState('');
  const [editStock, setEditStock] = useState(0);
  const [editBillingUnit, setEditBillingUnit] = useState<'FIXED' | 'HOURLY' | 'MILESTONE'>('FIXED');
  const [editDeliveryDays, setEditDeliveryDays] = useState(5);
  const [editImageUrl, setEditImageUrl] = useState('');
  const [editBusy, setEditBusy] = useState(false);
  const [fulfillTracking, setFulfillTracking] = useState<Record<string, string>>({});
  const [fulfillNotes, setFulfillNotes] = useState<Record<string, string>>({});
  const [fulfillBusyId, setFulfillBusyId] = useState('');
  const [reconcileBusyId, setReconcileBusyId] = useState('');

  // API key & Webhook
  const [keyLabel, setKeyLabel] = useState('WooCommerce Production Key');
  const [newPlaintextKey, setNewPlaintextKey] = useState('');
  const [webhookUrl, setWebhookUrl] = useState('https://example.com/?wc-api=ptc_pi_webhook');
  const [newWebhookSecret, setNewWebhookSecret] = useState('');

  // KYB, Plan, Profile & Security
  const [kybDoc, setKybDoc] = useState('');
  const [kybJurisdiction, setKybJurisdiction] = useState('US');
  const [planBusy, setPlanBusy] = useState(false);
  const [refundNotes, setRefundNotes] = useState<Record<string, string>>({});
  const [refundTxids, setRefundTxids] = useState<Record<string, string>>({});
  const [refundBusyId, setRefundBusyId] = useState('');
  const [mfaSecret, setMfaSecret] = useState('');
  const [mfaQrUrl, setMfaQrUrl] = useState('');
  const [mfaOtpAuthUrl, setMfaOtpAuthUrl] = useState('');
  const [mfaCode, setMfaCode] = useState('');
  const [mfaSetupBusy, setMfaSetupBusy] = useState(false);
  const [mfaVerifyBusy, setMfaVerifyBusy] = useState(false);
  const [mfaSecretCopied, setMfaSecretCopied] = useState(false);
  const [mfaEnabledState, setMfaEnabledState] = useState<boolean>(Boolean(user?.mfaEnabled));
  const [recoveryCodesRemaining, setRecoveryCodesRemaining] = useState<number>(
    user?.recoveryCodesRemaining ?? 0
  );
  const [newRecoveryCodes, setNewRecoveryCodes] = useState<string[]>([]);
  const [savedRecoveryAck, setSavedRecoveryAck] = useState(false);
  const [codesCopied, setCodesCopied] = useState(false);
  const [regenOpen, setRegenOpen] = useState(false);
  const [regenPw, setRegenPw] = useState('');
  const [regenTotp, setRegenTotp] = useState('');
  const [disableMfaPw, setDisableMfaPw] = useState('');
  const [disableMfaCode, setDisableMfaCode] = useState('');
  const [profSupportEmail, setProfSupportEmail] = useState('');
  const [profWebsiteUrl, setProfWebsiteUrl] = useState('');
  const [profWalletPublic, setProfWalletPublic] = useState('');
  const [profCountry, setProfCountry] = useState('');
  const [sessions, setSessions] = useState<ActiveSessionItem[]>([]);
  const [webauthnCreds, setWebauthnCreds] = useState<WebAuthnCredentialItem[]>([]);
  const [webauthnCaps, setWebauthnCaps] = useState<WebAuthnCapabilities | null>(null);
  const [stepUpActive, setStepUpActive] = useState(false);
  const [deviceLabel, setDeviceLabel] = useState('Merchant TouchID / Hardware Key');
  const [biometricBusy, setBiometricBusy] = useState(false);
  const [needsQsStepUp, setNeedsQsStepUp] = useState(false);
  const [changePwCurrent, setChangePwCurrent] = useState('');
  const [changePwNext, setChangePwNext] = useState('');
  const [changePwConfirm, setChangePwConfirm] = useState('');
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
  const [ordersRefreshing, setOrdersRefreshing] = useState(false);
  const [ordersAutoRefresh, setOrdersAutoRefresh] = useState(false);
  const [selectedOrderDetail, setSelectedOrderDetail] = useState<Record<string, unknown> | null>(null);
  const [payoutBusyId, setPayoutBusyId] = useState('');

  // Inventory Sync, CSV Import, Lifecycle & Returns
  const [syncJobs, setSyncJobs] = useState<Array<Record<string, unknown>>>([]);
  const [merchantReturns, setMerchantReturns] = useState<Array<Record<string, unknown>>>([]);
  const [csvStoreId, setCsvStoreId] = useState('');
  const [csvContent, setCsvContent] = useState(
    'sku,title,description,price_pi,stock,category_slug\nPI-WATCH-01,Pi Chronos Watch,Precision anodized Pi timepiece with 1-year warranty,45.00,15,electronics'
  );
  const [csvConflictMode, setCsvConflictMode] = useState<'UPDATE' | 'SKIP'>('UPDATE');
  const [csvPreview, setCsvPreview] = useState<{
    totalValid: number;
    preview: Array<Record<string, unknown>>;
    warnings: string[];
  } | null>(null);
  const [csvBusy, setCsvBusy] = useState(false);

  const [selectedConnectorStoreId, setSelectedConnectorStoreId] = useState('');
  const [connectorType, setConnectorType] = useState<'WOOCOMMERCE' | 'SHOPIFY' | 'CUSTOM_API' | 'CSV_FEED'>('WOOCOMMERCE');
  const [connectorSyncMode, setConnectorSyncMode] = useState<'MANUAL' | 'WEBHOOK' | 'SCHEDULED'>('MANUAL');
  const [connectorApiBaseUrl, setConnectorApiBaseUrl] = useState('');
  const [connectorApiKey, setConnectorApiKey] = useState('');
  const [connectorApiSecret, setConnectorApiSecret] = useState('');
  const [connectorAccessToken, setConnectorAccessToken] = useState('');
  const [connectorInfo, setConnectorInfo] = useState<Record<string, unknown> | null>(null);
  const [newConnectorWebhookSecret, setNewConnectorWebhookSecret] = useState('');
  const [connectorBusy, setConnectorBusy] = useState(false);
  const [syncType, setSyncType] = useState<'FULL_IMPORT' | 'INVENTORY_SYNC' | 'PRICE_SYNC'>('INVENTORY_SYNC');
  const [syncConflictMode, setSyncConflictMode] = useState<'UPDATE' | 'SKIP'>('UPDATE');
  const [retryingJobId, setRetryingJobId] = useState('');

  const [lifecycleModalOrder, setLifecycleModalOrder] = useState<Record<string, unknown> | null>(null);
  const [lifecycleStageInput, setLifecycleStageInput] = useState<OrderLifecycleStage>(OrderLifecycleStage.CONFIRMED);
  const [shipmentCarrier, setShipmentCarrier] = useState('');
  const [shipmentTrackingNumber, setShipmentTrackingNumber] = useState('');
  const [shipmentTrackingUrl, setShipmentTrackingUrl] = useState('');
  const [shipmentEta, setShipmentEta] = useState('');
  const [shipmentNotes, setShipmentNotes] = useState('');
  const [fulfillmentEvidenceRef, setFulfillmentEvidenceRef] = useState('');
  const [fulfillmentEvidenceType, setFulfillmentEvidenceType] = useState<'DELIVERY_PROOF' | 'DIGITAL_DELIVERY' | 'SERVICE_DELIVERABLE' | 'SERVICE_MILESTONE' | 'PACKING_PHOTO' | 'COURIER_RECEIPT'>('DELIVERY_PROOF');
  const [fulfillmentEvidenceDescription, setFulfillmentEvidenceDescription] = useState('');
  const [lifecycleBusy, setLifecycleBusy] = useState(false);

  const [returnNotes, setReturnNotes] = useState<Record<string, string>>({});
  const [returnBusyId, setReturnBusyId] = useState('');

  useEffect(() => {
    void detectWebAuthnCapabilities().then(setWebauthnCaps);
  }, []);

  const loadDashboard = async () => {
    try {
      const [res, sessRes, waRes, catRes, listRes, jobsRes, retRes] = await Promise.all([
        apiRequest<Record<string, unknown>>('/api/v1/merchants/dashboard'),
        apiRequest<{ sessions?: ActiveSessionItem[] }>('/api/v1/auth/sessions').catch(() => ({ sessions: [] })),
        apiRequest<{ credentials?: WebAuthnCredentialItem[]; stepUpActive?: boolean }>('/api/v1/auth/webauthn/credentials').catch(() => ({
          credentials: [],
          stepUpActive: false,
        })),
        apiRequest<{ categories?: CategoryItem[] }>('/api/v1/commerce/categories').catch(() => ({ categories: [] })),
        apiRequest<{ products?: MerchantListingSummary[]; services?: MerchantListingSummary[] }>('/api/v1/merchants/catalog').catch(() => ({
          products: [],
          services: [],
        })),
        apiRequest<{ jobs?: Array<Record<string, unknown>> }>('/api/v1/merchants/sync-jobs').catch(() => ({ jobs: [] })),
        apiRequest<{ returns?: Array<Record<string, unknown>> }>('/api/v1/merchants/returns').catch(() => ({ returns: [] })),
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
      setMyListings([
        ...asArray<MerchantListingSummary>(listRes.products),
        ...asArray<MerchantListingSummary>(listRes.services),
      ]);
      setSyncJobs(asArray<Record<string, unknown>>(jobsRes.jobs));
      setMerchantReturns(asArray<Record<string, unknown>>(retRes.returns));

      const loadedStores = asArray<Record<string, unknown>>(res.stores);
      if (loadedStores.length > 0) {
        const firstId = String(loadedStores[0].id);
        setCsvStoreId((prev) => prev || firstId);
        setSelectedConnectorStoreId((prev) => prev || firstId);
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
    if (!selectedConnectorStoreId) return;
    apiRequest<{ connector: Record<string, unknown> | null }>(
      `/api/v1/merchants/stores/${encodeURIComponent(selectedConnectorStoreId)}/connector`
    )
      .then((res) => {
        setConnectorInfo(res.connector);
        if (res.connector) {
          const ct = String(res.connector.connectorType || 'WOOCOMMERCE');
          if (ct === 'WOOCOMMERCE' || ct === 'SHOPIFY' || ct === 'CUSTOM_API' || ct === 'CSV_FEED') {
            setConnectorType(ct);
          }
          const sm = String(res.connector.syncMode || 'MANUAL');
          if (sm === 'MANUAL' || sm === 'WEBHOOK' || sm === 'SCHEDULED') {
            setConnectorSyncMode(sm);
          }
          setConnectorApiBaseUrl(String(res.connector.apiBaseUrl || ''));
        }
      })
      .catch(() => {
        setConnectorInfo(null);
      });
  }, [selectedConnectorStoreId]);

  useEffect(() => {
    if (user && (user.role === 'MERCHANT' || user.role === 'ADMIN' || user.role === 'SUPER_ADMIN')) {
      setMfaEnabledState(Boolean(user.mfaEnabled));
      setRecoveryCodesRemaining(user.recoveryCodesRemaining ?? 0);
      void loadDashboard();
    }
  }, [user]);

  useEffect(() => {
    if (section !== 'orders' || !ordersAutoRefresh || !user || user.role === 'BUYER') return;
    const timer = window.setInterval(() => {
      void loadDashboard();
    }, 30000);
    return () => window.clearInterval(timer);
  }, [section, ordersAutoRefresh, user]);

  if (!user || user.role === 'BUYER') {
    return (
      <div className="mx-auto max-w-2xl px-4 sm:px-6 py-20">
        <EmptyState
          icon={<Store className="h-9 w-9" />}
          title="Merchant Account Required"
          description="Register or sign in with a Merchant account to publish listings, connect WooCommerce stores, issue API keys, and manage payouts."
          actionLabel="Register / Sign In as Merchant"
          onAction={() => onNavigate('register', 'register')}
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
  const sellerPayouts = asArray<Record<string, unknown>>(data?.sellerPayouts);
  const refunds = asArray<Record<string, unknown>>(data?.refunds);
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
          environment: activeStoreEnv,
        }),
      });
      setStoreName('');
      setNotice(`Storefront connected in ${activeEnvLabel} mode.`);
      await loadDashboard();
    } catch (e) {
      setError(formatUserError(e));
    }
  };

  const startEditStore = (store: Record<string, unknown>) => {
    setEditingStoreId(String(store.id));
    setEditStoreName(String(store.store_name || ''));
    setEditStorePlatform(String(store.platform || 'WOOCOMMERCE'));
    setEditStoreUrl(String(store.store_url || 'https://'));
    const rawStatus = String(store.integration_status || 'CONNECTED').toUpperCase();
    setEditStoreStatus(
      rawStatus === 'PENDING' || rawStatus === 'PAUSED' ? rawStatus : 'CONNECTED'
    );
    setError('');
    setNotice('');
  };

  const handleSaveStoreEdit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!editingStoreId) return;
    setError('');
    setNotice('');
    setEditStoreBusy(true);
    try {
      await apiRequest(`/api/v1/merchants/stores/${encodeURIComponent(editingStoreId)}`, {
        method: 'PATCH',
        body: JSON.stringify({
          storeName: editStoreName.trim(),
          platform: editStorePlatform,
          storeUrl: editStoreUrl.trim(),
          integrationStatus: editStoreStatus,
        }),
      });
      setEditingStoreId(null);
      setNotice('Storefront settings updated.');
      await loadDashboard();
    } catch (err) {
      setError(formatUserError(err));
    } finally {
      setEditStoreBusy(false);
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
          imageUrl: listingImageUrl.trim() || undefined,
        }),
      });
      setSku('');
      setProdTitle('');
      setProdDesc('');
      setProdDiscountPct('0');
      setListingImageUrl('');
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
          imageUrl: listingImageUrl.trim() || undefined,
        }),
      });
      setSrvCode('');
      setSrvTitle('');
      setSrvDesc('');
      setListingImageUrl('');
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
        body: JSON.stringify({ label: keyLabel, environment: activeStoreEnv }),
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
    if (mfaSetupBusy) return;
    setError('');
    setNotice('');
    setMfaSetupBusy(true);
    try {
      const r = await apiRequest<{ secret: string; otpauthUrl: string; qrCodeDataUrl: string }>(
        '/api/v1/auth/mfa/setup',
        {
          method: 'POST',
          body: JSON.stringify({}),
          retryOnNetworkError: true,
        }
      );
      setMfaSecret(r.secret);
      setMfaOtpAuthUrl(r.otpauthUrl);
      setMfaQrUrl(r.qrCodeDataUrl);
      setMfaCode('');
    } catch (e) {
      setError(formatUserError(e));
    } finally {
      setMfaSetupBusy(false);
    }
  };

  const handleCopyMfaSecret = async () => {
    if (!mfaSecret) return;
    try {
      await navigator.clipboard.writeText(mfaSecret);
      setMfaSecretCopied(true);
      setTimeout(() => setMfaSecretCopied(false), 2000);
    } catch {
      // Clipboard fallback harmless
    }
  };

  const handleEnableMfa = async (e: React.FormEvent) => {
    e.preventDefault();
    if (mfaVerifyBusy) return;
    const normalizedCode = mfaCode.replace(/\s+/g, '');
    if (!/^\d{6}$/.test(normalizedCode)) {
      setError('Enter the 6-digit verification code from your authenticator app.');
      return;
    }
    setError('');
    setNotice('');
    setMfaVerifyBusy(true);
    try {
      const r = await apiRequest<{
        mfaEnabled: boolean;
        recoveryCodes?: string[];
        recoveryCodesRemaining?: number;
      }>('/api/v1/auth/mfa/enable', {
        method: 'POST',
        body: JSON.stringify({ code: normalizedCode }),
      });
      const codes = asArray<string>(r.recoveryCodes);
      const count = r.recoveryCodesRemaining ?? codes.length;
      setMfaEnabledState(true);
      setRecoveryCodesRemaining(count);
      setNewRecoveryCodes(codes);
      setSavedRecoveryAck(false);
      setMfaSecret('');
      setMfaQrUrl('');
      setMfaOtpAuthUrl('');
      setMfaCode('');
      if (user && onAuthChange) {
        onAuthChange({
          ...user,
          mfaEnabled: true,
          mfaSetupRequired: false,
          recoveryCodesRemaining: count,
        });
      }
      setNotice('Two-Factor Authentication enabled. Save your 10 single-use recovery codes below.');
      await loadDashboard();
    } catch (e) {
      setError(formatUserError(e));
    } finally {
      setMfaVerifyBusy(false);
    }
  };

  const handleRegenerateMerchantRecoveryCodes = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    setNotice('');
    try {
      const r = await apiRequest<{ recoveryCodes: string[]; recoveryCodesRemaining: number }>(
        '/api/v1/auth/mfa/recovery-codes/regenerate',
        {
          method: 'POST',
          body: JSON.stringify({
            currentPassword: regenPw || undefined,
            code: regenTotp.trim() || undefined,
          }),
        }
      );
      const codes = asArray<string>(r.recoveryCodes);
      setNewRecoveryCodes(codes);
      setRecoveryCodesRemaining(r.recoveryCodesRemaining ?? codes.length);
      setSavedRecoveryAck(false);
      setRegenOpen(false);
      setRegenPw('');
      setRegenTotp('');
      if (user && onAuthChange) {
        onAuthChange({ ...user, recoveryCodesRemaining: r.recoveryCodesRemaining ?? codes.length });
      }
      setNotice('Generated 10 fresh single-use recovery codes. Previous recovery codes were invalidated.');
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
    if (webauthnCaps && (!webauthnCaps.secureContext || !webauthnCaps.apiAvailable)) {
      setError(webauthnCaps.userGuidance);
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
      setError(formatWebAuthnBrowserError(e));
    } finally {
      setBiometricBusy(false);
    }
  };

  const handleMerchantStepUp = async () => {
    setError('');
    setNotice('');
    if (webauthnCaps && (!webauthnCaps.secureContext || !webauthnCaps.apiAvailable)) {
      setError(webauthnCaps.userGuidance);
      return;
    }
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
      setError(formatWebAuthnBrowserError(e));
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
    if (changePwNext !== changePwConfirm) {
      setError('New password and confirmation do not match.');
      return;
    }
    try {
      const r = await apiRequest<{ revokedOtherSessions: number }>('/api/v1/auth/change-password', {
        method: 'POST',
        body: JSON.stringify({
          currentPassword: changePwCurrent,
          newPassword: changePwNext,
          confirmPassword: changePwConfirm,
        }),
      });
      setChangePwCurrent('');
      setChangePwNext('');
      setChangePwConfirm('');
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
        setCsrfToken('');
        onAuthChange?.(null);
        onNavigate('register', 'login');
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

  const startEditListing = (l: MerchantListingSummary) => {
    setEditingListingId(l.id);
    setEditListingType(l.listingType);
    setEditTitle(l.title);
    setEditDesc(l.description || '');
    setEditPricePi(l.pricePi);
    setEditStock(l.quantity_available ?? 0);
    setEditBillingUnit(l.billing_unit || 'FIXED');
    setEditDeliveryDays(l.delivery_days ?? 5);
    setEditImageUrl(l.image_url || '');
  };

  const handleSaveEditListing = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!editingListingId) return;
    setError('');
    setNotice('');
    setEditBusy(true);
    try {
      if (editListingType === 'PRODUCT') {
        await apiRequest(`/api/v1/merchants/products/${encodeURIComponent(editingListingId)}`, {
          method: 'PATCH',
          body: JSON.stringify({
            title: editTitle.trim(),
            description: editDesc.trim(),
            pricePi: editPricePi,
            stock: Math.max(0, Number(editStock) || 0),
            imageUrl: editImageUrl.trim(),
          }),
        });
      } else {
        await apiRequest(`/api/v1/merchants/services/${encodeURIComponent(editingListingId)}`, {
          method: 'PATCH',
          body: JSON.stringify({
            title: editTitle.trim(),
            description: editDesc.trim(),
            ratePi: editPricePi,
            billingUnit: editBillingUnit,
            deliveryDays: Math.max(1, Number(editDeliveryDays) || 1),
            imageUrl: editImageUrl.trim(),
          }),
        });
      }
      setEditingListingId(null);
      setNotice('Listing updated and saved.');
      await loadDashboard();
    } catch (err) {
      setError(formatUserError(err));
    } finally {
      setEditBusy(false);
    }
  };

  const handleToggleListingActive = async (l: MerchantListingSummary) => {
    setError('');
    setNotice('');
    const nextActive = !(l.is_active === undefined || Number(l.is_active) === 1);
    try {
      const endpoint =
        l.listingType === 'PRODUCT'
          ? `/api/v1/merchants/products/${encodeURIComponent(l.id)}`
          : `/api/v1/merchants/services/${encodeURIComponent(l.id)}`;
      await apiRequest(endpoint, {
        method: 'PATCH',
        body: JSON.stringify({ isActive: nextActive }),
      });
      setNotice(nextActive ? `"${l.title}" reactivated on marketplace.` : `"${l.title}" paused from public marketplace.`);
      await loadDashboard();
    } catch (err) {
      setError(formatUserError(err));
    }
  };

  const requestDeleteListing = (l: MerchantListingSummary) => {
    setConfirmState({
      open: true,
      title: `Delete "${l.title}"?`,
      message:
        'Listings with no past orders are removed permanently. Listings referenced by historical orders are safely archived (hidden from the marketplace) to preserve buyer receipts.',
      confirmLabel: 'Delete Listing',
      danger: true,
      action: async () => {
        setError('');
        setNotice('');
        const endpoint =
          l.listingType === 'PRODUCT'
            ? `/api/v1/merchants/products/${encodeURIComponent(l.id)}`
            : `/api/v1/merchants/services/${encodeURIComponent(l.id)}`;
        const res = await apiRequest<{ deleted: boolean; archived: boolean; message?: string }>(endpoint, {
          method: 'DELETE',
        });
        if (editingListingId === l.id) setEditingListingId(null);
        setNotice(
          res.archived
            ? res.message || `"${l.title}" archived to preserve historical order records.`
            : `"${l.title}" deleted from your catalog.`
        );
        await loadDashboard();
      },
    });
  };

  const handleFulfillOrder = async (orderId: string, orderReference: string) => {
    setError('');
    setNotice('');
    setFulfillBusyId(orderId);
    try {
      await apiRequest(`/api/v1/merchants/orders/${encodeURIComponent(orderId)}/fulfill`, {
        method: 'PATCH',
        body: JSON.stringify({
          trackingReference: (fulfillTracking[orderId] || '').trim() || undefined,
          fulfillmentNote: (fulfillNotes[orderId] || '').trim() || undefined,
        }),
      });
      setNotice(`Order ${orderReference} marked as fulfilled and buyer notified.`);
      setFulfillTracking((prev) => ({ ...prev, [orderId]: '' }));
      setFulfillNotes((prev) => ({ ...prev, [orderId]: '' }));
      await loadDashboard();
    } catch (err) {
      setError(formatUserError(err));
    } finally {
      setFulfillBusyId('');
    }
  };

  const handleReconcileOrderPayment = async (piPaymentId: string, orderReference: string) => {
    setError('');
    setNotice('');
    setReconcileBusyId(piPaymentId);
    try {
      const res = await apiRequest<{
        localStatus?: string;
        actionTaken?: string;
        txid?: string;
      }>(`/api/v1/payments/${encodeURIComponent(piPaymentId)}/reconcile`, {
        method: 'POST',
        body: JSON.stringify({}),
      });
      const statusText = humanizeStatus(res.localStatus || 'SYNCED');
      setNotice(
        res.txid
          ? `Order ${orderReference} reconciled with Pi Network (${statusText} · TXID: ${res.txid.slice(0, 12)}...).`
          : `Order ${orderReference} checked against Pi Network (${statusText}).`
      );
      await loadDashboard();
    } catch (err) {
      setError(formatUserError(err));
    } finally {
      setReconcileBusyId('');
    }
  };

  const handleRefreshOrders = async () => {
    setOrdersRefreshing(true);
    setError('');
    try {
      await loadDashboard();
      setNotice('Orders, payment ledger, and seller payout records refreshed.');
    } finally {
      setOrdersRefreshing(false);
    }
  };

  const handleRequestManualPayout = async (payoutId: string, orderRef: string) => {
    setError('');
    setNotice('');
    setPayoutBusyId(payoutId);
    try {
      const res = await apiRequest<{ message?: string; status?: string }>(
        `/api/v1/merchants/payouts/${encodeURIComponent(payoutId)}/request`,
        {
          method: 'POST',
          body: JSON.stringify({ mode: 'MANUAL_REVIEW' }),
        }
      );
      setNotice(
        res.message ||
          `Order ${orderRef} queued for manual payout review. On-chain payout TXID will appear once settled.`
      );
      await loadDashboard();
    } catch (err) {
      setError(formatUserError(err));
    } finally {
      setPayoutBusyId('');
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

  const handleResolveRefund = async (
    refundId: string,
    action: 'APPROVE_FOR_SETTLEMENT' | 'CONFIRM_SETTLED' | 'REJECT'
  ) => {
    const notes = (refundNotes[refundId] || '').trim();
    const refundTxid = (refundTxids[refundId] || '').trim();
    if (action === 'REJECT' && notes.length < 5) {
      setError('Enter a rejection reason (at least 5 characters) before rejecting a refund request.');
      return;
    }
    if (action === 'CONFIRM_SETTLED' && refundTxid.length < 16) {
      setError('Enter the verified Pi blockchain refund transaction ID (txid) before marking a refund settled.');
      return;
    }
    setError('');
    setNotice('');
    setRefundBusyId(refundId);
    try {
      const res = await apiRequest<{ status: string; message?: string; refundTxid?: string }>(
        `/api/v1/merchants/refunds/${encodeURIComponent(refundId)}/resolve`,
        {
          method: 'POST',
          body: JSON.stringify({
            action,
            notes: notes || undefined,
            refundTxid: action === 'CONFIRM_SETTLED' ? refundTxid : undefined,
          }),
        }
      );
      if (action === 'APPROVE_FOR_SETTLEMENT') {
        setNotice(
          res.message ||
            'Refund approved for settlement. Order and payment remain REFUND_PENDING until a verified Pi refund txid is confirmed.'
        );
      } else if (action === 'CONFIRM_SETTLED') {
        setNotice(`Refund verified on Pi Network and marked REFUNDED (TXID: ${res.refundTxid || refundTxid}).`);
        setRefundTxids((prev) => ({ ...prev, [refundId]: '' }));
      } else {
        setNotice('Refund request rejected and order restored to PAID.');
      }
      setRefundNotes((prev) => ({ ...prev, [refundId]: '' }));
      await loadDashboard();
    } catch (e) {
      setError(formatUserError(e));
    } finally {
      setRefundBusyId('');
    }
  };

  const handleCsvImport = async (dryRun: boolean) => {
    if (!csvStoreId) {
      setError('Connect a storefront under the Storefronts tab before importing CSV catalog items.');
      return;
    }
    setCsvBusy(true);
    setError('');
    setNotice('');
    try {
      const res = await apiRequest<{
        dryRun?: boolean;
        totalValid?: number;
        preview?: Array<Record<string, unknown>>;
        warnings?: string[];
        itemsCreated?: number;
        itemsUpdated?: number;
        itemsSkipped?: number;
        itemsFailed?: number;
      }>(`/api/v1/merchants/stores/${encodeURIComponent(csvStoreId)}/import-csv`, {
        method: 'POST',
        body: JSON.stringify({
          csvContent,
          conflictMode: csvConflictMode,
          dryRun,
        }),
      });
      if (dryRun) {
        setCsvPreview({
          totalValid: Number(res.totalValid || 0),
          preview: asArray<Record<string, unknown>>(res.preview),
          warnings: asArray<string>(res.warnings),
        });
        setNotice(`Dry-run validated ${res.totalValid ?? 0} product row(s).`);
      } else {
        setCsvPreview(null);
        setNotice(
          `CSV import complete: ${res.itemsCreated ?? 0} created, ${res.itemsUpdated ?? 0} updated, ${res.itemsSkipped ?? 0} skipped.`
        );
        await loadDashboard();
      }
    } catch (e) {
      setError(formatUserError(e));
    } finally {
      setCsvBusy(false);
    }
  };

  const handleSaveConnector = async (rotateWebhookSecret = false) => {
    if (!selectedConnectorStoreId) return;
    setConnectorBusy(true);
    setError('');
    setNotice('');
    try {
      const res = await apiRequest<{
        connectorId: string;
        webhookSecret?: string | null;
      }>(`/api/v1/merchants/stores/${encodeURIComponent(selectedConnectorStoreId)}/connector`, {
        method: 'PUT',
        body: JSON.stringify({
          connectorType,
          syncMode: connectorSyncMode,
          apiBaseUrl: connectorApiBaseUrl.trim() || undefined,
          apiKey: connectorApiKey.trim() || undefined,
          apiSecret: connectorApiSecret.trim() || undefined,
          accessToken: connectorAccessToken.trim() || undefined,
          rotateWebhookSecret,
        }),
      });
      if (res.webhookSecret) {
        setNewConnectorWebhookSecret(res.webhookSecret);
      }
      setConnectorApiKey('');
      setConnectorApiSecret('');
      setConnectorAccessToken('');
      setNotice(
        rotateWebhookSecret
          ? 'Connector webhook HMAC secret rotated. Save the new secret shown below.'
          : 'Storefront connector configuration saved securely.'
      );
      const refreshed = await apiRequest<{ connector: Record<string, unknown> | null }>(
        `/api/v1/merchants/stores/${encodeURIComponent(selectedConnectorStoreId)}/connector`
      );
      setConnectorInfo(refreshed.connector);
    } catch (e) {
      setError(formatUserError(e));
    } finally {
      setConnectorBusy(false);
    }
  };

  const handleAuthenticateConnector = async () => {
    if (!selectedConnectorStoreId) return;
    setConnectorBusy(true);
    setError('');
    setNotice('');
    try {
      const res = await apiRequest<{ authenticated: boolean; message: string }>(
        `/api/v1/merchants/stores/${encodeURIComponent(selectedConnectorStoreId)}/authenticate`,
        { method: 'POST', body: JSON.stringify({}) }
      );
      if (res.authenticated) {
        setNotice(res.message || 'Connector credentials verified.');
      } else {
        setError(res.message || 'Connector authentication failed.');
      }
    } catch (e) {
      setError(formatUserError(e));
    } finally {
      setConnectorBusy(false);
    }
  };

  const handleTriggerStoreSync = async () => {
    if (!selectedConnectorStoreId) return;
    setConnectorBusy(true);
    setError('');
    setNotice('');
    try {
      const res = await apiRequest<{
        status: string;
        itemsCreated: number;
        itemsUpdated: number;
        itemsSkipped: number;
        itemsFailed: number;
      }>(`/api/v1/merchants/stores/${encodeURIComponent(selectedConnectorStoreId)}/sync`, {
        method: 'POST',
        body: JSON.stringify({
          syncType,
          conflictMode: syncConflictMode,
        }),
      });
      setNotice(
        `Sync ${res.status}: ${res.itemsCreated} created, ${res.itemsUpdated} updated, ${res.itemsSkipped} skipped, ${res.itemsFailed} failed.`
      );
      await loadDashboard();
    } catch (e) {
      setError(formatUserError(e));
    } finally {
      setConnectorBusy(false);
    }
  };

  const handleRetrySyncJob = async (jobId: string) => {
    setRetryingJobId(jobId);
    setError('');
    setNotice('');
    try {
      const res = await apiRequest<{ retryCount: number; status: string }>(
        `/api/v1/merchants/sync-jobs/${encodeURIComponent(jobId)}/retry`,
        { method: 'POST', body: JSON.stringify({}) }
      );
      setNotice(`Retry #${res.retryCount} finished with status ${res.status}.`);
      await loadDashboard();
    } catch (e) {
      setError(formatUserError(e));
    } finally {
      setRetryingJobId('');
    }
  };

  const openLifecycleModal = (order: Record<string, unknown>) => {
    const current = String(order.lifecycle_stage || order.status || 'PAID') as OrderLifecycleStage;
    const allowed = getAllowedMerchantNextStages(current);
    setLifecycleModalOrder(order);
    setLifecycleStageInput(allowed[0] || OrderLifecycleStage.CONFIRMED);
    setShipmentCarrier(String(order.shipment_carrier || ''));
    setShipmentTrackingNumber(String(order.tracking_number || ''));
    setShipmentTrackingUrl(String(order.tracking_url || ''));
    setShipmentEta('');
    setShipmentNotes('');
    setFulfillmentEvidenceRef('');
    setFulfillmentEvidenceType('DELIVERY_PROOF');
    setFulfillmentEvidenceDescription('');
  };

  const handleUpdateOrderLifecycle = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!lifecycleModalOrder) return;
    setLifecycleBusy(true);
    setError('');
    setNotice('');
    try {
      const oid = String(lifecycleModalOrder.id);
      if (fulfillmentEvidenceRef.trim()) {
        await apiRequest<{ evidenceId: string }>(
          `/api/v1/trust/orders/${encodeURIComponent(oid)}/evidence`,
          {
            method: 'POST',
            body: JSON.stringify({
              evidenceType: fulfillmentEvidenceType,
              evidenceRef: fulfillmentEvidenceRef.trim(),
              description: fulfillmentEvidenceDescription.trim(),
            }),
          }
        );
      }
      const res = await apiRequest<{ lifecycleLabel: string }>(
        `/api/v1/merchants/orders/${encodeURIComponent(oid)}/lifecycle`,
        {
          method: 'PATCH',
          body: JSON.stringify({
            lifecycleStage: lifecycleStageInput,
            carrier: shipmentCarrier.trim() || undefined,
            trackingNumber: shipmentTrackingNumber.trim() || undefined,
            trackingUrl: shipmentTrackingUrl.trim() || undefined,
            estimatedDeliveryAt: shipmentEta.trim() || undefined,
            notes: shipmentNotes.trim() || undefined,
          }),
        }
      );
      setNotice(
        `Order ${String(lifecycleModalOrder.order_reference)} updated to ${res.lifecycleLabel}.`
      );
      setLifecycleModalOrder(null);
      await loadDashboard();
    } catch (e) {
      setError(formatUserError(e));
    } finally {
      setLifecycleBusy(false);
    }
  };

  const handleReturnDecision = async (
    returnId: string,
    decision: 'APPROVE' | 'REJECT' | 'MARK_RETURNED' | 'LINK_REFUND',
    createRefundRequest = false
  ) => {
    setReturnBusyId(returnId);
    setError('');
    setNotice('');
    try {
      const res = await apiRequest<{ status: string; refundId?: string | null }>(
        `/api/v1/merchants/returns/${encodeURIComponent(returnId)}/decision`,
        {
          method: 'POST',
          body: JSON.stringify({
            decision,
            notes: (returnNotes[returnId] || '').trim() || undefined,
            createRefundRequest,
          }),
        }
      );
      setNotice(
        res.refundId
          ? `Return updated to ${humanizeStatus(res.status)} and linked to Refund Request ${res.refundId.slice(0, 12)} (REFUND_PENDING until TXID settles).`
          : `Return request updated to ${humanizeStatus(res.status)}.`
      );
      await loadDashboard();
    } catch (e) {
      setError(formatUserError(e));
    } finally {
      setReturnBusyId('');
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

  const handleCopyCodes = async () => {
    if (newRecoveryCodes.length === 0) return;
    try {
      await navigator.clipboard.writeText(newRecoveryCodes.join('\n'));
      setCodesCopied(true);
      setTimeout(() => setCodesCopied(false), 2000);
    } catch {
      // Clipboard fallback harmless
    }
  };

  const inputClass =
    'w-full min-h-[42px] rounded-md border border-strong bg-surface-alt px-3 py-2 text-xs text-ink placeholder:text-ink-muted focus:border-accent focus:outline-none';

  // Mandatory 2FA Setup Gate for Merchant accounts before workspace access
  if (user.role === 'MERCHANT' && data !== null && !mfaEnabledState) {
    return (
      <div className="mx-auto max-w-2xl px-4 sm:px-6 py-12 sm:py-14 space-y-6">
        <div className="rounded-lg border border-accent/40 bg-surface p-6 sm:p-8 space-y-6 shadow-xs">
          <div className="flex items-start gap-3">
            <ShieldCheck className="h-7 w-7 text-accent shrink-0 mt-0.5" />
            <div className="space-y-1">
              <div className="text-xs font-semibold text-accent">Step 1 of Merchant Setup</div>
              <h1 className="font-display text-2xl font-bold text-ink">
                Enable Two-Factor Authentication (TOTP)
              </h1>
              <p className="text-xs leading-relaxed text-ink-2">
                For buyer and merchant security, every Merchant account activates authenticator 2FA before connecting stores, generating API keys, or publishing products.
              </p>
            </div>
          </div>

          {error && <AlertBanner variant="error" message={error} onDismiss={() => setError('')} />}
          {notice && <AlertBanner variant="success" message={notice} onDismiss={() => setNotice('')} />}

          {!mfaSecret ? (
            <Button type="button" disabled={mfaSetupBusy} onClick={handleSetupMfa}>
              <QrCode className="h-4 w-4" />
              <span>{mfaSetupBusy ? 'Generating QR Code...' : 'Generate Authenticator QR Code'}</span>
            </Button>
          ) : (
            <form onSubmit={handleEnableMfa} className="space-y-5">
              <div className="grid grid-cols-1 gap-5 sm:grid-cols-12 items-center rounded-md border border-subtle bg-surface-alt p-4">
                {mfaQrUrl && (
                  <div className="sm:col-span-5 flex justify-center">
                    <img
                      src={mfaQrUrl}
                      alt="TOTP 2FA QR Code"
                      className="h-44 w-44 rounded-md border border-subtle bg-white p-2"
                    />
                  </div>
                )}
                <div className="sm:col-span-7 space-y-2 text-xs">
                  <div className="font-semibold text-ink">1. Scan QR Code with Authenticator App</div>
                  <p className="text-ink-2">
                    Use Google Authenticator, Authy, 1Password, or Apple Passwords—or copy this secret manually:
                  </p>
                  <div className="rounded border border-subtle bg-surface p-2.5 font-mono text-xs text-accent break-all">
                    {mfaSecret}
                  </div>
                  <div className="flex flex-wrap gap-2">
                    <Button type="button" variant="secondary" size="sm" onClick={handleCopyMfaSecret}>
                      <Copy className="h-3.5 w-3.5" />
                      <span>{mfaSecretCopied ? 'Copied Secret' : 'Copy Secret'}</span>
                    </Button>
                    <Button type="button" variant="ghost" size="sm" disabled={mfaSetupBusy} onClick={handleSetupMfa}>
                      {mfaSetupBusy ? 'Refreshing...' : 'Generate New QR'}
                    </Button>
                  </div>
                  {mfaOtpAuthUrl && (
                    <div className="font-mono text-[10px] text-ink-muted truncate">{mfaOtpAuthUrl}</div>
                  )}
                </div>
              </div>

              <div className="space-y-2">
                <label className="block text-xs font-medium text-ink-2">
                  2. Enter 6-Digit Verification Code
                </label>
                <div className="flex flex-col gap-3 sm:flex-row">
                  <input
                    required
                    minLength={6}
                    maxLength={10}
                    inputMode="numeric"
                    autoComplete="one-time-code"
                    placeholder="000000"
                    value={mfaCode}
                    onChange={(e) => setMfaCode(e.target.value.replace(/[^\d\s]/g, ''))}
                    className="flex-1 min-h-[44px] rounded-md border border-strong bg-surface-alt px-3 py-2.5 font-mono text-sm tracking-widest text-ink placeholder:text-ink-muted focus:border-accent focus:outline-none"
                  />
                  <Button type="submit" disabled={mfaVerifyBusy}>
                    {mfaVerifyBusy ? 'Verifying...' : 'Verify & Unlock Workspace'}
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
            className="flex lg:block overflow-x-auto lg:overflow-visible gap-1.5 rounded-lg border border-subtle bg-surface p-2 lg:space-y-1"
          >
            {navItems.map((item) => (
              <button
                key={item.id}
                type="button"
                onClick={() => {
                  setSection(item.id);
                  if (item.id === 'orders') void loadDashboard();
                }}
                className={`shrink-0 lg:block lg:w-full min-h-[40px] rounded-md px-3 py-2 text-left text-xs font-medium whitespace-nowrap lg:truncate cursor-pointer transition-colors ${
                  section === item.id
                    ? 'bg-accent-fill text-[#0B0D12] font-semibold'
                    : 'text-ink-2 hover:bg-surface-hover hover:text-ink'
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

          {/* One-time display of freshly generated 2FA recovery codes */}
          {newRecoveryCodes.length > 0 && (
            <div className="rounded-lg border border-accent/50 bg-accent-soft/45 p-5 sm:p-6 space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="space-y-0.5">
                  <div className="flex items-center gap-2">
                    <ShieldCheck className="h-4 w-4 text-accent" />
                    <h2 className="font-display text-base font-bold text-ink">
                      Save Your 10 Single-Use Merchant 2FA Recovery Codes
                    </h2>
                  </div>
                  <p className="text-xs text-ink-2">
                    Displayed once for your protection. Copy or download these backup codes before dismissing.
                  </p>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <Button type="button" variant="secondary" size="sm" onClick={handleCopyCodes}>
                    <Copy className="h-3.5 w-3.5" />
                    <span>{codesCopied ? 'Copied!' : 'Copy All'}</span>
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    onClick={() =>
                      downloadMerchantRecoveryCodes(
                        newRecoveryCodes,
                        String(merchant.business_name || user.businessName || user.email || user.id)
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
                <span>I have copied or downloaded these merchant recovery codes securely.</span>
              </label>
              {savedRecoveryAck && (
                <Button type="button" variant="secondary" size="sm" onClick={() => setNewRecoveryCodes([])}>
                  Done — Hide Recovery Codes
                </Button>
              )}
            </div>
          )}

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
              <div className="rounded-lg border border-subtle bg-surface p-5 sm:p-6 space-y-4">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <h2 className="font-display text-base font-semibold text-ink">
                      Store Readiness Checklist
                    </h2>
                    <p className="text-xs text-ink-2">
                      {completedChecklistCount} of {setupChecklist.length} recommended setup steps complete
                    </p>
                  </div>
                  <span className="font-mono text-xs font-semibold text-accent tabular-nums">
                    {Math.round((completedChecklistCount / setupChecklist.length) * 100)}%
                  </span>
                </div>
                <div className="h-1.5 w-full overflow-hidden rounded-full bg-surface-alt">
                  <div
                    className="h-full bg-accent-fill transition-all"
                    style={{ width: `${Math.round((completedChecklistCount / setupChecklist.length) * 100)}%` }}
                  />
                </div>
                <div className="divide-y divide-subtle">
                  {setupChecklist.map((item) => (
                    <div key={item.id} className="flex items-center justify-between gap-3 py-2.5 text-xs">
                      <div className="flex items-center gap-2.5 min-w-0">
                        {item.done ? (
                          <CheckCircle2 className="h-4 w-4 text-good shrink-0" />
                        ) : (
                          <Circle className="h-4 w-4 text-ink-muted shrink-0" />
                        )}
                        <span className={item.done ? 'text-ink-2 line-through' : 'text-ink font-medium'}>
                          {item.label}
                        </span>
                      </div>
                      {!item.done && (
                        <button
                          type="button"
                          onClick={() => setSection(item.target)}
                          className="text-xs font-semibold text-accent hover:underline shrink-0 cursor-pointer"
                        >
                          Complete &rarr;
                        </button>
                      )}
                    </div>
                  ))}
                </div>
              </div>

              <div className="grid grid-cols-2 gap-4 lg:grid-cols-5">
                <div className="rounded-lg border border-subtle bg-surface p-4">
                  <div className="text-xs text-ink-muted">Total Orders</div>
                  <div className="mt-1 font-mono text-2xl font-semibold text-ink tabular-nums">
                    {formatInteger(metrics.totalOrders ?? 0)}
                  </div>
                  <div className="mt-1 text-[11px] text-ink-muted">
                    {formatInteger(metrics.paidOrders ?? 0)} verified paid/fulfilled
                  </div>
                </div>
                <div className="rounded-lg border border-subtle bg-surface p-4">
                  <div className="text-xs text-ink-muted">Verified Buyer Gross</div>
                  <div className="mt-1 font-mono text-2xl font-semibold text-accent tabular-nums">
                    <PrivacyMask>{formatPi(metrics.grossPi ?? '0')}</PrivacyMask>
                  </div>
                  <div className="mt-1 text-[11px] text-ink-muted">
                    Refunded: <PrivacyMask>{formatPi(metrics.refundedPi ?? '0')}</PrivacyMask>
                  </div>
                </div>
                <div className="rounded-lg border border-subtle bg-surface p-4">
                  <div className="text-xs text-ink-muted">Platform Commission</div>
                  <div className="mt-1 font-mono text-2xl font-semibold text-ink tabular-nums">
                    <PrivacyMask>{formatPi(metrics.feesPi ?? '0')}</PrivacyMask>
                  </div>
                  <div className="mt-1 text-[11px] text-ink-muted">Paid orders only (net of refunds)</div>
                </div>
                <div className="rounded-lg border border-subtle bg-surface p-4">
                  <div className="text-xs text-ink-muted">Accrued Net Ledger (Unpaid)</div>
                  <div className="mt-1 font-mono text-2xl font-semibold text-ink tabular-nums">
                    <PrivacyMask>{formatPi(metrics.unpaidSellerBalancePi ?? metrics.netSellerPi ?? '0')}</PrivacyMask>
                  </div>
                  <div className="mt-1 text-[11px] text-warn">Ledger balance — not yet paid out</div>
                </div>
                <div className="rounded-lg border border-subtle bg-surface p-4">
                  <div className="text-xs text-ink-muted">Verified Seller Payouts</div>
                  <div className="mt-1 font-mono text-2xl font-semibold text-good tabular-nums">
                    <PrivacyMask>{formatPi(metrics.verifiedPayoutsPi ?? '0')}</PrivacyMask>
                  </div>
                  <div className="mt-1 text-[11px] text-ink-muted">On-chain verified payouts only</div>
                </div>
              </div>

              {notifications.length > 0 && (
                <div className="rounded-lg border border-subtle bg-surface p-6 space-y-3">
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-2">
                      <Bell className="h-4 w-4 text-accent shrink-0" />
                      <h2 className="font-display text-base font-semibold text-ink">
                        Notifications &amp; Dispute Alerts
                      </h2>
                    </div>
                    <span className="font-mono text-xs text-accent tabular-nums">
                      {unreadNotifications.length} unread
                    </span>
                  </div>
                  <div className="divide-y divide-subtle text-xs">
                    {notifications.slice(0, 6).map((n) => (
                      <div key={String(n.id)} className="flex flex-wrap items-start justify-between gap-3 py-2.5">
                        <div className="space-y-0.5">
                          <div className={`font-medium ${n.is_read ? 'text-ink-2' : 'text-ink'}`}>
                            {String(n.title)}
                          </div>
                          <div className="text-ink-2">{String(n.body)}</div>
                          <div className="text-[11px] text-ink-muted">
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

              <div className="rounded-lg border border-subtle bg-surface p-6 space-y-4">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div className="space-y-0.5">
                    <div className="flex items-center gap-2">
                      <Send className="h-4 w-4 text-accent shrink-0" />
                      <h2 className="font-display text-base font-semibold text-ink">Quick Send to Saved Wallets</h2>
                    </div>
                    <p className="text-xs text-ink-2">
                      Create tracked payment requests for suppliers or frequent Pi counterparties.
                    </p>
                  </div>
                  <Button type="button" variant="secondary" size="sm" onClick={() => setSection('quick-send')}>
                    Open Quick Send
                  </Button>
                </div>

                {favoriteWallets.length === 0 ? (
                  <p className="text-xs text-ink-2">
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
                        className="inline-flex min-h-[40px] items-center gap-2 rounded-md border border-strong bg-surface-alt px-3 py-2 text-xs text-ink hover:border-accent cursor-pointer transition-colors"
                      >
                        <Star className="h-3 w-3 text-accent fill-current shrink-0" />
                        <span className="font-medium">{String(fw.label || fw.business_name || 'Saved Wallet')}</span>
                        <span className="font-mono text-[11px] text-ink-2 max-w-[140px] truncate">
                          <PrivacyMask>{String(fw.wallet_address)}</PrivacyMask>
                        </span>
                      </button>
                    ))}
                  </div>
                )}
              </div>

              <div className="rounded-lg border border-subtle bg-surface p-6 space-y-3">
                <h2 className="font-display text-base font-semibold text-ink">Recent Activity</h2>
                {activityLogs.length === 0 ? (
                  <p className="text-xs text-ink-muted">No activity recorded yet.</p>
                ) : (
                  <div className="divide-y divide-subtle text-xs">
                    {activityLogs.slice(0, 8).map((l) => (
                      <div key={String(l.id)} className="flex justify-between gap-3 py-2">
                        <span className="font-mono text-ink-2 truncate">{String(l.action)}</span>
                        <span className="text-ink-muted shrink-0">{formatDateTime(l.created_at)}</span>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>
          )}

          {section === 'catalog' && (
            <div className="space-y-6">
              <div className="rounded-lg border border-subtle bg-surface p-6 space-y-5">
                <div className="flex flex-wrap items-center justify-between gap-3 border-b border-subtle pb-4">
                  <div>
                    <h2 className="font-display text-lg font-semibold text-ink">
                      Publish a Product or Service
                    </h2>
                    <p className="text-xs text-ink-2">
                      Choose whether you are selling a physical/digital product with stock tracking or a bookable service.
                    </p>
                  </div>
                  <div className="flex rounded-md border border-subtle bg-surface-alt p-1">
                    <button
                      type="button"
                      onClick={() => setListingMode('PRODUCT')}
                      className={`rounded px-3 py-1.5 text-xs font-medium cursor-pointer transition-colors ${
                        listingMode === 'PRODUCT' ? 'bg-accent-fill text-[#0B0D12] font-semibold' : 'text-ink-2 hover:text-ink'
                      }`}
                    >
                      Physical / Digital Product
                    </button>
                    <button
                      type="button"
                      onClick={() => setListingMode('SERVICE')}
                      className={`rounded px-3 py-1.5 text-xs font-medium cursor-pointer transition-colors ${
                        listingMode === 'SERVICE' ? 'bg-accent-fill text-[#0B0D12] font-semibold' : 'text-ink-2 hover:text-ink'
                      }`}
                    >
                      Professional Service
                    </button>
                  </div>
                </div>

                {listingMode === 'PRODUCT' ? (
                  <form onSubmit={handleCreateProduct} className="space-y-4">
                    <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
                      <label className="block space-y-1.5 text-xs text-ink-2">
                        <span>SKU / Product Code</span>
                        <input
                          required
                          placeholder="e.g. DAC-01"
                          value={sku}
                          onChange={(e) => setSku(e.target.value)}
                          className={inputClass}
                        />
                      </label>
                      <label className="block space-y-1.5 text-xs text-ink-2">
                        <span>Marketplace Category</span>
                        <select
                          value={listingCatId}
                          onChange={(e) => setListingCatId(e.target.value)}
                          className={inputClass}
                        >
                          {categories.map((c) => (
                            <option key={c.id} value={c.id}>
                              {c.name}
                            </option>
                          ))}
                        </select>
                      </label>
                      <label className="block space-y-1.5 text-xs text-ink-2 md:col-span-2">
                        <span>Product Title</span>
                        <input
                          required
                          minLength={3}
                          placeholder="e.g. Mechanical Keyboard or WordPress Theme License"
                          value={prodTitle}
                          onChange={(e) => setProdTitle(e.target.value)}
                          className={inputClass}
                        />
                      </label>
                      <label className="block space-y-1.5 text-xs text-ink-2">
                        <span>Unit Price (Pi)</span>
                        <input
                          required
                          type="number"
                          step="0.01"
                          min="0.01"
                          value={prodPricePi}
                          onChange={(e) => setProdPricePi(e.target.value)}
                          className={`${inputClass} font-mono`}
                        />
                      </label>
                      <label className="block space-y-1.5 text-xs text-ink-2">
                        <span>Available Stock Quantity</span>
                        <input
                          required
                          type="number"
                          min="0"
                          value={prodStock}
                          onChange={(e) => setProdStock(Number(e.target.value))}
                          className={`${inputClass} font-mono`}
                        />
                      </label>
                      <label className="block space-y-1.5 text-xs text-ink-2">
                        <span>Promotional Discount (%)</span>
                        <input
                          type="number"
                          min="0"
                          max="50"
                          step="0.5"
                          value={prodDiscountPct}
                          onChange={(e) => setProdDiscountPct(e.target.value)}
                          className={`${inputClass} font-mono`}
                        />
                      </label>
                      <label className="block space-y-1.5 text-xs text-ink-2">
                        <span>Shipping Regions (comma-separated)</span>
                        <input
                          value={listingRegions}
                          onChange={(e) => setListingRegions(e.target.value)}
                          placeholder="GLOBAL, US, EU"
                          className={`${inputClass} font-mono`}
                        />
                      </label>
                      <label className="block space-y-1.5 text-xs text-ink-2 md:col-span-2">
                        <span>Listing Image URL (optional, https://...)</span>
                        <input
                          type="url"
                          value={listingImageUrl}
                          onChange={(e) => setListingImageUrl(e.target.value)}
                          placeholder="https://example.com/images/product.jpg"
                          className={inputClass}
                        />
                      </label>
                    </div>
                    <label className="block space-y-1.5 text-xs text-ink-2">
                      <span>Product Description &amp; Fulfillment Details (min 10 chars)</span>
                      <textarea
                        required
                        minLength={10}
                        rows={3}
                        placeholder="Describe features, condition, shipping speed, or digital delivery method..."
                        value={prodDesc}
                        onChange={(e) => setProdDesc(e.target.value)}
                        className="w-full rounded-md border border-strong bg-surface-alt px-3 py-2 text-xs text-ink placeholder:text-ink-muted focus:border-accent focus:outline-none"
                      />
                    </label>
                    <Button type="submit">Publish Product</Button>
                  </form>
                ) : (
                  <form onSubmit={handleCreateService} className="space-y-4">
                    <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
                      <label className="block space-y-1.5 text-xs text-ink-2">
                        <span>Service Code</span>
                        <input
                          required
                          placeholder="e.g. SRV-AUDIT-01"
                          value={srvCode}
                          onChange={(e) => setSrvCode(e.target.value)}
                          className={inputClass}
                        />
                      </label>
                      <label className="block space-y-1.5 text-xs text-ink-2">
                        <span>Marketplace Category</span>
                        <select
                          value={listingCatId}
                          onChange={(e) => setListingCatId(e.target.value)}
                          className={inputClass}
                        >
                          {categories.map((c) => (
                            <option key={c.id} value={c.id}>
                              {c.name}
                            </option>
                          ))}
                        </select>
                      </label>
                      <label className="block space-y-1.5 text-xs text-ink-2 md:col-span-2">
                        <span>Service Title</span>
                        <input
                          required
                          minLength={3}
                          placeholder="e.g. Full WooCommerce Store Setup & Speed Audit"
                          value={srvTitle}
                          onChange={(e) => setSrvTitle(e.target.value)}
                          className={inputClass}
                        />
                      </label>
                      <label className="block space-y-1.5 text-xs text-ink-2">
                        <span>Service Rate (Pi)</span>
                        <input
                          required
                          type="number"
                          step="0.01"
                          min="0.01"
                          value={srvRatePi}
                          onChange={(e) => setSrvRatePi(e.target.value)}
                          className={`${inputClass} font-mono`}
                        />
                      </label>
                      <label className="block space-y-1.5 text-xs text-ink-2">
                        <span>Billing Unit</span>
                        <select
                          value={srvBillingUnit}
                          onChange={(e) => setSrvBillingUnit(e.target.value as 'FIXED' | 'HOURLY' | 'MILESTONE')}
                          className={inputClass}
                        >
                          <option value="FIXED">Fixed Price</option>
                          <option value="HOURLY">Hourly Rate</option>
                          <option value="MILESTONE">Per Milestone</option>
                        </select>
                      </label>
                      <label className="block space-y-1.5 text-xs text-ink-2">
                        <span>Estimated Delivery Days</span>
                        <input
                          required
                          type="number"
                          min="1"
                          max="365"
                          value={srvDeliveryDays}
                          onChange={(e) => setSrvDeliveryDays(Number(e.target.value))}
                          className={`${inputClass} font-mono`}
                        />
                      </label>
                      <label className="block space-y-1.5 text-xs text-ink-2">
                        <span>Service Regions (comma-separated)</span>
                        <input
                          value={listingRegions}
                          onChange={(e) => setListingRegions(e.target.value)}
                          placeholder="GLOBAL, US, SG"
                          className={`${inputClass} font-mono`}
                        />
                      </label>
                      <label className="block space-y-1.5 text-xs text-ink-2 md:col-span-2">
                        <span>Service Cover Image URL (optional, https://...)</span>
                        <input
                          type="url"
                          value={listingImageUrl}
                          onChange={(e) => setListingImageUrl(e.target.value)}
                          placeholder="https://example.com/images/service-cover.jpg"
                          className={inputClass}
                        />
                      </label>
                    </div>
                    <label className="block space-y-1.5 text-xs text-ink-2">
                      <span>Scope &amp; Deliverables (min 10 chars)</span>
                      <textarea
                        required
                        minLength={10}
                        rows={3}
                        placeholder="Explain what clients receive, revision rounds, and handoff deliverables..."
                        value={srvDesc}
                        onChange={(e) => setSrvDesc(e.target.value)}
                        className="w-full rounded-md border border-strong bg-surface-alt px-3 py-2 text-xs text-ink placeholder:text-ink-muted focus:border-accent focus:outline-none"
                      />
                    </label>
                    <Button type="submit">Publish Service</Button>
                  </form>
                )}
              </div>

              <div className="rounded-lg border border-subtle bg-surface p-6 space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <h3 className="font-display text-base font-semibold text-ink">
                    Your Marketplace Catalog ({formatInteger(myListings.length)})
                  </h3>
                  <Button type="button" variant="ghost" size="sm" onClick={() => onNavigate('listings')}>
                    View Public Storefront &rarr;
                  </Button>
                </div>
                {myListings.length === 0 ? (
                  <div className="flex items-center gap-3 py-4 text-xs text-ink-2">
                    <Package className="h-4 w-4 shrink-0 text-ink-muted" />
                    <span>You have not published any products or services yet. Use the form above to go live.</span>
                  </div>
                ) : (
                  <div className="divide-y divide-subtle text-xs">
                    {myListings.map((l) => {
                      const isActive = l.is_active === undefined || Number(l.is_active) === 1;
                      const isEditing = editingListingId === l.id;
                      return (
                        <div key={l.id} className="py-3 space-y-3">
                          <div className="flex flex-wrap items-center justify-between gap-3">
                            <div className="space-y-0.5 min-w-0">
                              <div className="flex flex-wrap items-center gap-2">
                                <span className="font-semibold text-ink">{l.title}</span>
                                <StatusText tone={isActive ? 'good' : 'warn'}>
                                  {isActive ? 'ACTIVE' : 'PAUSED'}
                                </StatusText>
                                {l.source_type && l.source_type !== 'MANUAL' && (
                                  <span className="font-mono text-[10px] text-accent">[{l.source_type}]</span>
                                )}
                              </div>
                              <div className="text-ink-2">
                                {l.sku ? `SKU: ${l.sku} · ` : ''}
                                {l.listingType === 'SERVICE' ? 'Service' : 'Product'} · {l.category_name || 'General'} ·{' '}
                                {l.listingType === 'PRODUCT'
                                  ? `${formatInteger(l.quantity_available ?? 0)} in stock`
                                  : `${l.billing_unit || 'FIXED'} · ${l.delivery_days ?? 7}d delivery`}
                              </div>
                            </div>
                            <div className="flex flex-wrap items-center gap-2 shrink-0">
                              <span className="font-mono font-semibold text-accent tabular-nums mr-1">
                                {formatPi(l.pricePi)}
                              </span>
                              <Button
                                type="button"
                                variant="secondary"
                                size="sm"
                                onClick={() => (isEditing ? setEditingListingId(null) : startEditListing(l))}
                              >
                                {isEditing ? 'Close' : 'Edit'}
                              </Button>
                              <Button
                                type="button"
                                variant={isActive ? 'ghost' : 'secondary'}
                                size="sm"
                                onClick={() => void handleToggleListingActive(l)}
                              >
                                {isActive ? 'Pause' : 'Reactivate'}
                              </Button>
                              <Button
                                type="button"
                                variant="danger"
                                size="sm"
                                onClick={() => requestDeleteListing(l)}
                              >
                                <Trash2 className="h-3.5 w-3.5" />
                                Delete
                              </Button>
                            </div>
                          </div>

                          {isEditing && (
                            <form
                              onSubmit={handleSaveEditListing}
                              className="rounded-md border border-subtle bg-surface-alt p-4 space-y-3"
                            >
                              <div className="grid grid-cols-1 gap-3 md:grid-cols-3">
                                <label className="block space-y-1 text-xs text-ink-2 md:col-span-2">
                                  <span>Title</span>
                                  <input
                                    required
                                    minLength={3}
                                    value={editTitle}
                                    onChange={(e) => setEditTitle(e.target.value)}
                                    className={inputClass}
                                  />
                                </label>
                                <label className="block space-y-1 text-xs text-ink-2">
                                  <span>{editListingType === 'PRODUCT' ? 'Unit Price (Pi)' : 'Service Rate (Pi)'}</span>
                                  <input
                                    required
                                    type="number"
                                    step="0.01"
                                    min="0.01"
                                    value={editPricePi}
                                    onChange={(e) => setEditPricePi(e.target.value)}
                                    className={`${inputClass} font-mono`}
                                  />
                                </label>
                                {editListingType === 'PRODUCT' ? (
                                  <label className="block space-y-1 text-xs text-ink-2">
                                    <span>Available Stock</span>
                                    <input
                                      required
                                      type="number"
                                      min="0"
                                      value={editStock}
                                      onChange={(e) => setEditStock(Number(e.target.value))}
                                      className={`${inputClass} font-mono`}
                                    />
                                  </label>
                                ) : (
                                  <>
                                    <label className="block space-y-1 text-xs text-ink-2">
                                      <span>Billing Unit</span>
                                      <select
                                        value={editBillingUnit}
                                        onChange={(e) =>
                                          setEditBillingUnit(e.target.value as 'FIXED' | 'HOURLY' | 'MILESTONE')
                                        }
                                        className={inputClass}
                                      >
                                        <option value="FIXED">Fixed Price</option>
                                        <option value="HOURLY">Hourly Rate</option>
                                        <option value="MILESTONE">Per Milestone</option>
                                      </select>
                                    </label>
                                    <label className="block space-y-1 text-xs text-ink-2">
                                      <span>Delivery Days</span>
                                      <input
                                        required
                                        type="number"
                                        min="1"
                                        max="365"
                                        value={editDeliveryDays}
                                        onChange={(e) => setEditDeliveryDays(Number(e.target.value))}
                                        className={`${inputClass} font-mono`}
                                      />
                                    </label>
                                  </>
                                )}
                              </div>
                              <label className="block space-y-1 text-xs text-ink-2">
                                <span>Image URL (optional, https://...)</span>
                                <input
                                  type="url"
                                  value={editImageUrl}
                                  onChange={(e) => setEditImageUrl(e.target.value)}
                                  placeholder="https://example.com/images/listing.jpg"
                                  className={inputClass}
                                />
                              </label>
                              <label className="block space-y-1 text-xs text-ink-2">
                                <span>Description (min 10 chars)</span>
                                <textarea
                                  required
                                  minLength={10}
                                  rows={2}
                                  value={editDesc}
                                  onChange={(e) => setEditDesc(e.target.value)}
                                  className="w-full rounded-md border border-strong bg-surface px-3 py-2 text-xs text-ink focus:border-accent focus:outline-none"
                                />
                              </label>
                              <div className="flex flex-wrap items-center gap-2">
                                <Button type="submit" size="sm" disabled={editBusy}>
                                  {editBusy ? 'Saving...' : 'Save Changes'}
                                </Button>
                                <Button
                                  type="button"
                                  variant="ghost"
                                  size="sm"
                                  onClick={() => setEditingListingId(null)}
                                >
                                  Cancel
                                </Button>
                              </div>
                            </form>
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>

              {/* CSV / Feed Bulk Importer */}
              <div className="rounded-lg border border-subtle bg-surface p-6 space-y-4">
                <div className="flex flex-wrap items-center justify-between gap-2 border-b border-subtle pb-3">
                  <div className="flex items-center gap-2">
                    <Upload className="h-4 w-4 text-accent" />
                    <div>
                      <h3 className="font-display text-base font-semibold text-ink">
                        Bulk Catalog Import (CSV / Structured Feed)
                      </h3>
                      <p className="text-xs text-ink-2">
                        Preview dry-run validation and import products with SKU conflict control (`UPDATE` or `SKIP`).
                      </p>
                    </div>
                  </div>
                </div>

                {stores.length === 0 ? (
                  <AlertBanner
                    variant="info"
                    message="Connect a storefront under the Storefronts tab first so imported listings are scoped to a store."
                  />
                ) : (
                  <div className="space-y-3">
                    <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                      <label className="block space-y-1 text-xs text-ink-2">
                        <span>Target Storefront</span>
                        <select
                          value={csvStoreId}
                          onChange={(e) => setCsvStoreId(e.target.value)}
                          className={inputClass}
                        >
                          {stores.map((s) => (
                            <option key={String(s.id)} value={String(s.id)}>
                              {String(s.store_name)} ({String(s.platform)})
                            </option>
                          ))}
                        </select>
                      </label>
                      <label className="block space-y-1 text-xs text-ink-2">
                        <span>Duplicate SKU Conflict Mode</span>
                        <select
                          value={csvConflictMode}
                          onChange={(e) => setCsvConflictMode(e.target.value as 'UPDATE' | 'SKIP')}
                          className={inputClass}
                        >
                          <option value="UPDATE">UPDATE existing SKU prices &amp; stock</option>
                          <option value="SKIP">SKIP duplicate SKUs</option>
                        </select>
                      </label>
                    </div>

                    <label className="block space-y-1 text-xs text-ink-2">
                      <span>CSV Content (headers: sku, title, description, price_pi, stock, category_slug, image_url)</span>
                      <textarea
                        rows={5}
                        value={csvContent}
                        onChange={(e) => setCsvContent(e.target.value)}
                        className="w-full rounded-md border border-strong bg-surface-alt px-3 py-2 font-mono text-xs text-ink focus:border-accent focus:outline-none"
                      />
                    </label>

                    <div className="flex flex-wrap items-center gap-2">
                      <Button
                        type="button"
                        variant="secondary"
                        size="sm"
                        disabled={csvBusy}
                        onClick={() => void handleCsvImport(true)}
                      >
                        {csvBusy ? 'Validating...' : 'Preview Dry-Run'}
                      </Button>
                      <Button
                        type="button"
                        size="sm"
                        disabled={csvBusy}
                        onClick={() => void handleCsvImport(false)}
                      >
                        {csvBusy ? 'Importing...' : 'Import to Storefront Catalog'}
                      </Button>
                    </div>

                    {csvPreview && (
                      <div className="rounded-md border border-accent/35 bg-surface-alt p-3.5 space-y-2 text-xs">
                        <div className="font-semibold text-ink">
                          Dry-Run Validated: {csvPreview.totalValid} item(s)
                        </div>
                        {csvPreview.warnings.length > 0 && (
                          <ul className="list-disc pl-4 text-warn space-y-0.5">
                            {csvPreview.warnings.map((w, idx) => (
                              <li key={idx}>{w}</li>
                            ))}
                          </ul>
                        )}
                        {csvPreview.preview.length > 0 && (
                          <div className="overflow-x-auto">
                            <table className="w-full text-left font-mono text-[11px]">
                              <thead className="border-b border-subtle text-ink-muted">
                                <tr>
                                  <th className="py-1 pr-3">SKU</th>
                                  <th className="py-1 pr-3">Title</th>
                                  <th className="py-1 pr-3">Pi Price</th>
                                  <th className="py-1">Stock</th>
                                </tr>
                              </thead>
                              <tbody className="divide-y divide-subtle">
                                {csvPreview.preview.slice(0, 10).map((row, idx) => (
                                  <tr key={idx}>
                                    <td className="py-1 pr-3">{String(row.sku || '-')}</td>
                                    <td className="py-1 pr-3 font-sans">{String(row.title || '')}</td>
                                    <td className="py-1 pr-3 text-accent">{String(row.pricePi || '0')} π</td>
                                    <td className="py-1">{String(row.stock ?? 0)}</td>
                                  </tr>
                                ))}
                              </tbody>
                            </table>
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                )}
              </div>
            </div>
          )}

          {section === 'orders' && (
            <div className="space-y-6">
              <div className="rounded-lg border border-subtle bg-surface p-6 space-y-4">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div>
                    <h2 className="font-display text-lg font-semibold text-ink">Orders &amp; Payment Reconciliation</h2>
                    <p className="text-xs text-ink-muted">
                      Verify buyer Pi transactions on the official Pi Block Explorer, reconcile pending payments, and mark fulfilled orders.
                    </p>
                  </div>
                  <div className="flex flex-wrap items-center gap-2">
                    <Button
                      type="button"
                      size="sm"
                      variant="secondary"
                      disabled={ordersRefreshing}
                      onClick={() => void handleRefreshOrders()}
                    >
                      <RefreshCw className={`h-3.5 w-3.5 ${ordersRefreshing ? 'animate-spin' : ''}`} />
                      <span>{ordersRefreshing ? 'Refreshing...' : 'Refresh Orders'}</span>
                    </Button>
                    <button
                      type="button"
                      aria-pressed={ordersAutoRefresh}
                      onClick={() => setOrdersAutoRefresh((prev) => !prev)}
                      className={`inline-flex min-h-[34px] items-center gap-1.5 rounded-md border px-2.5 py-1 text-xs font-medium cursor-pointer transition-colors ${
                        ordersAutoRefresh
                          ? 'border-accent bg-accent-soft text-accent'
                          : 'border-strong bg-surface-alt text-ink-2 hover:text-ink'
                      }`}
                    >
                      <span>Auto-Refresh (30s): {ordersAutoRefresh ? 'On' : 'Off'}</span>
                    </button>
                  </div>
                </div>
                {recentOrders.length === 0 ? (
                  <div className="flex flex-wrap items-center justify-between gap-3">
                    <p className="text-xs text-ink-muted">No buyer orders received yet. Refresh to check the latest merchant-side orders.</p>
                    <Button type="button" size="sm" variant="secondary" onClick={() => void loadDashboard()}>
                      Refresh Orders
                    </Button>
                  </div>
                ) : (
                  <>
                    <div className="md:hidden space-y-2.5">
                      {recentOrders.map((o) => {
                        const oid = String(o.id);
                        const oRef = String(o.order_reference);
                        const isPaid = String(o.status) === 'PAID';
                        const isFulfilled = String(o.status) === 'FULFILLED';
                        const piPaymentId = o.pi_payment_id ? String(o.pi_payment_id) : '';
                        const piTxid = o.pi_txid ? String(o.pi_txid) : '';
                        const networkEnv = String(o.network_environment || activeStoreEnv);
                        const explorerHref = buildPiBlockExplorerTxUrl(piTxid || null, networkEnv);
                        const payStatus = String(o.payment_status || 'UNPAID');
                        const localSettlementStatus = String(o.local_settlement_status || 'NONE');
                        const needsRecovery =
                          localSettlementStatus === 'PI_COMPLETE_CONFIRMED' ||
                          localSettlementStatus === 'RECOVERY_REQUIRED';
                        const canReconcile =
                          Boolean(piPaymentId) &&
                          (payStatus === 'PENDING' || payStatus === 'APPROVED' || needsRecovery);
                        return (
                          <div key={oid} className="rounded-md border border-subtle bg-surface-alt p-3 text-xs space-y-2">
                            <div className="flex items-center justify-between font-mono">
                              <span className="text-ink">
                                <PrivacyMask>{oRef}</PrivacyMask>
                              </span>
                              <StatusText tone={isPaid || isFulfilled ? 'good' : 'gold'}>
                                {humanizeStatus(o.status)}
                              </StatusText>
                            </div>
                            <div className="text-ink-2 truncate">{String(o.buyer_email)}</div>
                            <div className="text-ink-muted space-y-0.5">
                              <div>
                                Buyer Payment: {humanizeStatus(payStatus)} · {getPiNetworkDisplayLabel(networkEnv)}
                              </div>
                              {piTxid ? (
                                <div className="flex flex-wrap items-center gap-2">
                                  <span className="font-mono text-[10px] text-good truncate max-w-[170px]" title={piTxid}>
                                    TXID: <PrivacyMask>{piTxid}</PrivacyMask>
                                  </span>
                                  {explorerHref && (
                                    <a
                                      href={explorerHref}
                                      target="_blank"
                                      rel="noopener noreferrer"
                                      className="inline-flex items-center gap-0.5 text-[11px] font-medium text-accent hover:underline"
                                    >
                                      <span>Verify on Explorer</span>
                                      <ExternalLink className="h-3 w-3" />
                                    </a>
                                  )}
                                </div>
                              ) : null}
                              {Boolean(o.seller_payout_status) && (
                                <div className="text-[11px] text-ink-2">
                                  Seller Payout: {humanizeStatus(o.seller_payout_status)}
                                </div>
                              )}
                            </div>
                            <div className="flex flex-wrap gap-2 border-t border-subtle pt-2">
                              <Button
                                type="button"
                                size="sm"
                                variant="secondary"
                                onClick={() => setSelectedOrderDetail(o)}
                              >
                                <Eye className="h-3.5 w-3.5" />
                                <span>Blockchain Details</span>
                              </Button>
                              {(isPaid || isFulfilled || Boolean(o.lifecycle_stage)) && (
                                <Button
                                  type="button"
                                  size="sm"
                                  variant="secondary"
                                  onClick={() => openLifecycleModal(o)}
                                >
                                  <Truck className="h-3.5 w-3.5" />
                                  <span>Track / Lifecycle</span>
                                </Button>
                              )}
                            </div>
                            {canReconcile && (
                              <div className="border-t border-subtle pt-2">
                                <Button
                                  type="button"
                                  size="sm"
                                  variant="secondary"
                                  disabled={reconcileBusyId === piPaymentId}
                                  onClick={() => void handleReconcileOrderPayment(piPaymentId, oRef)}
                                  className="w-full"
                                >
                                  {reconcileBusyId === piPaymentId ? 'Reconciling with Pi...' : 'Reconcile Pi Payment'}
                                </Button>
                              </div>
                            )}
                            {isPaid && (
                              <div className="space-y-2 border-t border-subtle pt-2">
                                <input
                                  placeholder="Tracking ref (optional)"
                                  value={fulfillTracking[oid] || ''}
                                  onChange={(e) => setFulfillTracking((prev) => ({ ...prev, [oid]: e.target.value }))}
                                  className="w-full min-h-[36px] rounded border border-strong bg-surface px-2.5 py-1 text-xs text-ink"
                                />
                                <Button
                                  type="button"
                                  size="sm"
                                  disabled={fulfillBusyId === oid}
                                  onClick={() => void handleFulfillOrder(oid, oRef)}
                                  className="w-full"
                                >
                                  {fulfillBusyId === oid ? 'Marking Fulfilled...' : 'Mark Order Fulfilled'}
                                </Button>
                              </div>
                            )}
                          </div>
                        );
                      })}
                    </div>
                    <div className="hidden md:block overflow-x-auto">
                      <table className="w-full text-left text-xs">
                        <thead className="border-b border-subtle text-ink-muted">
                          <tr>
                            <th className="py-2 pr-3">Order Ref</th>
                            <th className="py-2 pr-3">Buyer</th>
                            <th className="py-2 pr-3">Order Status</th>
                            <th className="py-2 pr-3">Buyer Pi Payment</th>
                            <th className="py-2 pr-3">Seller Payout</th>
                            <th className="py-2 text-right">Actions</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-subtle font-mono">
                          {recentOrders.map((o) => {
                            const oid = String(o.id);
                            const oRef = String(o.order_reference);
                            const isPaid = String(o.status) === 'PAID';
                            const isFulfilled = String(o.status) === 'FULFILLED';
                            const piPaymentId = o.pi_payment_id ? String(o.pi_payment_id) : '';
                            const piTxid = o.pi_txid ? String(o.pi_txid) : '';
                            const networkEnv = String(o.network_environment || activeStoreEnv);
                            const explorerHref = buildPiBlockExplorerTxUrl(piTxid || null, networkEnv);
                            const payStatus = String(o.payment_status || 'UNPAID');
                            const localSettlementStatus = String(o.local_settlement_status || 'NONE');
                            const needsRecovery =
                              localSettlementStatus === 'PI_COMPLETE_CONFIRMED' ||
                              localSettlementStatus === 'RECOVERY_REQUIRED';
                            const canReconcile =
                              Boolean(piPaymentId) &&
                              (payStatus === 'PENDING' || payStatus === 'APPROVED' || needsRecovery);
                            return (
                              <tr key={oid}>
                                <td className="py-2.5 pr-3 text-ink whitespace-nowrap">
                                  <PrivacyMask>{oRef}</PrivacyMask>
                                </td>
                                <td className="py-2.5 pr-3 font-sans text-ink-2">{String(o.buyer_email)}</td>
                                <td className="py-2.5 pr-3 whitespace-nowrap">
                                  <StatusText tone={isPaid || isFulfilled ? 'good' : 'gold'}>
                                    {humanizeStatus(o.status)}
                                  </StatusText>
                                  {Boolean(o.lifecycle_stage) && (
                                    <div className="font-sans text-[10px] text-ink-muted mt-0.5">
                                      {STAGE_LABELS[String(o.lifecycle_stage) as OrderLifecycleStage] ||
                                        humanizeStatus(o.lifecycle_stage)}
                                    </div>
                                  )}
                                </td>
                                <td className="py-2.5 pr-3 text-ink-muted">
                                  <div>{humanizeStatus(payStatus)}</div>
                                  {piTxid ? (
                                    <div className="flex items-center gap-1.5 mt-0.5">
                                      <span className="font-mono text-[10px] text-good max-w-[130px] truncate" title={piTxid}>
                                        <PrivacyMask>{piTxid}</PrivacyMask>
                                      </span>
                                      {explorerHref && (
                                        <a
                                          href={explorerHref}
                                          target="_blank"
                                          rel="noopener noreferrer"
                                          className="inline-flex items-center gap-0.5 font-sans text-[10px] font-medium text-accent hover:underline shrink-0"
                                        >
                                          <span>Explorer</span>
                                          <ExternalLink className="h-2.5 w-2.5" />
                                        </a>
                                      )}
                                    </div>
                                  ) : null}
                                </td>
                                <td className="py-2.5 pr-3 font-sans text-[11px] text-ink-2 whitespace-nowrap">
                                  {isPaid || isFulfilled || o.seller_payout_status
                                    ? humanizeStatus(o.seller_payout_status || 'UNPAID_LEDGER_ACCRUED')
                                    : '—'}
                                </td>
                                <td className="py-2.5 font-sans text-right">
                                  <div className="inline-flex items-center justify-end gap-2">
                                    <Button
                                      type="button"
                                      size="sm"
                                      variant="ghost"
                                      onClick={() => setSelectedOrderDetail(o)}
                                    >
                                      <Eye className="h-3.5 w-3.5" />
                                      <span>Details</span>
                                    </Button>
                                    {(isPaid || isFulfilled || Boolean(o.lifecycle_stage)) && (
                                      <Button
                                        type="button"
                                        size="sm"
                                        variant="secondary"
                                        onClick={() => openLifecycleModal(o)}
                                      >
                                        <Truck className="h-3.5 w-3.5" />
                                        <span>Fulfill / Track</span>
                                      </Button>
                                    )}
                                    {needsRecovery && canReconcile ? (
                                      <Button
                                        type="button"
                                        size="sm"
                                        variant="secondary"
                                        disabled={reconcileBusyId === piPaymentId}
                                        onClick={() => void handleReconcileOrderPayment(piPaymentId, oRef)}
                                      >
                                        {reconcileBusyId === piPaymentId ? 'Reconciling...' : 'Reconcile'}
                                      </Button>
                                    ) : isPaid ? (
                                      <div className="inline-flex items-center gap-2">
                                        <input
                                          aria-label={`Tracking reference for ${oRef}`}
                                          placeholder="Tracking / note (optional)"
                                          value={fulfillTracking[oid] || ''}
                                          onChange={(e) =>
                                            setFulfillTracking((prev) => ({ ...prev, [oid]: e.target.value }))
                                          }
                                          className="w-36 min-h-[34px] rounded border border-strong bg-surface-alt px-2 py-1 text-xs text-ink"
                                        />
                                        <Button
                                          type="button"
                                          size="sm"
                                          disabled={fulfillBusyId === oid}
                                          onClick={() => void handleFulfillOrder(oid, oRef)}
                                        >
                                          {fulfillBusyId === oid ? 'Saving...' : 'Mark Fulfilled'}
                                        </Button>
                                      </div>
                                    ) : isFulfilled ? (
                                      <span className="text-good font-medium">Fulfilled</span>
                                    ) : canReconcile ? (
                                      <Button
                                        type="button"
                                        size="sm"
                                        variant="secondary"
                                        disabled={reconcileBusyId === piPaymentId}
                                        onClick={() => void handleReconcileOrderPayment(piPaymentId, oRef)}
                                      >
                                        {reconcileBusyId === piPaymentId ? 'Reconciling...' : 'Reconcile'}
                                      </Button>
                                    ) : null}
                                  </div>
                                </td>
                              </tr>
                            );
                          })}
                        </tbody>
                      </table>
                    </div>
                  </>
                )}
              </div>

              <div className="rounded-lg border border-subtle bg-surface p-6 space-y-4">
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div>
                    <h3 className="font-display text-base font-semibold text-ink">
                      Seller Payout Ledger &amp; Settlement Status
                    </h3>
                    <p className="text-xs text-ink-2">
                      Separates verified buyer User-to-App payments from your accrued seller net ledger and actual on-chain seller payouts.
                    </p>
                  </div>
                  <div className="flex flex-wrap items-center gap-3 font-mono text-xs">
                    <span className="text-warn">
                      Unpaid Ledger: <PrivacyMask>{formatPi(metrics.unpaidSellerBalancePi ?? metrics.netSellerPi ?? '0')}</PrivacyMask>
                    </span>
                    <span className="text-good">
                      Verified Paid Out: <PrivacyMask>{formatPi(metrics.verifiedPayoutsPi ?? '0')}</PrivacyMask>
                    </span>
                  </div>
                </div>

                {!custodialA2uEnabled && (
                  <AlertBanner
                    variant="info"
                    title="Automated Pi A2U Seller Payouts Disabled"
                    message="ENABLE_CUSTODIAL_A2U_PAYOUTS is disabled. Verified buyer payments accrue in your seller net ledger below until Pi Network KYB, A2U wallet eligibility, and platform owner approval are completed. You may queue eligible paid orders for manual payout review."
                  />
                )}

                {sellerPayouts.length === 0 ? (
                  <p className="text-xs text-ink-muted">
                    No individual seller payout ledger entries recorded yet. Completed orders accrue here automatically after payment verification.
                  </p>
                ) : (
                  <div className="overflow-x-auto">
                    <table className="w-full text-left text-xs">
                      <thead className="border-b border-subtle text-ink-muted">
                        <tr>
                          <th className="py-2 pr-3">Order Ref</th>
                          <th className="py-2 pr-3">Gross / Fee / Net</th>
                          <th className="py-2 pr-3">Payout Status</th>
                          <th className="py-2 pr-3">Seller Payout TXID</th>
                          <th className="py-2 text-right">Action</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-subtle">
                        {sellerPayouts.map((sp) => {
                          const spId = String(sp.id);
                          const spOrderRef = String(sp.order_reference || sp.order_id);
                          const spStatus = String(sp.status || 'UNPAID_LEDGER_ACCRUED');
                          const spNetwork = String(sp.network_environment || activeStoreEnv);
                          const payoutTxid = sp.payout_txid ? String(sp.payout_txid) : '';
                          const payoutExplorerHref = buildPiBlockExplorerTxUrl(payoutTxid || null, spNetwork);
                          const canRequestReview = spStatus === 'UNPAID_LEDGER_ACCRUED' || spStatus === 'FAILED';
                          return (
                            <tr key={spId}>
                              <td className="py-2.5 pr-3 font-mono text-ink whitespace-nowrap">
                                <PrivacyMask>{spOrderRef}</PrivacyMask>
                                <div className="text-[10px] text-ink-muted">{getPiNetworkDisplayLabel(spNetwork)}</div>
                              </td>
                              <td className="py-2.5 pr-3 font-mono tabular-nums whitespace-nowrap">
                                <div className="text-ink">
                                  Net: <span className="font-semibold text-accent"><PrivacyMask>{formatPi(String(sp.netPayoutPi || '0'))}</PrivacyMask></span>
                                </div>
                                <div className="text-[10px] text-ink-muted">
                                  Gross {formatPi(String(sp.grossPi || '0'))} · Fee {formatPi(String(sp.commissionPi || '0'))}
                                </div>
                              </td>
                              <td className="py-2.5 pr-3 whitespace-nowrap">
                                <StatusText
                                  tone={
                                    spStatus === 'SETTLED'
                                      ? 'good'
                                      : spStatus === 'REVERSED_REFUND' || spStatus === 'FAILED'
                                        ? 'bad'
                                        : 'warn'
                                  }
                                >
                                  {humanizeStatus(spStatus)}
                                </StatusText>
                              </td>
                              <td className="py-2.5 pr-3 font-mono text-[11px]">
                                {payoutTxid ? (
                                  <div className="flex items-center gap-1.5">
                                    <span className="text-good max-w-[140px] truncate" title={payoutTxid}>
                                      <PrivacyMask>{payoutTxid}</PrivacyMask>
                                    </span>
                                    {payoutExplorerHref && (
                                      <a
                                        href={payoutExplorerHref}
                                        target="_blank"
                                        rel="noopener noreferrer"
                                        className="inline-flex items-center gap-0.5 font-sans text-[10px] font-medium text-accent hover:underline"
                                      >
                                        <span>Explorer</span>
                                        <ExternalLink className="h-2.5 w-2.5" />
                                      </a>
                                    )}
                                  </div>
                                ) : (
                                  <span className="font-sans text-ink-muted">Not paid out on-chain yet</span>
                                )}
                              </td>
                              <td className="py-2.5 text-right whitespace-nowrap">
                                {canRequestReview ? (
                                  <Button
                                    type="button"
                                    size="sm"
                                    variant="secondary"
                                    disabled={payoutBusyId === spId}
                                    onClick={() => void handleRequestManualPayout(spId, spOrderRef)}
                                  >
                                    {payoutBusyId === spId ? 'Queueing...' : 'Request Manual Review'}
                                  </Button>
                                ) : spStatus === 'MANUAL_REVIEW' ? (
                                  <span className="text-warn font-medium">Queued for Review</span>
                                ) : spStatus === 'SETTLED' ? (
                                  <span className="text-good font-medium">Verified Settled</span>
                                ) : (
                                  <span className="text-ink-muted">—</span>
                                )}
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>

              <div className="rounded-lg border border-subtle bg-surface p-6 space-y-4">
                <div className="flex items-center justify-between gap-2">
                  <div>
                    <h3 className="font-display text-base font-semibold text-ink">Refund Requests &amp; Verified Settlement</h3>
                    <p className="text-xs text-ink-2">
                      Approving a refund authorizes manual settlement only. Orders and payments are marked REFUNDED only after a real Pi refund transaction ID is verified on-chain.
                    </p>
                  </div>
                  <span className="font-mono text-xs text-accent tabular-nums">{refunds.length} total</span>
                </div>
                {refunds.length === 0 ? (
                  <p className="text-xs text-ink-muted">No buyer refund requests recorded for your store.</p>
                ) : (
                  <div className="divide-y divide-subtle">
                    {refunds.map((r) => {
                      const rid = String(r.id);
                      const rStatus = String(r.status || 'REFUND_PENDING');
                      const isActionable =
                        rStatus === 'REFUND_PENDING' || rStatus === 'APPROVED_FOR_MANUAL_EXECUTION';
                      const busy = refundBusyId === rid;
                      return (
                        <div key={rid} className="py-4 space-y-3 text-xs">
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <div className="space-y-0.5">
                              <div className="font-mono font-semibold text-ink">
                                <PrivacyMask>{String(r.order_reference || r.order_id)}</PrivacyMask> ·{' '}
                                <PrivacyMask>{formatPi(String(r.amountPi || '0'))}</PrivacyMask> ·{' '}
                                {String(r.network_environment || activeStoreEnv)}
                              </div>
                              <div className="text-ink-2">Buyer: {String(r.buyer_email || 'Customer')}</div>
                            </div>
                            <StatusText
                              tone={
                                rStatus === 'REFUNDED'
                                  ? 'good'
                                  : rStatus === 'REJECTED'
                                  ? 'bad'
                                  : 'warn'
                              }
                            >
                              {humanizeStatus(rStatus)}
                            </StatusText>
                          </div>
                          <div className="rounded-md border border-subtle bg-surface-alt p-3 text-ink-2">
                            Reason: {String(r.reason || 'Buyer refund request')}
                          </div>
                          {Boolean(r.notes) && (
                            <div className="text-ink-muted">Notes: {String(r.notes)}</div>
                          )}
                          {Boolean(r.a2u_txid) && (
                            <div className="font-mono text-[11px] text-good break-all">
                              Verified Refund TXID: {String(r.a2u_txid)}
                            </div>
                          )}
                          {isActionable && (
                            <div className="space-y-2.5 rounded-md border border-subtle bg-surface-alt p-3">
                              <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                                <input
                                  placeholder="Merchant notes / rejection reason..."
                                  value={refundNotes[rid] || ''}
                                  onChange={(e) =>
                                    setRefundNotes((prev) => ({ ...prev, [rid]: e.target.value }))
                                  }
                                  className="min-h-[38px] rounded-md border border-strong bg-surface px-3 py-1.5 text-xs text-ink placeholder:text-ink-muted focus:border-accent focus:outline-none"
                                />
                                <input
                                  placeholder="Verified Pi Refund TXID (required to mark REFUNDED)"
                                  value={refundTxids[rid] || ''}
                                  onChange={(e) =>
                                    setRefundTxids((prev) => ({ ...prev, [rid]: e.target.value }))
                                  }
                                  className="min-h-[38px] rounded-md border border-strong bg-surface px-3 py-1.5 font-mono text-xs text-ink placeholder:text-ink-muted focus:border-accent focus:outline-none"
                                />
                              </div>
                              <div className="flex flex-wrap gap-2">
                                {rStatus === 'REFUND_PENDING' && (
                                  <Button
                                    type="button"
                                    size="sm"
                                    variant="secondary"
                                    disabled={busy}
                                    onClick={() => void handleResolveRefund(rid, 'APPROVE_FOR_SETTLEMENT')}
                                  >
                                    Approve for Settlement
                                  </Button>
                                )}
                                <Button
                                  type="button"
                                  size="sm"
                                  disabled={busy || !(refundTxids[rid] || '').trim()}
                                  onClick={() => void handleResolveRefund(rid, 'CONFIRM_SETTLED')}
                                >
                                  Verify TXID &amp; Mark Refunded
                                </Button>
                                <Button
                                  type="button"
                                  size="sm"
                                  variant="danger"
                                  disabled={busy}
                                  onClick={() => void handleResolveRefund(rid, 'REJECT')}
                                >
                                  Reject Request
                                </Button>
                              </div>
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>

              <div className="rounded-lg border border-subtle bg-surface p-6 space-y-4">
                <div className="flex items-center justify-between gap-2">
                  <h3 className="font-display text-base font-semibold text-ink">Buyer Disputes &amp; Evidence</h3>
                  <span className="font-mono text-xs text-bad tabular-nums">{disputes.length} total</span>
                </div>
                {disputes.length === 0 ? (
                  <p className="text-xs text-ink-muted">No buyer disputes filed against your orders.</p>
                ) : (
                  <div className="divide-y divide-subtle">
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
                              <div className="font-mono font-semibold text-ink">
                                <PrivacyMask>{String(d.order_reference)}</PrivacyMask> ·{' '}
                                <PrivacyMask>{formatPi(String(d.amountPi || '0'))}</PrivacyMask> · {String(d.reason_category)}
                              </div>
                              <div className="text-ink-2">Buyer: {String(d.buyer_email)}</div>
                            </div>
                            <StatusText tone="bad">{humanizeStatus(d.status)}</StatusText>
                          </div>
                          <div className="rounded-md border border-subtle bg-surface-alt p-3 text-ink-2">
                            {String(d.description)}
                          </div>
                          {evidenceList.length > 0 && (
                            <div className="space-y-1.5">
                              {evidenceList.map((ev, idx) => (
                                <div key={idx} className="rounded-md border border-subtle bg-surface-alt p-2.5 text-ink-2">
                                  <span className="font-mono text-[10px] text-accent mr-2">{ev.type || 'EVIDENCE'}:</span>
                                  <span>{ev.content}</span>
                                </div>
                              ))}
                            </div>
                          )}
                          {d.merchant_response ? (
                            <div className="rounded-md border border-good-border bg-good-soft p-3 text-good">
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
                                className="flex-1 min-h-[40px] rounded-md border border-strong bg-surface-alt px-3 py-2 text-xs text-ink placeholder:text-ink-muted focus:border-accent focus:outline-none"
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

              <div className="rounded-lg border border-subtle bg-surface p-6 space-y-4">
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <RotateCcw className="h-4 w-4 text-accent" />
                    <div>
                      <h3 className="font-display text-base font-semibold text-ink">Buyer Return Requests (RMA)</h3>
                      <p className="text-xs text-ink-2">
                        Approve or reject return requests and link approved RMAs to Pi Refund Requests (REFUND_PENDING until verified TXID settles).
                      </p>
                    </div>
                  </div>
                  <span className="font-mono text-xs text-accent tabular-nums">{merchantReturns.length} total</span>
                </div>
                {merchantReturns.length === 0 ? (
                  <p className="text-xs text-ink-muted">No buyer return requests received for your store.</p>
                ) : (
                  <div className="divide-y divide-subtle">
                    {merchantReturns.map((ret) => {
                      const retId = String(ret.id);
                      const retStatus = String(ret.status || 'REQUESTED');
                      const busy = returnBusyId === retId;
                      return (
                        <div key={retId} className="py-4 space-y-3 text-xs">
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <div className="space-y-0.5">
                              <div className="font-mono font-semibold text-ink">
                                <PrivacyMask>{String(ret.order_reference || ret.order_id)}</PrivacyMask> ·{' '}
                                {humanizeStatus(ret.reason_category)}
                              </div>
                              <div className="text-ink-2">
                                Buyer: {String(ret.buyer_email || 'Customer')} · Order Stage:{' '}
                                {humanizeStatus(ret.lifecycle_stage || 'DELIVERED')}
                              </div>
                            </div>
                            <StatusText
                              tone={
                                retStatus === 'REJECTED'
                                  ? 'bad'
                                  : retStatus === 'APPROVED' || retStatus === 'RETURNED' || retStatus === 'REFUND_LINKED'
                                    ? 'good'
                                    : 'warn'
                              }
                            >
                              {humanizeStatus(retStatus)}
                            </StatusText>
                          </div>
                          <div className="rounded-md border border-subtle bg-surface-alt p-3 text-ink-2">
                            {String(ret.description)}
                          </div>
                          {retStatus !== 'REJECTED' && retStatus !== 'REFUND_LINKED' && (
                            <div className="space-y-2 rounded-md border border-subtle bg-surface-alt p-3">
                              <input
                                placeholder="Merchant review note or return instructions..."
                                value={returnNotes[retId] || ''}
                                onChange={(e) => setReturnNotes((prev) => ({ ...prev, [retId]: e.target.value }))}
                                className="w-full min-h-[38px] rounded-md border border-strong bg-surface px-3 py-1.5 text-xs text-ink"
                              />
                              <div className="flex flex-wrap gap-2">
                                {retStatus === 'REQUESTED' && (
                                  <>
                                    <Button
                                      type="button"
                                      size="sm"
                                      disabled={busy}
                                      onClick={() => void handleReturnDecision(retId, 'APPROVE', true)}
                                    >
                                      Approve &amp; Open Pi Refund (REFUND_PENDING)
                                    </Button>
                                    <Button
                                      type="button"
                                      size="sm"
                                      variant="secondary"
                                      disabled={busy}
                                      onClick={() => void handleReturnDecision(retId, 'APPROVE', false)}
                                    >
                                      Approve RMA Only
                                    </Button>
                                    <Button
                                      type="button"
                                      size="sm"
                                      variant="danger"
                                      disabled={busy}
                                      onClick={() => void handleReturnDecision(retId, 'REJECT', false)}
                                    >
                                      Reject
                                    </Button>
                                  </>
                                )}
                                {retStatus === 'APPROVED' && (
                                  <Button
                                    type="button"
                                    size="sm"
                                    variant="secondary"
                                    disabled={busy}
                                    onClick={() => void handleReturnDecision(retId, 'MARK_RETURNED', true)}
                                  >
                                    Mark Item Returned
                                  </Button>
                                )}
                                {(retStatus === 'APPROVED' || retStatus === 'RETURNED') && !ret.refund_id && (
                                  <Button
                                    type="button"
                                    size="sm"
                                    disabled={busy}
                                    onClick={() => void handleReturnDecision(retId, 'LINK_REFUND', true)}
                                  >
                                    Link to Pi Refund Settlement
                                  </Button>
                                )}
                              </div>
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
              <form onSubmit={handleConnectStore} className="rounded-lg border border-subtle bg-surface p-6 space-y-4">
                <h2 className="font-display text-lg font-semibold text-ink">Connect Storefront</h2>
                <p className="text-xs text-ink-2">
                  Register your WooCommerce website or custom e-commerce storefront to connect API checkout.
                </p>
                <div className="grid grid-cols-1 gap-4 md:grid-cols-3">
                  <input
                    required
                    placeholder="Store Name"
                    value={storeName}
                    onChange={(e) => setStoreName(e.target.value)}
                    className={inputClass}
                  />
                  <select
                    value={storePlatform}
                    onChange={(e) => setStorePlatform(e.target.value)}
                    className={inputClass}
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
                    className={inputClass}
                  />
                </div>
                <Button type="submit">Connect Store ({activeEnvLabel})</Button>
              </form>

              <div className="rounded-lg border border-subtle bg-surface p-6 space-y-3">
                <div className="flex items-center justify-between">
                  <h3 className="font-display text-base font-semibold text-ink">Connected Storefronts</h3>
                  <Button type="button" variant="ghost" size="sm" onClick={() => onNavigate('woocommerce')}>
                    WooCommerce Setup Guide &rarr;
                  </Button>
                </div>
                {stores.length === 0 ? (
                  <p className="text-xs text-ink-muted">No storefronts connected yet.</p>
                ) : (
                  stores.map((s) => {
                    const sid = String(s.id);
                    const isEditing = editingStoreId === sid;
                    return (
                      <div key={sid} className="border-b border-subtle py-3 text-xs space-y-3">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div>
                            <div className="font-semibold text-ink">{String(s.store_name)}</div>
                            <div className="font-mono text-ink-2">
                              {String(s.platform)} · {String(s.store_url)}
                            </div>
                          </div>
                          <div className="flex items-center gap-2">
                            <StatusText tone={String(s.integration_status) === 'PAUSED' ? 'neutral' : 'gold'}>
                              {String(s.environment)} · {humanizeStatus(s.integration_status)}
                            </StatusText>
                            <Button
                              type="button"
                              variant="ghost"
                              size="sm"
                              onClick={() => (isEditing ? setEditingStoreId(null) : startEditStore(s))}
                            >
                              {isEditing ? 'Cancel' : 'Edit'}
                            </Button>
                          </div>
                        </div>
                        {isEditing && (
                          <form
                            onSubmit={handleSaveStoreEdit}
                            className="rounded-md border border-subtle bg-surface-alt p-3 space-y-3"
                          >
                            <div className="grid grid-cols-1 gap-3 md:grid-cols-4">
                              <input
                                required
                                placeholder="Store Name"
                                value={editStoreName}
                                onChange={(e) => setEditStoreName(e.target.value)}
                                className={inputClass}
                              />
                              <select
                                value={editStorePlatform}
                                onChange={(e) => setEditStorePlatform(e.target.value)}
                                className={inputClass}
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
                                value={editStoreUrl}
                                onChange={(e) => setEditStoreUrl(e.target.value)}
                                className={inputClass}
                              />
                              <select
                                value={editStoreStatus}
                                onChange={(e) =>
                                  setEditStoreStatus(e.target.value as 'PENDING' | 'CONNECTED' | 'PAUSED')
                                }
                                className={inputClass}
                              >
                                <option value="CONNECTED">Connected</option>
                                <option value="PENDING">Pending</option>
                                <option value="PAUSED">Paused</option>
                              </select>
                            </div>
                            <div className="flex gap-2">
                              <Button type="submit" size="sm" disabled={editStoreBusy}>
                                {editStoreBusy ? 'Saving...' : 'Save Changes'}
                              </Button>
                              <Button
                                type="button"
                                variant="ghost"
                                size="sm"
                                onClick={() => setEditingStoreId(null)}
                              >
                                Cancel
                              </Button>
                            </div>
                          </form>
                        )}
                      </div>
                    );
                  })
                )}
              </div>

              {/* Modular Storefront Connector & Inventory Sync Panel */}
              <div className="rounded-lg border border-subtle bg-surface p-6 space-y-5">
                <div className="flex flex-wrap items-center justify-between gap-2 border-b border-subtle pb-3">
                  <div>
                    <h3 className="font-display text-base font-semibold text-ink">
                      Storefront Connector &amp; Inventory Sync
                    </h3>
                    <p className="text-xs text-ink-2">
                      Configure official REST API or signed webhook sync for WooCommerce, Shopify, Custom API, or CSV feeds.
                    </p>
                  </div>
                </div>

                {stores.length === 0 ? (
                  <AlertBanner
                    variant="info"
                    message="Connect a storefront above to configure API credentials, webhook HMAC secrets, and inventory sync jobs."
                  />
                ) : (
                  <div className="space-y-4">
                    <div className="grid grid-cols-1 gap-3 md:grid-cols-3">
                      <label className="block space-y-1 text-xs text-ink-2">
                        <span>Storefront</span>
                        <select
                          value={selectedConnectorStoreId}
                          onChange={(e) => setSelectedConnectorStoreId(e.target.value)}
                          className={inputClass}
                        >
                          {stores.map((s) => (
                            <option key={String(s.id)} value={String(s.id)}>
                              {String(s.store_name)} ({String(s.platform)})
                            </option>
                          ))}
                        </select>
                      </label>
                      <label className="block space-y-1 text-xs text-ink-2">
                        <span>Connector Adapter</span>
                        <select
                          value={connectorType}
                          onChange={(e) =>
                            setConnectorType(
                              e.target.value as 'WOOCOMMERCE' | 'SHOPIFY' | 'CUSTOM_API' | 'CSV_FEED'
                            )
                          }
                          className={inputClass}
                        >
                          <option value="WOOCOMMERCE">WooCommerce REST v3</option>
                          <option value="SHOPIFY">Shopify Admin API</option>
                          <option value="CUSTOM_API">Custom JSON Store API</option>
                          <option value="CSV_FEED">CSV / Feed URL</option>
                        </select>
                      </label>
                      <label className="block space-y-1 text-xs text-ink-2">
                        <span>Sync Trigger Mode</span>
                        <select
                          value={connectorSyncMode}
                          onChange={(e) =>
                            setConnectorSyncMode(e.target.value as 'MANUAL' | 'WEBHOOK' | 'SCHEDULED')
                          }
                          className={inputClass}
                        >
                          <option value="MANUAL">Manual On-Demand</option>
                          <option value="WEBHOOK">Inbound HMAC Webhook Delta</option>
                          <option value="SCHEDULED">Scheduled Sync</option>
                        </select>
                      </label>
                    </div>

                    <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
                      <input
                        placeholder="Store API / Feed Base URL (https://...)"
                        value={connectorApiBaseUrl}
                        onChange={(e) => setConnectorApiBaseUrl(e.target.value)}
                        className={inputClass}
                      />
                      <input
                        placeholder="API Key / Consumer Key (optional to update)"
                        value={connectorApiKey}
                        onChange={(e) => setConnectorApiKey(e.target.value)}
                        className={`${inputClass} font-mono`}
                      />
                      <PasswordInput
                        label="API Secret (optional to update)"
                        placeholder={connectorInfo?.hasApiSecret ? 'Configured (enter to replace)' : 'ck_secret / consumer secret'}
                        value={connectorApiSecret}
                        onChange={(e) => setConnectorApiSecret(e.target.value)}
                      />
                      <PasswordInput
                        label="Access Token (optional to update)"
                        placeholder={connectorInfo?.hasAccessToken ? 'Configured (enter to replace)' : 'Shopify / Bearer token'}
                        value={connectorAccessToken}
                        onChange={(e) => setConnectorAccessToken(e.target.value)}
                      />
                    </div>

                    <div className="flex flex-wrap items-center gap-2">
                      <Button
                        type="button"
                        size="sm"
                        disabled={connectorBusy}
                        onClick={() => void handleSaveConnector(false)}
                      >
                        {connectorBusy ? 'Saving...' : 'Save Connector Settings'}
                      </Button>
                      <Button
                        type="button"
                        size="sm"
                        variant="secondary"
                        disabled={connectorBusy}
                        onClick={() => void handleAuthenticateConnector()}
                      >
                        Test Connection
                      </Button>
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        disabled={connectorBusy}
                        onClick={() => void handleSaveConnector(true)}
                      >
                        Rotate Webhook Secret
                      </Button>
                    </div>

                    {newConnectorWebhookSecret && (
                      <AlertBanner
                        variant="warning"
                        title="One-Time Connector Webhook HMAC Secret"
                        message={`Save this HMAC-SHA256 signing secret now: ${newConnectorWebhookSecret}`}
                        onDismiss={() => setNewConnectorWebhookSecret('')}
                      />
                    )}

                    {connectorInfo && (
                      <div className="rounded-md border border-subtle bg-surface-alt p-3 text-xs space-y-1">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <span className="text-ink-2">
                            Inbound Webhook Endpoint:{' '}
                            <code className="font-mono text-accent">
                              /api/v1/merchants/stores/{selectedConnectorStoreId}/connector-webhook
                            </code>
                          </span>
                          <StatusText tone={connectorInfo.syncStatus === 'ERROR' ? 'bad' : 'good'}>
                            {humanizeStatus(connectorInfo.syncStatus || 'CONFIGURED')}
                          </StatusText>
                        </div>
                        {Boolean(connectorInfo.lastSyncedAt) && (
                          <div className="text-[11px] text-ink-muted">
                            Last Synced: {formatDateTime(connectorInfo.lastSyncedAt)}
                          </div>
                        )}
                      </div>
                    )}

                    <div className="border-t border-subtle pt-4 space-y-3">
                      <div className="flex flex-wrap items-end gap-3">
                        <label className="block space-y-1 text-xs text-ink-2">
                          <span>Sync Operation</span>
                          <select
                            value={syncType}
                            onChange={(e) =>
                              setSyncType(e.target.value as 'FULL_IMPORT' | 'INVENTORY_SYNC' | 'PRICE_SYNC')
                            }
                            className={inputClass}
                          >
                            <option value="INVENTORY_SYNC">Delta Inventory Sync</option>
                            <option value="PRICE_SYNC">Price &amp; Discount Sync</option>
                            <option value="FULL_IMPORT">Full Storefront Import</option>
                          </select>
                        </label>
                        <label className="block space-y-1 text-xs text-ink-2">
                          <span>SKU Conflict Rule</span>
                          <select
                            value={syncConflictMode}
                            onChange={(e) => setSyncConflictMode(e.target.value as 'UPDATE' | 'SKIP')}
                            className={inputClass}
                          >
                            <option value="UPDATE">UPDATE existing SKU</option>
                            <option value="SKIP">SKIP existing SKU</option>
                          </select>
                        </label>
                        <Button
                          type="button"
                          size="sm"
                          disabled={connectorBusy}
                          onClick={() => void handleTriggerStoreSync()}
                        >
                          <RefreshCw className={`h-3.5 w-3.5 ${connectorBusy ? 'animate-spin' : ''}`} />
                          <span>Run Sync Now</span>
                        </Button>
                      </div>

                      {syncJobs.length > 0 && (
                        <div className="overflow-x-auto">
                          <table className="w-full text-left text-xs">
                            <thead className="border-b border-subtle text-ink-muted">
                              <tr>
                                <th className="py-2 pr-3">Sync Job</th>
                                <th className="py-2 pr-3">Status</th>
                                <th className="py-2 pr-3">Items (C/U/S/F)</th>
                                <th className="py-2 pr-3">Retries</th>
                                <th className="py-2 text-right">Action</th>
                              </tr>
                            </thead>
                            <tbody className="divide-y divide-subtle">
                              {syncJobs.slice(0, 10).map((job) => {
                                const jid = String(job.id);
                                const retryCount = Number(job.retry_count || 0);
                                const canRetry =
                                  (job.status === 'FAILED' || job.status === 'PARTIAL') && retryCount < 3;
                                return (
                                  <tr key={jid}>
                                    <td className="py-2 pr-3 font-mono">
                                      <div>{humanizeStatus(job.sync_type)}</div>
                                      <div className="text-[10px] text-ink-muted">{formatDateTime(job.created_at)}</div>
                                    </td>
                                    <td className="py-2 pr-3">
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
                                    </td>
                                    <td className="py-2 pr-3 font-mono">
                                      {String(job.items_created ?? 0)} / {String(job.items_updated ?? 0)} /{' '}
                                      {String(job.items_skipped ?? 0)} / {String(job.items_failed ?? 0)}
                                    </td>
                                    <td className="py-2 pr-3 font-mono">{retryCount} / 3</td>
                                    <td className="py-2 text-right">
                                      {canRetry ? (
                                        <Button
                                          type="button"
                                          size="sm"
                                          variant="secondary"
                                          disabled={retryingJobId === jid}
                                          onClick={() => void handleRetrySyncJob(jid)}
                                        >
                                          {retryingJobId === jid ? 'Retrying...' : 'Retry'}
                                        </Button>
                                      ) : (
                                        <span className="text-ink-muted">—</span>
                                      )}
                                    </td>
                                  </tr>
                                );
                              })}
                            </tbody>
                          </table>
                        </div>
                      )}
                    </div>
                  </div>
                )}
              </div>
            </div>
          )}

          {section === 'developers' && (
            <div className="space-y-6">
              <form onSubmit={handleCreateKey} className="rounded-lg border border-subtle bg-surface p-6 space-y-4">
                <div className="flex items-center gap-2 text-base font-semibold text-ink">
                  <KeyRound className="h-4 w-4 text-accent" />
                  <span>Merchant API Keys</span>
                </div>
                <div className="flex flex-col gap-3 sm:flex-row">
                  <input
                    required
                    value={keyLabel}
                    onChange={(e) => setKeyLabel(e.target.value)}
                    className={`${inputClass} flex-1`}
                  />
                  <Button type="submit">Generate Key</Button>
                </div>
                {newPlaintextKey && (
                  <div className="rounded-md border border-accent/40 bg-accent-soft p-3 font-mono text-xs text-accent break-all">
                    Copy now (shown once): {newPlaintextKey}
                  </div>
                )}
                <div className="divide-y divide-subtle text-xs">
                  {apiKeys.map((k) => (
                    <div key={String(k.id)} className="flex flex-wrap items-center justify-between gap-2 py-2.5">
                      <div>
                        <span className="text-ink font-medium">{String(k.label)}</span>{' '}
                        <span className="font-mono text-ink-2">({String(k.key_prefix)}...)</span>
                        <span className="ml-2 text-[11px] text-ink-muted">{String(k.environment)}</span>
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

              <form onSubmit={handleCreateWebhook} className="rounded-lg border border-subtle bg-surface p-6 space-y-4">
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <Webhook className="h-4 w-4 text-accent" />
                    <h3 className="font-display text-base font-semibold text-ink">Webhook Endpoints</h3>
                  </div>
                  <span className="text-[11px] text-ink-muted">HTTPS · HMAC-SHA256</span>
                </div>
                <div className="flex flex-col gap-3 sm:flex-row">
                  <input
                    required
                    type="url"
                    value={webhookUrl}
                    onChange={(e) => setWebhookUrl(e.target.value)}
                    className={`${inputClass} flex-1 font-mono`}
                  />
                  <Button type="submit" variant="secondary">
                    Add Endpoint
                  </Button>
                </div>
                {newWebhookSecret && (
                  <div className="rounded-md border border-accent/40 bg-accent-soft p-3 font-mono text-xs text-accent break-all">
                    Signing Secret (shown once): {newWebhookSecret}
                  </div>
                )}
                <div className="divide-y divide-subtle text-xs">
                  {webhooks.map((w) => (
                    <div key={String(w.id)} className="flex flex-wrap items-center justify-between gap-2 py-2.5 font-mono">
                      <div className="min-w-0">
                        <div className="text-ink truncate">{String(w.url)}</div>
                        <div className="text-[11px] text-ink-muted">{String(w.signing_secret_preview)}...</div>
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

              <div className="rounded-lg border border-subtle bg-surface p-6 space-y-3">
                <h3 className="font-display text-base font-semibold text-ink">Recent Webhook Deliveries</h3>
                {webhookLogs.length === 0 ? (
                  <p className="text-xs text-ink-muted">No outbound webhook events dispatched yet.</p>
                ) : (
                  <div className="overflow-x-auto">
                    <table className="w-full text-left text-xs">
                      <thead className="border-b border-subtle text-ink-muted">
                        <tr>
                          <th className="py-2">Event</th>
                          <th className="py-2">Status</th>
                          <th className="py-2">HTTP</th>
                          <th className="py-2">Details</th>
                          <th className="py-2">Time</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-subtle font-mono">
                        {webhookLogs.map((log) => (
                          <tr key={String(log.id)}>
                            <td className="py-2 text-ink">{String(log.event_type)}</td>
                            <td
                              className={`py-2 ${
                                log.delivery_status === 'DELIVERED'
                                  ? 'text-good'
                                  : log.delivery_status === 'FAILED'
                                    ? 'text-bad'
                                    : 'text-accent'
                              }`}
                            >
                              {humanizeStatus(log.delivery_status)}
                            </td>
                            <td className="py-2 text-ink-2">{log.http_status ? String(log.http_status) : '—'}</td>
                            <td className="py-2 text-ink-2 max-w-xs truncate">{String(log.last_error || 'OK')}</td>
                            <td className="py-2 text-ink-muted">{formatDateTime(log.created_at)}</td>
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
              <form onSubmit={handleCreateRecurringPlan} className="rounded-lg border border-subtle bg-surface p-6 space-y-4">
                <div className="flex items-center gap-2">
                  <CalendarClock className="h-4 w-4 text-accent shrink-0" />
                  <h2 className="font-display text-lg font-semibold text-ink">Create Recurring Billing Plan</h2>
                </div>
                <p className="text-xs text-ink-2">
                  Create subscription plans and bill customers with Pi invoice orders.
                </p>
                <div className="grid grid-cols-1 gap-4 md:grid-cols-3">
                  <input
                    required
                    placeholder="Plan Name (e.g. Monthly Cloud Hosting)"
                    value={planName}
                    onChange={(e) => setPlanName(e.target.value)}
                    className={inputClass}
                  />
                  <select
                    value={planInterval}
                    onChange={(e) => setPlanInterval(e.target.value as typeof planInterval)}
                    className={inputClass}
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
                    className={`${inputClass} font-mono`}
                  />
                </div>
                <input
                  placeholder="Optional billing terms or deliverable description"
                  value={planDesc}
                  onChange={(e) => setPlanDesc(e.target.value)}
                  className={inputClass}
                />
                <Button type="submit">Create Recurring Plan</Button>
              </form>

              <div className="rounded-lg border border-subtle bg-surface p-6 space-y-3">
                <h3 className="font-display text-base font-semibold text-ink">Configured Plans</h3>
                {recurringPlans.length === 0 ? (
                  <p className="text-xs text-ink-muted">No recurring plans created yet.</p>
                ) : (
                  <div className="divide-y divide-subtle text-xs">
                    {recurringPlans.map((pl) => (
                      <div key={String(pl.id)} className="flex flex-wrap items-center justify-between gap-3 py-2.5">
                        <div className="space-y-0.5">
                          <div className="font-semibold text-ink">{String(pl.plan_name)}</div>
                          <div className="font-mono text-ink-2">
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

              <form onSubmit={handleEnrollSubscription} className="rounded-lg border border-subtle bg-surface p-6 space-y-4">
                <h3 className="font-display text-base font-semibold text-ink">Issue Customer Invoice</h3>
                <div className="grid grid-cols-1 gap-4 md:grid-cols-3">
                  <select
                    required
                    value={subPlanId}
                    onChange={(e) => setSubPlanId(e.target.value)}
                    className={inputClass}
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
                    className={inputClass}
                  />
                  <input
                    placeholder="Customer Pi Wallet (optional)"
                    value={subCustomerWallet}
                    onChange={(e) => setSubCustomerWallet(e.target.value)}
                    className={`${inputClass} font-mono`}
                  />
                </div>
                <label className="flex items-center gap-2 text-xs text-ink-2 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={issueInitialInvoice}
                    onChange={(e) => setIssueInitialInvoice(e.target.checked)}
                    className="accent-[var(--theme-accent-fill)]"
                  />
                  <span>Generate first invoice immediately</span>
                </label>
                <Button type="submit">Enroll Customer &amp; Issue Invoice</Button>
              </form>

              <div className="rounded-lg border border-subtle bg-surface p-6 space-y-3">
                <h3 className="font-display text-base font-semibold text-ink">Customer Subscriptions</h3>
                {customerSubscriptions.length === 0 ? (
                  <p className="text-xs text-ink-muted">No customers enrolled yet.</p>
                ) : (
                  <div className="overflow-x-auto">
                    <table className="w-full text-left text-xs">
                      <thead className="border-b border-subtle text-ink-muted">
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
                      <tbody className="divide-y divide-subtle font-mono">
                        {customerSubscriptions.map((sub) => (
                          <tr key={String(sub.id)}>
                            <td className="py-2.5 pr-4 font-sans text-ink">{String(sub.customer_email)}</td>
                            <td className="py-2.5 pr-4 font-sans text-ink-2">
                              {String(sub.plan_name)} ({String(sub.interval)})
                            </td>
                            <td className="py-2.5 pr-4 text-right text-accent tabular-nums whitespace-nowrap">
                              {formatPi(String(sub.amountPi))}
                            </td>
                            <td className="py-2.5 pr-4 text-ink-2 tabular-nums">{String(sub.cycles_billed ?? 0)}</td>
                            <td className="py-2.5 pr-4 text-ink-2 tabular-nums whitespace-nowrap">
                              {String(sub.next_billing_at).slice(0, 10)}
                            </td>
                            <td className="py-2.5 pr-4 text-ink-2 whitespace-nowrap">{humanizeStatus(sub.status)}</td>
                            <td className="py-2.5 text-right space-x-2 whitespace-nowrap font-sans">
                              {sub.status === 'ACTIVE' && (
                                <>
                                  <button
                                    type="button"
                                    onClick={() => handleGenerateNextInvoice(String(sub.id))}
                                    className="text-xs font-semibold text-accent hover:underline cursor-pointer"
                                  >
                                    Issue Invoice
                                  </button>
                                  <button
                                    type="button"
                                    onClick={() => handleUpdateSubscriptionStatus(String(sub.id), 'PAUSED')}
                                    className="text-xs text-ink-2 hover:underline cursor-pointer"
                                  >
                                    Pause
                                  </button>
                                </>
                              )}
                              {sub.status === 'PAUSED' && (
                                <button
                                  type="button"
                                  onClick={() => handleUpdateSubscriptionStatus(String(sub.id), 'ACTIVE')}
                                  className="text-xs text-good hover:underline cursor-pointer"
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
                                  className="text-xs text-bad hover:underline cursor-pointer"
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

              <div className="rounded-lg border border-subtle bg-surface p-6 space-y-3">
                <h3 className="font-display text-base font-semibold text-ink">Issued Invoices</h3>
                {recurringInvoices.length === 0 ? (
                  <p className="text-xs text-ink-muted">No invoices issued yet.</p>
                ) : (
                  <div className="overflow-x-auto">
                    <table className="w-full text-left text-xs">
                      <thead className="border-b border-subtle text-ink-muted">
                        <tr>
                          <th className="py-2 pr-4">Invoice Ref</th>
                          <th className="py-2 pr-4">Customer</th>
                          <th className="py-2 pr-4">Cycle</th>
                          <th className="py-2 pr-4 text-right">Amount</th>
                          <th className="py-2 pr-4">Status</th>
                          <th className="py-2">Payment</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-subtle font-mono">
                        {recurringInvoices.map((inv) => (
                          <tr key={String(inv.id)}>
                            <td className="py-2.5 pr-4 text-ink whitespace-nowrap">
                              <PrivacyMask>{String(inv.order_reference)}</PrivacyMask>
                            </td>
                            <td className="py-2.5 pr-4 font-sans text-ink-2">{String(inv.buyer_email)}</td>
                            <td className="py-2.5 pr-4 font-sans text-ink-2">{String(inv.item_title || '-')}</td>
                            <td className="py-2.5 pr-4 text-right text-accent tabular-nums whitespace-nowrap">
                              <PrivacyMask>{formatPi(String(inv.totalPi))}</PrivacyMask>
                            </td>
                            <td className="py-2.5 pr-4 text-ink-2 whitespace-nowrap">{humanizeStatus(inv.status)}</td>
                            <td className="py-2.5 text-ink-muted whitespace-nowrap">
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
              <div className="rounded-lg border border-subtle bg-surface p-6 space-y-4">
                <div>
                  <h2 className="font-display text-lg font-semibold text-ink">Quick Send Payment Request</h2>
                  <p className="text-xs text-ink-2">
                    {custodialA2uEnabled
                      ? 'Custodial payout mode enabled: dispatches queue for Pi App-to-User settlement.'
                      : 'Creates a tracked Pi payment request awaiting customer or partner confirmation.'}
                  </p>
                </div>

                <form onSubmit={handleQuickSend} className="space-y-4">
                  <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
                    <label className="block space-y-1.5">
                      <span className="block text-[11px] font-medium text-ink-2">Recipient Pi Wallet Address</span>
                      <input
                        required
                        placeholder="G... or saved counterparty identifier"
                        value={qsAddress}
                        onChange={(e) => setQsAddress(e.target.value)}
                        className={`${inputClass} font-mono`}
                      />
                    </label>
                    <label className="block space-y-1.5">
                      <span className="block text-[11px] font-medium text-ink-2">Recipient Label</span>
                      <input
                        placeholder="e.g. Verified Logistics Partner"
                        value={qsLabel}
                        onChange={(e) => setQsLabel(e.target.value)}
                        className={inputClass}
                      />
                    </label>
                    <label className="block space-y-1.5">
                      <span className="block text-[11px] font-medium text-ink-2">Recipient Email (Optional)</span>
                      <input
                        type="email"
                        placeholder="recipient@example.com"
                        value={qsEmail}
                        onChange={(e) => setQsEmail(e.target.value)}
                        className={inputClass}
                      />
                    </label>
                    <label className="block space-y-1.5">
                      <span className="block text-[11px] font-medium text-ink-2">Amount (Pi)</span>
                      <input
                        required
                        type="number"
                        step="0.0000001"
                        min="0.0000001"
                        value={qsAmountPi}
                        onChange={(e) => setQsAmountPi(e.target.value)}
                        className={`${inputClass} font-mono`}
                      />
                    </label>
                  </div>
                  <label className="block space-y-1.5">
                    <span className="block text-[11px] font-medium text-ink-2">Memo / Reference</span>
                    <input
                      maxLength={240}
                      value={qsMemo}
                      onChange={(e) => setQsMemo(e.target.value)}
                      className={inputClass}
                    />
                  </label>
                  {needsQsStepUp && (
                    <div className="rounded-md border border-accent/40 bg-accent-soft p-3.5 flex flex-wrap items-center justify-between gap-3 text-xs">
                      <div className="flex items-center gap-2 text-ink">
                        <Fingerprint className="h-4 w-4 text-accent shrink-0" />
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

              <div className="rounded-lg border border-subtle bg-surface p-6 space-y-4">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <Star className="h-4 w-4 text-accent fill-current shrink-0" />
                    <h3 className="font-display text-base font-semibold text-ink">Saved Wallet Bookmarks</h3>
                  </div>
                  <span className="font-mono text-xs text-ink-2 tabular-nums">{favoriteWallets.length} saved</span>
                </div>

                <form onSubmit={handleAddFavoriteWallet} className="grid grid-cols-1 gap-3 sm:grid-cols-12">
                  <input
                    required
                    placeholder="Pi wallet address to bookmark..."
                    value={favAddressInput}
                    onChange={(e) => setFavAddressInput(e.target.value)}
                    className={`${inputClass} sm:col-span-6 font-mono`}
                  />
                  <input
                    placeholder="Label (e.g. Supplier A)"
                    value={favLabelInput}
                    onChange={(e) => setFavLabelInput(e.target.value)}
                    className={`${inputClass} sm:col-span-4`}
                  />
                  <Button type="submit" variant="secondary" className="sm:col-span-2">
                    Save
                  </Button>
                </form>

                {favoriteWallets.length === 0 ? (
                  <p className="text-xs text-ink-muted">No saved wallets yet.</p>
                ) : (
                  <div className="divide-y divide-subtle text-xs">
                    {favoriteWallets.map((fw) => (
                      <div key={String(fw.id)} className="flex flex-wrap items-center justify-between gap-3 py-2.5">
                        <div className="space-y-0.5 min-w-0">
                          <div className="font-medium text-ink">{String(fw.label || fw.business_name || 'Saved Wallet')}</div>
                          <div className="font-mono text-[11px] text-ink-2 truncate">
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
                            <Trash2 className="h-3.5 w-3.5 text-bad" />
                          </Button>
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>

              <div className="rounded-lg border border-subtle bg-surface p-6 space-y-3">
                <h3 className="font-display text-base font-semibold text-ink">Recent Quick Send History</h3>
                {quickSends.length === 0 ? (
                  <p className="text-xs text-ink-muted">No Quick Send requests created yet.</p>
                ) : (
                  <div className="overflow-x-auto">
                    <table className="w-full text-left text-xs">
                      <thead className="border-b border-subtle text-ink-muted">
                        <tr>
                          <th className="py-2 pr-4">Order Ref</th>
                          <th className="py-2 pr-4">Recipient</th>
                          <th className="py-2 pr-4 text-right">Amount</th>
                          <th className="py-2 pr-4">Mode</th>
                          <th className="py-2 pr-4">Status</th>
                          <th className="py-2">Created</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-subtle font-mono">
                        {quickSends.map((q) => (
                          <tr key={String(q.id)}>
                            <td className="py-2.5 pr-4 text-ink whitespace-nowrap">
                              <PrivacyMask>{String(q.order_reference || q.id)}</PrivacyMask>
                            </td>
                            <td className="py-2.5 pr-4 font-sans text-ink-2">
                              <div>{String(q.recipient_label || 'Recipient')}</div>
                              <div className="font-mono text-[11px] text-ink-muted max-w-[200px] truncate">
                                <PrivacyMask>{String(q.recipient_address)}</PrivacyMask>
                              </div>
                            </td>
                            <td className="py-2.5 pr-4 text-right text-accent tabular-nums whitespace-nowrap">
                              <PrivacyMask>{formatPi(String(q.amountPi))}</PrivacyMask>
                            </td>
                            <td className="py-2.5 pr-4 text-ink-2 whitespace-nowrap">{String(q.mode)}</td>
                            <td className="py-2.5 pr-4 text-ink-2 whitespace-nowrap">
                              {humanizeStatus(q.order_status || q.status)}
                            </td>
                            <td className="py-2.5 text-ink-muted tabular-nums whitespace-nowrap">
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
              <div className="rounded-lg border border-subtle bg-surface p-6 space-y-4">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <CheckCircle2 className="h-4 w-4 text-accent" />
                    <h2 className="font-display text-base font-semibold text-ink">Account Security Summary</h2>
                  </div>
                  <StatusText tone={kybStatus === 'VERIFIED' ? 'good' : 'gold'}>
                    {humanizeStatus(kybStatus)}
                  </StatusText>
                </div>
                <div className="grid grid-cols-2 gap-3 sm:grid-cols-4 text-xs">
                  <div className="rounded-md border border-subtle bg-surface-alt p-3">
                    <div className="text-ink-muted">Email</div>
                    <div className={`mt-1 font-mono font-semibold ${user.email ? (user.emailVerified ? 'text-good' : 'text-warn') : 'text-good'}`}>
                      {user.email ? (user.emailVerified ? 'Verified' : 'Unverified') : 'Pi OAuth'}
                    </div>
                  </div>
                  <div className="rounded-md border border-subtle bg-surface-alt p-3">
                    <div className="text-ink-muted">Two-Factor Auth</div>
                    <div className={`mt-1 font-mono font-semibold ${mfaEnabledState ? 'text-good' : 'text-warn'}`}>
                      {mfaEnabledState ? `Active · ${recoveryCodesRemaining}/10` : 'Disabled'}
                    </div>
                  </div>
                  <div className="rounded-md border border-subtle bg-surface-alt p-3">
                    <div className="text-ink-muted">Active Sessions</div>
                    <div className="mt-1 font-mono font-semibold text-ink tabular-nums">{sessions.length}</div>
                  </div>
                  <div className="rounded-md border border-subtle bg-surface-alt p-3">
                    <div className="text-ink-muted">Session Protection</div>
                    <div className="mt-1 font-mono font-semibold text-good">Encrypted</div>
                  </div>
                </div>
              </div>

              {/* Subscription Plan Tier Selector */}
              <div className="rounded-lg border border-subtle bg-surface p-6 space-y-4">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <h2 className="font-display text-lg font-semibold text-ink">Merchant Plan &amp; Fee Tier</h2>
                    <p className="text-xs text-ink-2">
                      Current plan: <strong className="text-accent">{String(merchant.plan_tier || 'FREE')}</strong>. Upgrade or downgrade anytime.
                    </p>
                  </div>
                </div>
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
                  {Object.values(SUBSCRIPTION_PLANS).map((plan) => {
                    const isCurrent = String(merchant.plan_tier || 'FREE') === plan.planTier;
                    const feeLabel = `${(plan.feePercentageBps / 100).toFixed(2)}% fee`;
                    const priceLabel =
                      plan.monthlyFeeUsdCents === 0
                        ? '$0/mo'
                        : `$${Math.round(plan.monthlyFeeUsdCents / 100)}/mo`;
                    return (
                      <div
                        key={plan.planTier}
                        className={`rounded-md border p-4 space-y-2 ${
                          isCurrent ? 'border-accent bg-accent-soft' : 'border-subtle bg-surface-alt'
                        }`}
                      >
                        <div className="font-display text-sm font-semibold text-ink">{plan.name}</div>
                        <div className="font-mono text-xs text-accent">{feeLabel}</div>
                        <div className="text-xs text-ink-2">{priceLabel}</div>
                        <Button
                          type="button"
                          variant={isCurrent ? 'secondary' : 'primary'}
                          size="sm"
                          disabled={isCurrent || planBusy}
                          onClick={() => handleChangePlanTier(plan.planTier)}
                          className="w-full mt-2"
                        >
                          {isCurrent ? 'Current Plan' : 'Select Plan'}
                        </Button>
                      </div>
                    );
                  })}
                </div>
              </div>

              <form onSubmit={handleUpdateProfile} className="rounded-lg border border-subtle bg-surface p-6 space-y-4">
                <h2 className="font-display text-lg font-semibold text-ink">Business Profile &amp; Public Pi Wallet</h2>
                <p className="text-xs text-ink-2">
                  Displayed on verified buyer receipts and order records.
                </p>
                <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                  <input
                    placeholder="Pi Public App Wallet (e.g. G... or @merchant)"
                    value={profWalletPublic}
                    onChange={(e) => setProfWalletPublic(e.target.value)}
                    className={`${inputClass} font-mono sm:col-span-2`}
                  />
                  <input
                    type="email"
                    placeholder="Support Email"
                    value={profSupportEmail}
                    onChange={(e) => setProfSupportEmail(e.target.value)}
                    className={inputClass}
                  />
                  <input
                    placeholder="Country / Jurisdiction"
                    value={profCountry}
                    onChange={(e) => setProfCountry(e.target.value)}
                    className={inputClass}
                  />
                  <input
                    type="url"
                    placeholder="Storefront Website URL (optional)"
                    value={profWebsiteUrl}
                    onChange={(e) => setProfWebsiteUrl(e.target.value)}
                    className={`${inputClass} sm:col-span-2`}
                  />
                </div>
                <Button type="submit">Save Profile &amp; Wallet</Button>
              </form>

              <form onSubmit={handleSubmitKyb} className="rounded-lg border border-subtle bg-surface p-6 space-y-4">
                <h2 className="font-display text-lg font-semibold text-ink">Business Verification (KYB)</h2>
                <p className="text-sm text-ink-muted">Manual business-reference review only. References are encrypted at rest. Do not enter CNIC/passport numbers or upload identity documents here; third-party identity verification is not yet enabled.</p>
                <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                  <input
                    required
                    placeholder="Business Registration Reference (not CNIC/passport)"
                    value={kybDoc}
                    onChange={(e) => setKybDoc(e.target.value)}
                    className={inputClass}
                  />
                  <input
                    required
                    placeholder="Jurisdiction (e.g. US, SG, DE)"
                    value={kybJurisdiction}
                    onChange={(e) => setKybJurisdiction(e.target.value)}
                    className={inputClass}
                  />
                </div>
                <Button type="submit">Submit for Review</Button>
              </form>

              <div className="grid grid-cols-1 gap-6 md:grid-cols-2">
                <div className="rounded-lg border border-subtle bg-surface p-6 space-y-4">
                  <div className="flex items-center justify-between gap-2">
                    <h3 className="font-display text-base font-semibold text-ink">Two-Factor Authentication</h3>
                    {user.role === 'MERCHANT' && <StatusText tone="good">REQUIRED</StatusText>}
                  </div>
                  {mfaEnabledState && (
                    <div className="text-xs text-good space-y-2">
                      <div>
                        Authenticator 2FA is active ({recoveryCodesRemaining} / 10 recovery codes unused).
                      </div>
                      <Button
                        type="button"
                        variant="secondary"
                        size="sm"
                        onClick={() => setRegenOpen((v) => !v)}
                      >
                        Regenerate 10 Recovery Codes
                      </Button>
                    </div>
                  )}
                  <Button type="button" variant="secondary" disabled={mfaSetupBusy} onClick={handleSetupMfa}>
                    <QrCode className="h-3.5 w-3.5 text-accent" />
                    <span>
                      {mfaSetupBusy
                        ? 'Generating QR Code...'
                        : mfaEnabledState
                          ? 'Rotate 2FA Secret'
                          : 'Generate 2FA QR Code'}
                    </span>
                  </Button>
                  {mfaSecret && (
                    <form onSubmit={handleEnableMfa} className="space-y-3 rounded-md border border-subtle bg-surface-alt p-3">
                      {mfaQrUrl && (
                        <img src={mfaQrUrl} alt="TOTP 2FA QR Code" className="h-36 w-36 rounded bg-white p-1.5 border border-subtle" />
                      )}
                      <div className="font-mono text-xs text-accent break-all">Secret: {mfaSecret}</div>
                      <div className="flex gap-2">
                        <input
                          required
                          maxLength={10}
                          inputMode="numeric"
                          autoComplete="one-time-code"
                          placeholder="6-digit code"
                          value={mfaCode}
                          onChange={(e) => setMfaCode(e.target.value.replace(/[^\d\s]/g, ''))}
                          className="flex-1 min-h-[40px] rounded-md border border-strong bg-surface px-3 py-2 font-mono text-xs text-ink"
                        />
                        <Button type="submit" size="sm" disabled={mfaVerifyBusy}>
                          {mfaVerifyBusy ? 'Verifying...' : 'Confirm'}
                        </Button>
                      </div>
                    </form>
                  )}

                  {mfaEnabledState && regenOpen && (
                    <form onSubmit={handleRegenerateMerchantRecoveryCodes} className="space-y-3 rounded-md border border-subtle bg-surface-alt p-3">
                      <div className="text-xs font-semibold text-ink">Confirm Recovery Code Regeneration</div>
                      <PasswordInput
                        label="Current Password (or enter 6-digit code below)"
                        value={regenPw}
                        onChange={(e) => setRegenPw(e.target.value)}
                      />
                      <InputField
                        label="Current 6-Digit Authenticator Code"
                        maxLength={6}
                        inputMode="numeric"
                        placeholder="123456"
                        value={regenTotp}
                        onChange={(e) => setRegenTotp(e.target.value)}
                        className="font-mono"
                      />
                      <div className="flex gap-2">
                        <Button type="submit" size="sm">Generate 10 Codes</Button>
                        <Button type="button" variant="ghost" size="sm" onClick={() => setRegenOpen(false)}>Cancel</Button>
                      </div>
                    </form>
                  )}

                  {mfaEnabledState && user.role !== 'MERCHANT' && (
                    <form onSubmit={handleDisableMfa} className="space-y-3 pt-2 border-t border-subtle">
                      <PasswordInput
                        label="Current Password"
                        required
                        value={disableMfaPw}
                        onChange={(e) => setDisableMfaPw(e.target.value)}
                      />
                      <div className="flex gap-2 items-end">
                        <div className="flex-1">
                          <InputField
                            label="Current 6-Digit MFA Code"
                            required
                            maxLength={6}
                            value={disableMfaCode}
                            onChange={(e) => setDisableMfaCode(e.target.value)}
                            className="font-mono"
                          />
                        </div>
                        <Button type="submit" variant="danger" size="sm">Disable MFA</Button>
                      </div>
                    </form>
                  )}
                </div>

                <form onSubmit={handleMerchantChangePassword} className="rounded-lg border border-subtle bg-surface p-6 space-y-3">
                  <h3 className="font-display text-base font-semibold text-ink">Update Password</h3>
                  <PasswordInput
                    label="Current Password"
                    required
                    autoComplete="current-password"
                    value={changePwCurrent}
                    onChange={(e) => setChangePwCurrent(e.target.value)}
                  />
                  <PasswordInput
                    label="New Password"
                    required
                    minLength={8}
                    autoComplete="new-password"
                    hint="Min 8 chars with uppercase, lowercase, and a number."
                    value={changePwNext}
                    onChange={(e) => setChangePwNext(e.target.value)}
                  />
                  <PasswordInput
                    label="Confirm New Password"
                    required
                    minLength={8}
                    autoComplete="new-password"
                    value={changePwConfirm}
                    onChange={(e) => setChangePwConfirm(e.target.value)}
                    error={
                      changePwConfirm && changePwConfirm !== changePwNext
                        ? 'Passwords do not match.'
                        : undefined
                    }
                  />
                  <Button
                    type="submit"
                    disabled={Boolean(changePwConfirm) && changePwConfirm !== changePwNext}
                  >
                    Update Password
                  </Button>
                </form>
              </div>

              <div className="rounded-lg border border-subtle bg-surface p-6 space-y-4">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <Fingerprint className="h-4 w-4 text-accent" />
                    <h3 className="font-display text-base font-semibold text-ink">Biometric Passkeys</h3>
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
                {webauthnCaps && !webauthnCaps.platformAuthenticatorAvailable && (
                  <AlertBanner variant="info" message={webauthnCaps.userGuidance} />
                )}
                <form onSubmit={handleMerchantEnrollWebAuthn} className="flex flex-col gap-3 sm:flex-row">
                  <input
                    required
                    minLength={2}
                    placeholder="Passkey Label"
                    value={deviceLabel}
                    onChange={(e) => setDeviceLabel(e.target.value)}
                    className={`${inputClass} flex-1`}
                  />
                  <Button
                    type="submit"
                    disabled={
                      biometricBusy ||
                      Boolean(webauthnCaps && (!webauthnCaps.secureContext || !webauthnCaps.apiAvailable))
                    }
                  >
                    {biometricBusy ? 'Waiting for Device...' : 'Add Passkey'}
                  </Button>
                </form>
                {webauthnCreds.length > 0 && (
                  <div className="divide-y divide-subtle text-xs">
                    {webauthnCreds.map((c) => (
                      <div key={c.id} className="flex items-center justify-between py-2">
                        <div>
                          <div className="text-ink font-medium">{c.deviceLabel}</div>
                          <div className="font-mono text-[11px] text-ink-muted">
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

              <div className="rounded-lg border border-subtle bg-surface p-6 space-y-3">
                <h3 className="font-display text-base font-semibold text-ink">Active Device Sessions</h3>
                <div className="divide-y divide-subtle text-xs">
                  {sessions.map((s) => (
                    <div key={s.id} className="flex items-center justify-between gap-2 py-2.5">
                      <div className="min-w-0">
                        <div className="font-mono text-ink">
                          {s.ipAddress} {s.isCurrent ? '(Current)' : ''}
                        </div>
                        <div className="text-[11px] text-ink-muted truncate">{s.userAgent}</div>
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
            <div className="rounded-lg border border-subtle bg-surface p-6 space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div>
                  <h2 className="font-display text-lg font-semibold text-ink">Merchant Activity Audit Trail</h2>
                  <p className="text-xs text-ink-2">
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
                  <Search className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-ink-muted" />
                  <input
                    placeholder="Search action, IP address, or change description..."
                    value={auditSearch}
                    onChange={(e) => setAuditSearch(e.target.value)}
                    className="w-full min-h-[40px] rounded-md border border-strong bg-surface-alt pl-9 pr-3 py-2 text-xs text-ink placeholder:text-ink-muted focus:border-accent focus:outline-none"
                  />
                </div>
                <select
                  value={auditActionFilter}
                  onChange={(e) => setAuditActionFilter(e.target.value)}
                  className={inputClass}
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
                  <thead className="border-b border-subtle text-ink-muted">
                    <tr>
                      <th className="py-2 pr-3">Time</th>
                      <th className="py-2 pr-3">Action</th>
                      <th className="py-2 pr-3">Details</th>
                      <th className="py-2 pr-3">IP Address</th>
                      <th className="py-2">Hash Proof</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-subtle">
                    {filteredMerchantAuditLogs.map((log) => (
                      <tr key={log.id}>
                        <td className="py-2.5 pr-3 text-ink-muted whitespace-nowrap">{formatDateTime(log.created_at)}</td>
                        <td className="py-2.5 pr-3 font-mono text-accent whitespace-nowrap">{log.action}</td>
                        <td className="py-2.5 pr-3 text-ink-2">
                          <div>{log.nature_of_change || `${log.entity_type}:${log.entity_id}`}</div>
                        </td>
                        <td className="py-2.5 pr-3 font-mono text-ink-2 whitespace-nowrap">{log.ip_address || '—'}</td>
                        <td className="py-2.5 font-mono text-[10px] text-good whitespace-nowrap">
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

      <Modal
        open={Boolean(selectedOrderDetail)}
        title={
          selectedOrderDetail
            ? `Order · ${String(selectedOrderDetail.order_reference || selectedOrderDetail.id)}`
            : 'Order Blockchain Details'
        }
        eyebrow="Blockchain & Settlement Audit"
        onClose={() => setSelectedOrderDetail(null)}
      >
        {selectedOrderDetail && (() => {
          const o = selectedOrderDetail;
          const buyerTxid = o.pi_txid ? String(o.pi_txid) : '';
          const networkEnv = String(o.network_environment || activeStoreEnv);
          const buyerExplorerHref = buildPiBlockExplorerTxUrl(buyerTxid || null, networkEnv);
          const sellerPayoutTxid = o.seller_payout_txid ? String(o.seller_payout_txid) : '';
          const sellerPayoutExplorerHref = buildPiBlockExplorerTxUrl(sellerPayoutTxid || null, networkEnv);
          const verifiedByPi = Boolean(Number(o.verified_by_pi_api || 0));
          const confirmTs = o.pi_completed_at || o.payment_completed_at;
          return (
            <div className="space-y-4 text-xs">
              <div className="divide-y divide-subtle rounded-md border border-subtle bg-surface-alt px-3.5">
                <div className="flex justify-between gap-4 py-2.5">
                  <span className="text-ink-muted">Buyer</span>
                  <span className="text-ink">{String(o.buyer_email || 'Customer')}</span>
                </div>
                <div className="flex justify-between gap-4 py-2.5">
                  <span className="text-ink-muted">Order Status / Payment Status</span>
                  <span className="font-mono text-ink">
                    {humanizeStatus(o.status)} / {humanizeStatus(o.payment_status || 'UNPAID')}
                  </span>
                </div>
                <div className="flex justify-between gap-4 py-2.5">
                  <span className="text-ink-muted">Verified Network</span>
                  <span className="font-mono font-semibold text-accent">{getPiNetworkDisplayLabel(networkEnv)}</span>
                </div>
                <div className="flex justify-between gap-4 py-2.5">
                  <span className="text-ink-muted">Pi API Verification</span>
                  <StatusText tone={verifiedByPi ? 'good' : 'warn'}>
                    {verifiedByPi ? 'Verified by Pi Platform API' : 'Pending / Unverified'}
                  </StatusText>
                </div>
                <div className="flex justify-between gap-4 py-2.5">
                  <span className="text-ink-muted">Pi Payment ID</span>
                  <span className="font-mono text-ink break-all text-right max-w-[260px]">
                    {o.pi_payment_id ? <PrivacyMask>{String(o.pi_payment_id)}</PrivacyMask> : 'Not created yet'}
                  </span>
                </div>
                <div className="flex flex-col gap-1.5 py-2.5">
                  <span className="text-ink-muted">Buyer Payment TXID (User-to-App)</span>
                  <span className="font-mono text-ink break-all">
                    {buyerTxid ? <PrivacyMask>{buyerTxid}</PrivacyMask> : 'No confirmed on-chain TXID'}
                  </span>
                  {buyerExplorerHref ? (
                    <a
                      href={buyerExplorerHref}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="inline-flex w-fit items-center gap-1.5 rounded border border-accent bg-accent-soft px-2.5 py-1 text-[11px] font-semibold text-accent hover:underline"
                    >
                      <ExternalLink className="h-3 w-3" />
                      <span>Verify Buyer TX on Pi Block Explorer</span>
                    </a>
                  ) : (
                    <a
                      href={PI_BLOCK_EXPLORER_HOME}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="inline-flex w-fit items-center gap-1 text-[11px] text-ink-muted hover:text-accent hover:underline"
                    >
                      <ExternalLink className="h-3 w-3" />
                      <span>Open Official Pi Block Explorer</span>
                    </a>
                  )}
                </div>
                <div className="flex justify-between gap-4 py-2.5">
                  <span className="text-ink-muted">Sender Public Address</span>
                  <span className="font-mono text-ink break-all text-right max-w-[260px]">
                    {o.sender_address ? <PrivacyMask>{String(o.sender_address)}</PrivacyMask> : 'Visible on Pi Block Explorer'}
                  </span>
                </div>
                <div className="flex justify-between gap-4 py-2.5">
                  <span className="text-ink-muted">Receiver App Wallet</span>
                  <span className="font-mono text-ink break-all text-right max-w-[260px]">
                    {o.receiver_address ? <PrivacyMask>{String(o.receiver_address)}</PrivacyMask> : 'TRADE CONNECT PI App Wallet'}
                  </span>
                </div>
                <div className="flex justify-between gap-4 py-2.5">
                  <span className="text-ink-muted">Confirmation Timestamp</span>
                  <span className="font-mono text-ink tabular-nums">
                    {confirmTs ? formatDateTime(confirmTs) : 'Pending'}
                  </span>
                </div>
                <div className="flex flex-col gap-1 py-2.5">
                  <div className="flex justify-between gap-4">
                    <span className="text-ink-muted">Seller Payout Status (Separate)</span>
                    <span className="font-mono text-ink">
                      {o.seller_payout_status ? humanizeStatus(o.seller_payout_status) : 'Accrued in Seller Ledger (Unpaid)'}
                    </span>
                  </div>
                  {sellerPayoutTxid ? (
                    <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                      <span className="font-mono text-[11px] text-good break-all">
                        Payout TXID: <PrivacyMask>{sellerPayoutTxid}</PrivacyMask>
                      </span>
                      {sellerPayoutExplorerHref && (
                        <a
                          href={sellerPayoutExplorerHref}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="inline-flex items-center gap-1 text-[11px] font-medium text-accent hover:underline"
                        >
                          <span>Verify Payout TX</span>
                          <ExternalLink className="h-3 w-3" />
                        </a>
                      )}
                    </div>
                  ) : (
                    <span className="text-[11px] text-ink-muted">
                      No on-chain seller payout TXID recorded yet. Buyer U2A TXID is never reused as a payout TXID.
                    </span>
                  )}
                </div>
              </div>
              <div className="flex justify-end">
                <Button type="button" variant="secondary" size="sm" onClick={() => setSelectedOrderDetail(null)}>
                  Close
                </Button>
              </div>
            </div>
          );
        })()}
      </Modal>

      {/* Order Lifecycle & Shipment Modal */}
      <Modal
        open={Boolean(lifecycleModalOrder)}
        title={
          lifecycleModalOrder
            ? `Fulfillment & Tracking · ${String(lifecycleModalOrder.order_reference)}`
            : 'Update Order Lifecycle'
        }
        eyebrow="Validated Order State Machine"
        onClose={() => setLifecycleModalOrder(null)}
        maxWidth="max-w-lg"
      >
        {lifecycleModalOrder && (() => {
          const currentStage = String(
            lifecycleModalOrder.lifecycle_stage || lifecycleModalOrder.status || 'PAID'
          ) as OrderLifecycleStage;
          const allowedStages = getAllowedMerchantNextStages(currentStage);
          return (
            <form onSubmit={handleUpdateOrderLifecycle} className="space-y-4 text-xs">
              <div className="rounded-md border border-subtle bg-surface-alt p-3">
                Current Stage:{' '}
                <strong className="text-accent">
                  {STAGE_LABELS[currentStage] || humanizeStatus(currentStage)}
                </strong>
              </div>

              {allowedStages.length === 0 ? (
                <AlertBanner
                  variant="info"
                  message="No further forward merchant fulfillment transitions are permitted for this order stage."
                />
              ) : (
                <>
                  <label className="block space-y-1">
                    <span className="font-medium text-ink-2">Next Valid Lifecycle Stage</span>
                    <select
                      value={lifecycleStageInput}
                      onChange={(e) => setLifecycleStageInput(e.target.value as OrderLifecycleStage)}
                      className={inputClass}
                    >
                      {allowedStages.map((st) => (
                        <option key={st} value={st}>
                          {STAGE_LABELS[st] || humanizeStatus(st)}
                        </option>
                      ))}
                    </select>
                  </label>

                  <div className="rounded-md border border-subtle bg-surface-alt p-3 space-y-2">
                    <div className="font-semibold text-ink">Fulfillment Evidence</div>
                    <p className="text-[11px] text-ink-muted">
                      Add a secure HTTPS link or storage reference. Seller-submitted evidence is recorded for buyer/admin review; it is not independent courier confirmation.
                    </p>
                    <label className="block space-y-1">
                      <span className="font-medium text-ink-2">Evidence Type</span>
                      <select
                        value={fulfillmentEvidenceType}
                        onChange={(e) => setFulfillmentEvidenceType(e.target.value as typeof fulfillmentEvidenceType)}
                        className={inputClass}
                      >
                        <option value="DELIVERY_PROOF">Physical Delivery Proof</option>
                        <option value="DIGITAL_DELIVERY">Digital Product Delivery</option>
                        <option value="SERVICE_DELIVERABLE">Service Deliverable</option>
                        <option value="SERVICE_MILESTONE">Service Milestone</option>
                        <option value="PACKING_PHOTO">Packing Photo</option>
                        <option value="COURIER_RECEIPT">Courier Receipt</option>
                      </select>
                    </label>
                    <InputField
                      label="Evidence HTTPS URL / Storage Reference"
                      placeholder="https://..."
                      value={fulfillmentEvidenceRef}
                      onChange={(e) => setFulfillmentEvidenceRef(e.target.value)}
                    />
                    <InputField
                      label="Evidence Description"
                      placeholder="Describe what this evidence shows"
                      value={fulfillmentEvidenceDescription}
                      onChange={(e) => setFulfillmentEvidenceDescription(e.target.value)}
                    />
                    <p className="text-[10px] text-ink-muted">Required before marking an order Delivered. Use DELIVERY_PROOF, DIGITAL_DELIVERY, or SERVICE_DELIVERABLE as appropriate.</p>
                  </div>

                  <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                    <InputField
                      label="Carrier (Optional)"
                      placeholder="DHL, FedEx, USPS, Digital..."
                      value={shipmentCarrier}
                      onChange={(e) => setShipmentCarrier(e.target.value)}
                    />
                    <InputField
                      label="Tracking Number (Optional)"
                      placeholder="1Z999AA10123456784"
                      value={shipmentTrackingNumber}
                      onChange={(e) => setShipmentTrackingNumber(e.target.value)}
                    />
                    <div className="sm:col-span-2">
                      <InputField
                        label="Carrier Tracking URL (Optional HTTPS)"
                        type="url"
                        placeholder="https://carrier.example/track/..."
                        value={shipmentTrackingUrl}
                        onChange={(e) => setShipmentTrackingUrl(e.target.value)}
                      />
                    </div>
                    <div className="sm:col-span-2">
                      <InputField
                        label="Estimated Delivery Date (Optional)"
                        type="date"
                        value={shipmentEta}
                        onChange={(e) => setShipmentEta(e.target.value)}
                      />
                    </div>
                  </div>

                  <label className="block space-y-1">
                    <span className="font-medium text-ink-2">Timeline Note for Buyer (Optional)</span>
                    <textarea
                      rows={2}
                      value={shipmentNotes}
                      onChange={(e) => setShipmentNotes(e.target.value)}
                      placeholder="Dispatched via express courier or digital license key delivered."
                      className="w-full rounded-md border border-strong bg-surface-alt px-3 py-2 text-xs text-ink"
                    />
                  </label>
                </>
              )}

              <div className="flex justify-end gap-2 border-t border-subtle pt-3">
                <Button type="button" variant="secondary" size="sm" onClick={() => setLifecycleModalOrder(null)}>
                  Cancel
                </Button>
                {allowedStages.length > 0 && (
                  <Button type="submit" size="sm" disabled={lifecycleBusy}>
                    {lifecycleBusy ? 'Updating...' : 'Save Lifecycle Update'}
                  </Button>
                )}
              </div>
            </form>
          );
        })()}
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
