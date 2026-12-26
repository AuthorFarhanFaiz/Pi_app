# TRADE CONNECT PI — Testnet Submission Readiness & Verification Checklist

## 1. Locked Testnet Environment Boundaries
- **Worker Name**: `pi-app` (`wrangler.toml`)
- **Canonical Testnet URL**: `https://testnet.pi-trade-connect.site`
- **Workers.dev Fallback**: `https://pi-app.farhanfaiz-author.workers.dev`
- **Reserved Mainnet Domain (Untouched)**: `https://pi-trade-connect.site`
- **Production Testnet D1 Database**: `pi-trade-connect-db` (`58608f7e-4d97-40e6-89cc-cc107160110f`, `migrations_dir = "database/d1/migrations"`)
- **Isolated Preview D1 Database**: `pi-app-preview-db` (`74baa04d-21a6-4db7-a585-1e2af1d3f341`)
- **Pi Developer Portal App Slug**: `trade-connect-pi-bcay`
- **OAuth Authorize Endpoint & Scopes**: `https://accounts.pinet.com/oauth/authorize` | `username wallet_address` | Callback: `https://testnet.pi-trade-connect.site/signin/callback`
- **Privacy / Terms Paths**: `/privacy`, `/terms` (`LegalPage`, Version 2.1)
- **Strict Safety Flags (`wrangler.toml [vars]`)**:
  - `PI_NETWORK_MODE = "testnet_live"`
  - `PI_APP_ID = "trade-connect-pi-bcay"`
  - `ENABLE_HIGH_VALUE_PAYMENTS = "false"`
  - `ENABLE_CUSTODIAL_A2U_PAYOUTS = "false"`
  - `WEBAUTHN_RP_ID = "testnet.pi-trade-connect.site"`
  - `WEBAUTHN_ORIGIN = "https://testnet.pi-trade-connect.site"`

---

## 2. Schema Migrations (`0001..0015`)
All 15 Cloudflare D1 migrations exist in `database/d1/migrations/` and are forward-only/additive. Local Express SQLite uses its own numbered migration track in `database/migrations/` plus the shared seed runner; it is not a byte-for-byte copy of the D1 directory.
- `0010_pi_oauth_and_recovery.sql`: Nullable `email`/`password_hash` for Pi OAuth buyers, non-negative `quantity_available` CHECK constraint, and crash-safe payment settlement tracking (`local_settlement_status`, `recovery_attempts`, `pi_completed_at`, `last_recovery_error`).
- `0011_auth_2fa_recovery.sql`: Encrypted TOTP staging (`mfa_pending_secret`), step-replay prevention (`mfa_last_used_step`), single-use CSPRNG hashed recovery codes (`mfa_recovery_codes_json`), Pi link timestamp (`pi_linked_at`), and `password_reset_tokens` table with indexes.
- `0012_blockchain_ledger_and_payouts.sql`: `sender_address`, `receiver_address`, `pi_direction` columns on `payments`, plus the non-custodial `seller_payouts` accrued settlement ledger (`UNPAID_LEDGER_ACCRUED` / `A2U_DISABLED_PENDING_ELIGIBILITY`).
- `0013_commerce_cart_sync_lifecycle.sql`: Persistent carts, inventory reservations, merchant connectors, synchronization jobs, shipments, order timeline, and return-request support.
- `0014_testnet_a2u_eligibility.sql`: Testnet-only A2U eligibility ledger with unique Pioneer/user safeguards; eligibility remains disabled by default and Mainnet payouts remain gated.
- `0015_transactional_email_tokens.sql`: Hashed, expiring, single-use email-verification token storage.

---

## 3. Authentication, Passkey & Security Controls Summary
- **Registration / Reset / Change Password**: Client + server `confirmPassword` matching (`400 PASSWORD_MISMATCH`), strength validation, `PBKDF2-SHA256` (Worker) & `scrypt` cross-verification, session revocation on password reset/change, and lockout clearing on verified reset.
- **2FA TOTP & Recovery Codes**: Staged secret encrypted with AES-256-GCM (`v1.<iv>.<tag>.<ct>`), promoted only after valid 6-digit code confirmation; replay guard rejecting reused 30s steps (`MFA_CODE_REPLAYED`); 10 CSPRNG `XXXX-XXXX` recovery codes stored SHA-256 hashed and consumed single-use; step-up re-auth for regeneration and disablement (merchants cannot disable mandatory 2FA).
- **WebAuthn Passkeys**: Origin/RP-ID alignment (`testnet.pi-trade-connect.site`), malformed payload guard (`INVALID_WEBAUTHN_RESPONSE`), two-step `MFA_REQUIRED` (`mfaChallengeToken`) completion when 2FA is active, capability detection and Pi Browser WebView fallback guidance (`formatWebAuthnBrowserError`).
- **Pi Identity OAuth Sign-In, Linking & Unlinking**: Single-use HMAC state validation on both success and error callbacks, URL fragment scrubbing on `/signin/callback`, step-up re-auth for `mode: 'link'`, and `CANNOT_UNLINK_LAST_AUTH_METHOD` lockout protection on `/pi-unlink`.
- **Dual UI Theme**: Light Paper default (`#F7F6F2` canvas, `#FFFFFF` card surfaces, `#8A5E0B` accessible gold accents) + Dark Obsidian (`#0B0D12` / `#121620` / `#D4AF37`), controlled consistently via semantic CSS custom properties and `ThemeToggle`.

---

## 4. Operator Runbook — Remote Testnet Deployment (Authenticated Shell Required)
Execute these commands from an authenticated Cloudflare & Git operator terminal (never modify Mainnet DNS/Worker/DB):

```bash
# 1. Verify Cloudflare account & D1 bindings
npx wrangler whoami

# 2. Export a remote backup BEFORE applying migrations
npx wrangler d1 export pi-trade-connect-db --remote \
  --output "./backups/d1-backup-$(date -u +%Y%m%d-%H%M%S).sql"

# 3. Apply forward-only D1 migrations on Testnet database ONLY
npx wrangler d1 migrations apply pi-trade-connect-db --remote

# 4. Verify Testnet secrets exist before deploy (set any missing secrets securely):
# npx wrangler secret list
# npx wrangler secret put SESSION_SECRET
# npx wrangler secret put COOKIE_SECRET
# npx wrangler secret put WEBHOOK_SIGNING_SECRET
# npx wrangler secret put CREDENTIAL_ENCRYPTION_KEY

# 5. Run full local checks & deploy Testnet Worker + Assets
npm ci
npm run lint
npm test
npm run security:scan
npm run env:check
npm run build
npx wrangler deploy
```

## 5. Pi Developer Portal Verification Checklist
See [Pi Ecosystem Submission Package](PI_ECOSYSTEM_SUBMISSION_PACKAGE.md) for the complete portal form copy, Testnet vs Mainnet rules, and verification steps.
1. Open `https://testnet.pi-trade-connect.site/` in Chrome/Safari and inside Pi Browser (Testnet Sandbox).
2. Confirm Light Paper loads by default and toggles cleanly to Dark Obsidian across `/` (Home), `/marketplace`, `/ai`, `/account`, `/merchant`, `/admin`, `/privacy`, and `/terms`.
3. Verify `/validation-key.txt` returns HTTP `200` on `https://testnet.pi-trade-connect.site/validation-key.txt`.
4. Verify guest & authenticated checkout, 3-phase Testnet payment lifecycle, 2FA QR enrollment & recovery codes, and Pi Identity link/unlink behavior.
