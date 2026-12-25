import { ApiError } from './api';

const ERROR_GUIDANCE: Record<string, string> = {
  API_NETWORK_ERROR:
    'Unable to reach the TRADE CONNECT PI API right now (network connection interrupted). Check your internet connection or refresh the page and try again.',
  API_BACKEND_UNREACHABLE:
    'Unable to reach the commerce API right now. Please check your connection and try again.',
  INTERNAL_SERVER_ERROR:
    'The server encountered an unexpected error processing that request. Please retry shortly.',
  INVALID_CREDENTIALS:
    'That email or password did not match our records. Double-check your spelling and try again.',
  PASSWORD_MISMATCH:
    'Passwords do not match. Enter the exact same password in both fields.',
  WEAK_PASSWORD:
    'Password must be at least 8 characters and include uppercase, lowercase, and a number.',
  ACCOUNT_LOCKED:
    'This account is temporarily locked after multiple unsuccessful attempts. Wait a few minutes or reset your password.',
  ACCOUNT_TEMPORARILY_LOCKED:
    'Too many failed sign-in attempts on this account. Wait 15 minutes before retrying or reset your password.',
  INVALID_OR_EXPIRED_RESET_TOKEN:
    'That password reset token is invalid or has expired. Request a new password reset code to continue.',
  MFA_CODE_REQUIRED:
    'This account requires a 6-digit authenticator code or an 8-character single-use recovery code.',
  MFA_REQUIRED:
    'Two-factor authentication is enabled on this account. Enter your 6-digit authenticator code or a single-use recovery code to finish signing in.',
  MFA_CODE_REPLAYED:
    'That authenticator code has already been used. Wait up to 30 seconds for the next code and try again.',
  INVALID_MFA_CODE:
    'The authenticator or recovery code was incorrect or expired. Wait for the next 6-digit code or use an unused recovery code.',
  INVALID_RECOVERY_CODE:
    'That recovery code is invalid or has already been used.',
  MFA_NOT_ENABLED:
    'Two-factor authentication is not enabled on this account yet.',
  MFA_SETUP_REQUIRED:
    'Generate a 2FA setup secret and scan the QR code before confirming.',
  MFA_REQUIRED_FOR_MERCHANT:
    'Merchant accounts require active Two-Factor Authentication and cannot disable 2FA.',
  EMAIL_EXISTS:
    'An account with this email address already exists. Try signing in instead.',
  UNAUTHORIZED:
    'Your session is no longer active. Please sign in to continue.',
  SESSION_IDLE_EXPIRED:
    'You were signed out automatically after a period of inactivity to protect your account. Sign back in to continue.',
  AUTH_SERVICE_UNAVAILABLE:
    'Temporary authentication database delay prevented verifying your session. Please retry in a moment.',
  FORBIDDEN:
    'Your current account role does not have permission to perform this action.',
  VALIDATION_ERROR:
    'Some required fields appear incomplete or invalid. Check the highlighted inputs and try again.',
  WEBAUTHN_STEP_UP_REQUIRED:
    'Orders of 100 Pi or more require biometric or hardware passkey confirmation before proceeding.',
  WEBAUTHN_STEP_UP_ERROR:
    'Could not complete passkey confirmation for this order. Please retry biometric verification.',
  WEBAUTHN_AUTH_FAILED:
    'Passkey verification failed on the server. Confirm you are on the domain where the passkey was created or sign in with Email + Password.',
  WEBAUTHN_AUTH_ERROR:
    'Unable to complete passkey authentication right now. Use Email + Password sign-in or retry shortly.',
  INVALID_WEBAUTHN_RESPONSE:
    'The browser did not return a complete passkey credential. If this browser or WebView restricts passkeys (such as some versions of Pi Browser), use Email + Password or open this page in Chrome/Safari.',
  WEBAUTHN_OPTIONS_ERROR:
    'Unable to prepare passkey options for this host right now. Use Email + Password sign-in or verify the domain.',
  WEBAUTHN_CHALLENGE_EXPIRED:
    'Your passkey prompt expired before completion. Click Sign In with Passkey again to start a fresh prompt.',
  WEBAUTHN_VERIFICATION_FAILED:
    'Passkey verification failed for this domain or credential. If you enrolled on another host (for example .workers.dev vs testnet.pi-trade-connect.site), enroll a passkey for this host or sign in with password.',
  WEBAUTHN_NOT_SUPPORTED:
    'This browser does not support WebAuthn biometric passkeys. Use Email + Password or Pi Sign-In instead.',
  REAUTH_REQUIRED:
    'For account security, re-enter your current password, confirm a 2FA code, or sign in recently before linking or unlinking accounts.',
  CANNOT_UNLINK_LAST_AUTH_METHOD:
    'Cannot unlink Pi right now because it is your only sign-in method. Set an account password first so you do not get locked out.',
  SESSION_MISMATCH:
    'Your sign-in session changed during the Pi OAuth flow. Start the link request again from Account Settings.',
  PI_IDENTITY_ALREADY_LINKED:
    'This Pi account is already linked to another TRADE CONNECT PI user. Accounts cannot be merged automatically.',
  PI_OAUTH_NOT_CONFIGURED:
    'Pi OAuth Client ID is not configured on this deployment yet. Use Email + Password sign-in or open in Pi Browser SDK.',
  PI_OAUTH_PROVIDER_ERROR:
    'Pi Network authorization was cancelled or declined by the provider. You can retry Pi Sign-In or use Email + Password.',
  PRIVILEGED_AUTH_REQUIRED:
    'Merchant and Administrator accounts must sign in with Email, Password, and Two-Factor Authentication rather than one-tap Pi Sign-In.',
  DATABASE_MIGRATION_REQUIRED:
    'The active environment database requires pending schema migrations to be applied before this feature can run. Please retry once migrations are applied.',
  SECURITY_CONFIGURATION_INCOMPLETE:
    'Server security secrets are not fully configured in this environment yet. Contact the deployment administrator.',
  INVALID_OAUTH_STATE:
    'The Pi Sign-In state expired or did not match. Start a fresh Pi Sign-In request.',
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
  ORDER_NOT_PAID:
    'Only server-verified PAID orders can be marked as fulfilled.',
  PRODUCT_NOT_FOUND:
    'That product listing could not be found in your catalog.',
  SERVICE_NOT_FOUND:
    'That service listing could not be found in your catalog.',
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
  REFUND_NOT_FOUND:
    'That refund request could not be found for your merchant account.',
  INVALID_REFUND_STATE:
    'This refund cannot transition from its current status. Refresh the portal and check the refund status first.',
  REFUND_TXID_REQUIRED:
    'A verified Pi refund transaction ID (txid) is required before confirming settlement.',
  REFUND_TX_VERIFICATION_FAILED:
    'The submitted refund transaction could not be verified on the Pi Network for the expected amount and network.',
  DUPLICATE_REFUND_TXID:
    'This blockchain transaction ID has already been recorded for another payment or refund.',
  CONVERSATION_NOT_FOUND:
    'That saved conversation could not be found or belongs to another account.',
  MAINNET_A2U_FORBIDDEN:
    'Automated App-to-User (A2U) payouts and Testnet eligibility controls are strictly disabled on Mainnet.',
  TESTNET_A2U_DISABLED:
    'Testnet A2U 5-wallet eligibility payouts are locked off. Enable testnet_a2u_eligibility_enabled under Safety & Risk first.',
  PI_A2U_WALLET_PROVISIONING_REQUIRED:
    'Configure server-side PI_API_KEY and the Testnet App Wallet Stellar seed (PI_TESTNET_WALLET_PRIVATE_SEED) on the Node.js backend before executing A2U payouts.',
  PI_A2U_WALLET_SEED_INVALID:
    'The configured Testnet App Wallet seed could not be initialized by the Pi SDK. Verify PI_TESTNET_WALLET_PRIVATE_SEED server-side.',
  NODE_A2U_EXECUTOR_REQUIRED:
    'Cloudflare Workers isolates delegate Stellar Testnet A2U signing to the Node.js backend. Configure PI_A2U_NODE_SERVICE_URL and PI_A2U_NODE_SERVICE_SECRET.',
  RECIPIENT_PI_AUTH_REQUIRED:
    'The selected user must authenticate with Pi Network (/v2/me) so their verified Pi UID is bound before receiving an A2U payout.',
  INVALID_TESTNET_RECIPIENT:
    'Synthetic or sandbox-only Pi UIDs cannot receive real Testnet A2U payouts in live Testnet mode.',
  DUPLICATE_ELIGIBILITY_RECIPIENT:
    'This verified Testnet Pi user already has an eligibility payout. Choose another unique verified user toward the 5-wallet requirement.',
  ACTIVE_PAYOUT_EXISTS_FOR_RECIPIENT:
    'An in-flight A2U payout already exists for this Pi UID. Use Recover / Sync instead of starting a duplicate payout.',
  DUPLICATE_PAYOUT_IN_FLIGHT:
    'An A2U payout with this idempotency key is already in progress. Use Recover / Sync instead of resubmitting.',
  CANNOT_CANCEL_SUBMITTED_PAYOUT:
    'A blockchain transaction ID has already been submitted for this payout. Use Recover & Complete rather than cancelling.',
  CANNOT_CANCEL_COMPLETED_PAYOUT:
    'Completed A2U payouts have finalized on the Testnet ledger and cannot be cancelled.',
};

