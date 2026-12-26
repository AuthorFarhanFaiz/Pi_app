/// <reference types="@cloudflare/workers-types" />
import type { Context } from 'hono';
import type { UserRole } from '../../../packages/shared/src/types.ts';
import type { WorkerRuntimeConfig } from './config.ts';

export interface WorkerEnv {
  // Cloudflare Infrastructure Bindings
  DB: D1Database;
  KV_STORE?: KVNamespace;
  STORAGE_BUCKET?: R2Bucket;
  WEBHOOK_QUEUE?: Queue<WebhookQueueMessage>;
  ASSETS?: Fetcher;

  // Plain Runtime Configuration Variables ([vars])
  ENVIRONMENT?: string;
  APP_URL?: string;
  ALLOWED_ORIGINS?: string;
  WEBAUTHN_RP_ID?: string;
  WEBAUTHN_ORIGIN?: string;
  PI_NETWORK_MODE?: string;
  PI_API_BASE_URL?: string;
  PI_APP_ID?: string;
  ENABLE_CUSTODIAL_A2U_PAYOUTS?: string;
  ENABLE_TESTNET_A2U_ELIGIBILITY?: string;
  ENABLE_HIGH_VALUE_PAYMENTS?: string;
  HIGH_VALUE_THRESHOLD_STROOPS?: string;
  SINGLE_TX_MAX_STROOPS?: string;
  REQUIRE_MANUAL_REVIEW_ABOVE_STROOPS?: string;
  VITE_API_BASE_URL?: string;
  EMAIL_FROM?: string;
  SUPPORT_EMAIL?: string;
  PI_A2U_NODE_SERVICE_URL?: string;

  // AI Intelligence Gateway Configuration
  AI_PROVIDER?: string;
  AI_MODEL?: string;
  AI_BASE_URL?: string;

  // Encrypted Cloudflare Worker Secrets (`wrangler secret put`)
  SESSION_SECRET?: string;
  COOKIE_SECRET?: string;
  WEBHOOK_SIGNING_SECRET?: string;
  CREDENTIAL_ENCRYPTION_KEY?: string;
  CREDENTIAL_ENCRYPTION_LEGACY_KEYS?: string;
  PI_API_KEY?: string;
  PI_OAUTH_CLIENT_ID?: string;
  PI_A2U_NODE_SERVICE_SECRET?: string;
  GEMINI_API_KEY?: string;
  AI_API_KEY?: string;
  RESEND_API_KEY?: string;
  TESTNET_OWNER_PROVISIONING_TOKEN?: string;

  [key: string]: unknown;
}

export interface WebhookQueueMessage {
  eventId: string;
  endpointId: string;
  merchantId: string;
  eventType: string;
  url: string;
  rawBody: string;
  timestampSec: number;
  signature: string;
}

export interface AuthenticatedContext {
  userId: string;
  role: UserRole;
  email: string | null;
  piUsername?: string | null;
  fullName: string;
  merchantId?: string;
  sessionId?: string;
  csrfToken?: string;
  authType: 'SESSION' | 'API_KEY';
}

export interface WorkerVariables {
  auth?: AuthenticatedContext;
  sessionAuthError?: 'SESSION_IDLE_EXPIRED' | 'AUTH_SERVICE_UNAVAILABLE';
  requestId: string;
  runtimeConfig: WorkerRuntimeConfig;
}

export type AppContext = Context<{ Bindings: WorkerEnv; Variables: WorkerVariables }>;
