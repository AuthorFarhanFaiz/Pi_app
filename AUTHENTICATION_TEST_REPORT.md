# AUTHENTICATION TEST REPORT — TRADE CONNECT PI

**Scope**: Email/Password Auth, Password Recovery, TOTP MFA & Recovery Codes, WebAuthn Passkeys, Chrome Pi OAuth (`accounts.pinet.com`), Pi Browser SDK Sign-In (`Pi.authenticate`), Pi Link/Unlink, and Schema Migration Resilience

---

## 1. Root Cause Repaired in This Pass

1. **Chrome Misclassified as Pi Browser (`HIGH` -> FIXED -> `PASS`)**:
   - `index.html:46` loads `<script src="https://sdk.minepi.com/pi-sdk.js" async></script>` unconditionally, so `window.Pi` becomes truthy in standard Chrome, Edge, Firefox, and Safari.
   - `AccountAndAuthPage.tsx:186,390`, `PiOAuthCallbackPage:2037,2084`, `CommercePages.tsx:1074`, and `src/lib/pi-sdk.ts:125` checked `Boolean(getWindowPi())`, causing standard Chrome clicks on **"Continue with Pi Network"** to call `Pi.authenticate()` (which fails/hangs outside Pi Browser) instead of calling `POST /api/v1/auth/pi-oauth/start` -> `https://accounts.pinet.com/oauth/authorize`.
   - Fixed by enforcing `isPiBrowserEnvironment()` (`/PiBrowser/i.test(navigator.userAgent)`), adding async `waitForWindowPi(6000)` + `buildIncompletePaymentHandler()` when running inside actual Pi Browser, and exposing `piOauthReady` from `/api/v1/config/public`.
2. **WebAuthn Error Propagation & Secret Guards (`MEDIUM` -> FIXED -> `PASS`)**:
   - Added production secret guards (`503 SECURITY_CONFIGURATION_INCOMPLETE`) to `/webauthn/register/verify`, `/login/options`, `/step-up/options`, and `/step-up/verify`, and rethrew missing-schema errors so pending D1 migrations yield `503 DATABASE_MIGRATION_REQUIRED` instead of `400`.

---

## 2. Detailed Test Results by Authentication Path

| Authentication Flow | Environment Tested | Result | Verification Evidence |
|---|---|---|---|
| Buyer & Merchant Registration + `confirmPassword` validation | Worker+D1 & Express+SQLite | **PASS** | `tests/security/auth-recovery-and-passkey-regression.test.ts`, `tests/e2e/merchant-buyer-flow.test.ts` |
| Email + Password Login & 5-attempt Lockout | Worker+D1 & Express+SQLite | **PASS** | `tests/security/security-controls.test.ts`, `auth-recovery-and-passkey-regression.test.ts` |
| Forgot Password & Single-Use Reset Token | Worker+D1 & Express+SQLite | **PASS** | Token hashed SHA-256, single-use enforced, prior sessions invalidated upon reset |
| TOTP 2FA Setup, Enable, Replay Blocking & Single-Use Recovery Codes | Worker+D1 & Express+SQLite | **PASS** | Staged `mfa_pending_secret`, AES-256-GCM encryption, `mfa_last_used_step` replay rejection, mandatory Merchant enforcement |
| WebAuthn Biometric Passkey Registration, Login & MFA Chaining | Worker+D1 & Express+SQLite (P-256 fixture) | **PASS** | ES256 assertion signing, counter increment, MFA pending ticket single-use enforcement, locked account blocking (`429`) |
| WebAuthn Production Secret Guard (`/login/options`) | Worker (`ENVIRONMENT=production`, incomplete secrets) | **PASS** | Returns `503 SECURITY_CONFIGURATION_INCOMPLETE` (`auth-recovery-and-passkey-regression.test.ts`) |
| High-Value (>=100 Pi) WebAuthn Step-Up Enforcement | Worker+D1 & Express+SQLite | **PASS** | Verified 15-minute `webauthn_verified_at` gate on `/payments/create` & `/approve` |
| Pi OAuth Start Endpoint (`https://accounts.pinet.com/oauth/authorize`, `username wallet_address`) | Live Local Express (`127.0.0.1:3000`) & Worker+D1 tests | **PASS** | Verified exact `authorizeUrl`, `scope=username%20wallet_address`, absence of invalid `payments` scope, `state` cookie HMAC & single-use replay protection |
| Pi OAuth Callback & Null-Email Buyer Provisioning | Worker+D1 & Express+SQLite | **PASS** | First-time Pi sign-in provisions `BUYER` (`email: null` publicly, `pi_uid`/`pi_username`/`pi_linked_at` stored); privileged roles blocked from OAuth login (`403 PRIVILEGED_AUTH_REQUIRED`) |
| Chrome vs Pi Browser Frontend Routing Logic (`isPiBrowserEnvironment`) | Vitest Unit Suite (`tests/unit/ux-helpers.test.ts`) | **PASS** | Confirmed Chrome UA with `window.Pi` defined resolves `isPiBrowser === false`; `PiBrowser` UA resolves `true` |
| Pi Browser SDK Sign-In (`POST /api/v1/auth/pi-sdk-login`) | Worker+D1 & Express+SQLite (`pi_sandbox_token_*` + MFA) | **PASS** | Creates `BUYER` session, enforces MFA challenge token when 2FA enabled, blocks privileged roles |
| Pi Account Linking & Unlinking Lockout Prevention | Worker+D1 & Express+SQLite | **PASS** | Unlinking blocked if user has neither password nor passkey (`400 CANNOT_UNLINK_LAST_AUTH_METHOD`) |
| Pre-0011 Schema Fallback Resilience | Worker+D1 (`0001..0010` DB) | **PASS** | `/login`, `/me`, `/webauthn/login/verify`, `/pi-sdk-login` degrade gracefully while `0011`-only routes return `503 DATABASE_MIGRATION_REQUIRED` |
| Live Interactive OAuth in Desktop Chrome -> `accounts.pinet.com` -> `/signin/callback` | `https://testnet.pi-trade-connect.site` | **BLOCKED** | Requires Cloudflare secret `PI_OAUTH_CLIENT_ID` deployed on Worker + Pi Portal redirect URI registration + live Chrome browser |
| Live Interactive Passkey Prompt on Real Hardware (FaceID / TouchID / Android Biometrics) | `https://testnet.pi-trade-connect.site` | **BLOCKED** | No real hardware authenticator or browser binaries in container |
| Live Interactive Pi Browser App WebView (`Pi.authenticate` on mobile) | Mobile Pi Browser App | **BLOCKED** | Requires mobile Pi Browser + live Pi Developer Portal credentials |
