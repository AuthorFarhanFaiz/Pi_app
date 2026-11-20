# Security Policy — PI TRADE CONNECT

## Supported Controls
- Password hashing via memory-hard `scrypt` (`N=16384, r=8, p=1`) with per-user 16-byte random salt and `crypto.timingSafeEqual`.
- Optional RFC 6238 TOTP Multi-Factor Authentication for privileged and merchant accounts.
- HttpOnly `SameSite=Lax` cookies with `X-CSRF-Token` validation on state-changing requests.
- API keys hashed with SHA-256 (`ptc_test_...`, `ptc_live_...`); plaintext displayed once at issuance.
- HMAC-SHA256 webhook signatures with 300-second timestamp replay window (`X-PTC-Timestamp`, `X-PTC-Signature`).
- Parameterized SQL queries throughout (`better-sqlite3` prepared statements); zero dynamic SQL interpolation.
- High-value transactions (`ENABLE_HIGH_VALUE_PAYMENTS=false`) and custodial A2U payouts (`ENABLE_CUSTODIAL_A2U_PAYOUTS=false`) disabled by default until KYB, liquidity, and regulatory approvals are verified.
- Structured JSON logs automatically redact passwords, API keys, secrets, tokens, and passphrases.

## Reporting Vulnerabilities
Do not open public issues for security vulnerabilities. Contact the project maintainer via the repository security advisory workflow.
