# DATABASE MIGRATION REPORT — TRADE CONNECT PI

**Scope**: Local SQLite (`database/migrations/`) and Cloudflare D1 (`database/d1/migrations/`) Schema Parity, Migration Ordering, Non-Destructive Upgrade Verification, Inventory Constraints, and Remote D1 `pi-trade-connect-db` Status

---

## 1. Migration Inventory & Parity Summary

| Runtime | Migration Directory | Files Present | Ordering Behavior | Verification Status |
|---|---|---|---|---|
| Express / Node SQLite | `database/migrations/` | **10 SQL files** (`001`..`006`, `0008`..`0011`) | `packages/payment-core/src/migrate.ts` parses numeric prefix (`parseInt`), sorting `006` -> `0008` -> `0009` -> `0010` -> `0011` reliably despite 3-digit vs 4-digit prefix difference | **PASS** (Vitest + SQLite migration runner) |
| Cloudflare D1 (SQLite) | `database/d1/migrations/` | **11 SQL files** (`0001`..`0011`) | Consistent 4-digit zero-padded filenames (`0001_initial_schema.sql` through `0011_auth_2fa_recovery.sql`); `0007_seed_reference_data.sql` seeds D1 reference categories & `system_settings` | **PASS** (Local D1 in-memory SQLite harness) |
| Remote Cloudflare D1 | `pi-trade-connect-db` (`58608f7e-4d97-40e6-89cc-cc107160110f`) | Same 11 migrations targeted via `wrangler.toml` (`migrations_dir = "database/d1/migrations"`) | Cannot be queried or migrated from inside AI Studio sandbox (no Cloudflare API token / Wrangler login session) | **BLOCKED** (Requires operator CLI verification) |

---

## 2. Exact File List

### A. Express / SQLite Migrations (`database/migrations/`)
1. `001_initial_schema.sql` — Core tables (`users`, `merchants`, `products`, `services`, `inventory`, `orders`, `order_items`, `payments`, `transactions`, `commissions`, `refunds`, `disputes`, `sessions`, `audit_logs`, `system_settings`, etc.)
2. `002_transaction_notes.sql` — Private buyer/merchant transaction notes
3. `003_favorites_and_recurring.sql` — Saved listings / favorites & recurring schedules
4. `004_immutable_audit_webauthn_2fa.sql` — Hash-chained audit log fields, WebAuthn credentials & challenges, TOTP MFA columns
5. `005_idle_session_timeout.sql` — Idle expiry & session revocation tracking (`last_active_at`, `revoked_at`)
6. `006_webhook_secret_enc.sql` — Encrypted merchant webhook signing secret storage (`signing_secret_enc`)
7. `0008_ai_assistant.sql` — Scoped AI assistant conversations/messages metadata
8. `0009_security_rbac_integrity.sql` — Single `SUPER_ADMIN` uniqueness guard, `transactions` `(payment_id, tx_type)` uniqueness (`idx_transactions_payment_type_unique`), and ledger/RBAC constraints
9. `0010_pi_oauth_and_recovery.sql` — Nullable `users.email` / `password_hash` for Pi OAuth Sign-In (`pi_wallet_address`), payment crash recovery checkpoint columns (`pi_completed_at`, `local_settlement_status`, `recovery_attempts`, `last_recovery_error`) without dropping/cascading child foreign keys
10. `0011_auth_2fa_recovery.sql` — Password reset tokens (`password_reset_tokens`), staged TOTP enrollment (`mfa_pending_secret`), replay protection (`mfa_last_used_step`), single-use recovery codes (`mfa_recovery_codes_json`), and `pi_linked_at`

### B. Cloudflare D1 Migrations (`database/d1/migrations/`)
1. `0001_initial_schema.sql` through `0006_webhook_secret_enc.sql`
2. `0007_seed_reference_data.sql` — Safe idempotent `INSERT OR IGNORE` reference categories & non-custodial compliance defaults (`system_settings`)
3. `0008_ai_assistant.sql`
4. `0009_security_rbac_integrity.sql`
5. `0010_pi_oauth_and_recovery.sql`
6. `0011_auth_2fa_recovery.sql`

---

## 3. Critical Schema Integrity & Non-Destructive Verification

| Check Item | Observed Definition / Behavior | Result |
|---|---|---|
| Negative Inventory Impossible at DB Level | Both `database/migrations/001_initial_schema.sql:169-170` and `database/d1/migrations/0001_initial_schema.sql:162-163` define `quantity_available INTEGER NOT NULL DEFAULT 0 CHECK (quantity_available >= 0)` and `reserved_quantity INTEGER NOT NULL DEFAULT 0 CHECK (reserved_quantity >= 0)` | **PASS** |
| Non-Destructive `0001..0009` -> `0010` -> `0011` Upgrade | `tests/security/testnet-completion-regression.test.ts:675-754` inserts legacy `users`, `merchants`, `orders`, and `payments` rows under `0001..0009`, applies `0010` and `0011` cleanly inside transactions, and confirms 0 dropped/cascaded rows plus populated defaults (`local_settlement_status = 'NONE'`, `password_reset_tokens` present, new `users` columns present) | **PASS** |
| Pre-0011 Graceful Fallback on Worker | Auth routes (`/login`, `/me`, `/webauthn/login/verify`, `/pi-sdk-login`) inspect column existence / `isMissingSchemaError()` and degrade gracefully if `0011` has not yet been applied remotely, while explicit `0011`-only endpoints (reset password, recovery codes) return structured `503 DATABASE_MIGRATION_REQUIRED` | **PASS** |
| WebAuthn Schema Guard | All WebAuthn endpoints (`/register/verify`, `/login/options`, `/step-up/options`, `/step-up/verify`) now rethrow missing-schema errors to the global `503 DATABASE_MIGRATION_REQUIRED` handler rather than masking them as `400` | **PASS** |
| SQLite -> D1 Data Exporter | `scripts/export-sqlite-to-d1.ts` tested in `tests/integration/worker-d1.test.ts:571-598`: exports migrated SQLite tables cleanly and restores into D1 SQLite adapter | **PASS** |

---

## 4. Required Remote D1 Operator Verification (`pi-trade-connect-db`)

Run these commands from an authenticated Wrangler shell before/during Testnet deployment:

```bash
# 1. Inspect pending vs applied migrations on remote Testnet D1
npx wrangler d1 migrations list pi-trade-connect-db --remote

# 2. If any migrations (such as 0010 or 0011) are pending, apply them forward-only:
npx wrangler d1 migrations apply pi-trade-connect-db --remote

# 3. Verify database integrity & row counts
npx wrangler d1 execute pi-trade-connect-db --remote --command "SELECT name FROM sqlite_master WHERE type='table' ORDER BY name;"
npx wrangler d1 execute pi-trade-connect-db --remote --command "SELECT COUNT(*) AS pending_0011_check FROM pragma_table_info('users') WHERE name IN ('mfa_pending_secret','mfa_last_used_step','mfa_recovery_codes_json','pi_linked_at');"
```

Do **NOT** point any migration command at a Mainnet database ID; Mainnet must use a separately provisioned Cloudflare D1 database when approved.
