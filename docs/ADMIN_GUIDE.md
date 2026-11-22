# TRADE CONNECT PI — Administrator Guide

Only authenticated accounts with role `ADMIN` or `SUPER_ADMIN` can access `/admin`. All sensitive governance updates are recorded in an append-only SQLite/D1 `audit_logs` table protected by cryptographic SHA-256 chaining triggers.

## 1. Governance Sections (`/admin`)

1. **Merchant Approvals (`?tab=kyb`)**
   - Review pending merchant business profiles and KYB document references.
   - **Approve** (`VERIFIED`) to unlock full verified merchant status, **Decline** (`REJECTED`), or **Suspend** (`SUSPENDED`) to block storefronts and API keys. Destructive actions require confirmation via `ConfirmDialog`.

2. **Disputes (`?tab=disputes`)**
   - Inspect shopper claims, merchant responses, and order references.
   - Enter required arbitration notes (at least 5 characters) and set status to **In Review**, **Favor Buyer**, or **Favor Merchant**.

3. **Safety & Risk (`?tab=compliance`)**
   - Adjust `system_settings` controls (including `pi_network_mode`, `enable_custodial_a2u_payouts`, `enable_high_value_payments`) with an audit reason and double confirmation.
   - **Important**: Keep `pi_network_mode = "testnet_sandbox"` (or `"testnet_live"` during portal testing) and keep `enable_custodial_a2u_payouts = "false"` and `enable_high_value_payments = "false"` unless Business KYB and owner sign-off are explicitly complete.
   - Inspect and mark transaction risk alerts resolved once cleared.

4. **Pi & Env Status (`?tab=environment`)**
   - Inspect secret-free validation status across all environment variables and Cloudflare Worker bindings (`DB`, `ASSETS`, `KV_STORE`, `STORAGE_BUCKET`).
   - Run **Check Pi API Host** (`POST /api/v1/admin/pi-connectivity-check`) to verify server-side reachability to `https://api.minepi.com/v2`.

5. **Audit Trail (`?tab=audit`)**
   - Verify SHA-256 hash chain integrity across audit log entries.
   - Search by user ID, IP address, actor role, or action type, and export CSV reports (`platform-immutable-audit-trail.csv`).
