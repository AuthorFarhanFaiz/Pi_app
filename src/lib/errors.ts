import { ApiError } from './api';

const ERROR_GUIDANCE: Record<string, string> = {
  API_BACKEND_UNREACHABLE:
    'Unable to reach the commerce API right now. Please check your connection and try again.',
  INTERNAL_SERVER_ERROR:
    'The server could not complete that request right now. If this deployment was recently updated, ensure database migrations have been applied, then try again.',
  INVALID_CREDENTIALS:
    'That email or password did not match our records. Double-check your spelling and try again.',
  MFA_CODE_REQUIRED:
    'This account requires a 6-digit authenticator code. Open your authenticator app and enter the current code.',
  INVALID_MFA_CODE:
    'The 6-digit authenticator code was incorrect or expired. Wait for the next code and try again.',
  EMAIL_EXISTS:
    'An account with this email address already exists. Try signing in instead.',
  UNAUTHORIZED:
    'Your session is no longer active. Please sign in to continue.',
  SESSION_IDLE_EXPIRED:
    'You were signed out automatically after a period of inactivity to protect your account. Sign back in to continue.',
  FORBIDDEN:
    'Your current account role does not have permission to perform this action.',
  VALIDATION_ERROR:
    'Some required fields appear incomplete or invalid. Check the highlighted inputs and try again.',
  WEBAUTHN_STEP_UP_REQUIRED:
    'Orders of 100 Pi or more require biometric or hardware passkey confirmation before proceeding.',
  HIGH_VALUE_PAYMENT_BLOCKED:
    'High-value transactions are currently locked until administrator verification and compliance approval are completed.',
  PI_SERVER_API_KEY_MISSING:
    'Live Pi verification is not configured on the server yet. Switch to Testnet Sandbox mode or add your Pi Server API Key.',
  MERCHANT_NOT_FOUND:
    'A merchant business profile is required to open this workspace.',
  OFFER_ALREADY_EXISTS:
    'You have already sent an offer for this purchase request using the selected listing.',
  INSUFFICIENT_STOCK:
    'There is not enough stock available for the quantity requested.',
  INSUFFICIENT_INVENTORY:
    'There is not enough available inventory left to complete this purchase.',
  ORDER_NOT_FOUND:
    'That order record could not be found.',
  ORDER_ALREADY_PAID:
    'This order has already been paid. Open My Orders & Receipts to inspect your verified receipt.',
  ORDER_NOT_PAYABLE:
    'This order is already paid or is no longer open for checkout.',
  ACTIVE_PAYMENT_EXISTS:
    'A payment is already in progress for this order. Finish or cancel it before starting another.',
  AUTHENTICATION_OR_CHECKOUT_TOKEN_REQUIRED:
    'Please sign in to your shopper account or restart checkout from the marketplace to authorize payment.',
  INVALID_CHECKOUT_TOKEN:
    'Your guest checkout authorization expired or is invalid. Please start a fresh order from the marketplace.',
  MERCHANT_UNAVAILABLE:
    'This merchant storefront is currently paused or unavailable for new orders.',
  SUPER_ADMIN_LOCKED:
    'Platform Super Admin governance is locked exclusively to the verified authorized owner account.',
  SUPER_ADMIN_IMMUTABLE:
    'The Platform Super Admin role is permanently locked and cannot be reassigned.',
  MERCHANT_ROLE_LOCKED:
    'Merchant-linked user accounts cannot be converted to Admin or Buyer roles here.',
  EMAIL_VERIFICATION_REQUIRED:
    'Please verify your email address before performing Super Admin governance actions.',
  STEP_UP_VERIFICATION_REQUIRED:
    'This governance action requires fresh verification. Enter your 6-digit authenticator code, confirm your password, or verify a biometric passkey.',
  INVALID_STEP_UP_CREDENTIALS:
    'The step-up authenticator code or password you entered was incorrect.',
  INVALID_EVIDENCE_URL:
    'Evidence items must be valid https:// URLs or non-executable storage references.',
  INVALID_IMAGE_URL:
    'Listing image URLs must use https:// or http:// (or a valid local asset path).',
  INVALID_STORE_URL:
    'Store URLs must use valid https:// or http:// addresses.',
  INVALID_WEBSITE_URL:
    'Website URLs must use valid https:// or http:// addresses.',
  MESSAGE_TOO_LONG:
    'Your message exceeds the maximum length allowed. Please shorten your prompt and try again.',
  AI_PROVIDER_NOT_CONFIGURED:
    'Live AI chat requires a server-side AI provider key (GEMINI_API_KEY or AI_API_KEY). You can still browse all Verified Knowledge articles below.',
  AI_PROVIDER_UNAVAILABLE:
    'The AI assistant service is temporarily busy or unreachable. Please wait a moment and try again.',
  CONVERSATION_NOT_FOUND:
    'That saved conversation could not be found or belongs to another account.',
};

export function formatUserError(err: unknown, fallback = 'Something went wrong. Please try again.'): string {
  if (err instanceof ApiError) {
    if (err.code && ERROR_GUIDANCE[err.code]) {
      return ERROR_GUIDANCE[err.code];
    }
    const cleanMsg = err.message?.trim();
    if (cleanMsg && cleanMsg !== err.code && !cleanMsg.startsWith('{')) {
      return cleanMsg;
    }
    return ERROR_GUIDANCE[cleanMsg] || fallback;
  }

  if (err instanceof Error) {
    const raw = err.message?.trim() || '';
    if (ERROR_GUIDANCE[raw]) return ERROR_GUIDANCE[raw];
    if (raw.includes('Failed to fetch') || raw.includes('NetworkError')) {
      return 'Network connection interrupted. Please verify your internet connection and retry.';
    }
    if (raw) return raw;
  }

  return fallback;
}