export function formatWebAuthnBrowserError(err: unknown, originHint?: string): string {
  const name = err && typeof err === 'object' && 'name' in err ? String((err as { name?: unknown }).name) : '';
  const raw = err instanceof Error ? err.message : '';
  const runtimeOrigin =
    originHint ||
    (typeof window !== 'undefined' &&
    window.location?.origin &&
    !window.location.hostname.startsWith('testnet.')
      ? window.location.origin
      : 'https://testnet.pi-trade-connect.site');

  if (name === 'NotAllowedError') {
    return 'Passkey prompt was cancelled or timed out by your browser/device. Try again or sign in with your email and password.';
  }
  if (name === 'NotSupportedError') {
    return 'This browser or WebView does not support WebAuthn passkeys ("This Browser Can\'t support this"). Open in Chrome/Safari or use Email + Password sign-in.';
  }
  if (name === 'SecurityError') {
    return `Passkeys cannot run on this origin or insecure context. Open ${runtimeOrigin} or use Email + Password sign-in.`;
  }
  if (name === 'InvalidStateError') {
    return 'This device already has a matching passkey registered for this account.';
  }
  if (name === 'AbortError') {
    return 'Passkey request was interrupted. You can retry or use Email + Password sign-in.';
  }
  if (raw && /not supported|not available|WebAuthn/i.test(raw)) {
    return 'This browser does not support WebAuthn passkeys. Please use Email + Password sign-in or open in a supported browser.';
  }
  return formatUserError(err, 'Passkey verification did not complete. Try again or use Email + Password sign-in.');
}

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
