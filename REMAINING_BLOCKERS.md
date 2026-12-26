# TRADE CONNECT PI — Current Readiness & Remaining External Requirements

Last repository verification: 26 December 2026. Testnet deployment #10 (`9863c90`) succeeded with 22 test files and 118 tests passing. Follow-up security hardening is on merged to main and must pass main CI and be deployed to Testnet before it is considered live.

## Code changes in progress

- Legacy manual KYB references: a Super Admin-only, fresh-step-up-protected, audited batch encryption operation is being added. It requires the operator to attest to and record an existing D1 backup reference; it processes at most 25 rows per request and never returns plaintext values.
- Individual identity submissions: blocked until a real provider, contractual/privacy review, hosted capture, signed callback, replay protection, and user-binding controls are configured. The platform must not claim legal ID verification before that exists.
- Merchant approval/rejection/suspension: fresh administrator step-up is required.
- Audit verification: missing or malformed hashes now fail closed with an explicit reason. Historical audit rows are never silently rewritten.
- Audit chain concurrency and duplicate idle-expiry event protections are already merged on main.

## Remaining requirements that cannot be completed by repository code alone

| Priority | Requirement | Current status | What is needed |
|---|---|---|---|
| Critical | Historical Testnet audit-chain incident | Unresolved / forensic review required | Export and preserve a verified Testnet D1 backup, run `npm run audit:forensics -- <backup.db|d1-export.sql>` for read-only analysis of the full audit_logs table, identify forks/tampering/legacy malformed rows, then approve an append-only recovery checkpoint. Do not delete, update, or re-hash historical rows. |
| Critical | Encrypt legacy KYB references | Backfill endpoint/UI merged to main; pending Testnet deployment | After creating a D1 backup, record its export filename/reference in the Super Admin KYB panel to encrypt batches of up to 25 references with a fresh step-up credential. Repeat until remaining count is zero. |
| Critical | Legal individual ID verification | Not integrated | Select and contract an identity provider; review DPA, subprocessors, residency, retention/deletion, and applicable law; configure credentials; implement hosted capture and signed, replay-protected callbacks; test with synthetic documents. |
| High | Live Pi Browser payment verification | Not independently verified | Run a real Testnet Pi Browser flow with a Test-Pi wallet and confirm sign-in, payment approval/completion, payer UID/order binding, receipt, and Explorer reference. |
| High | Pi Business KYB / Mainnet approval | Not completed | Obtain Pi Developer Portal approval and any required legal/business authorization. Keep Mainnet deployment and payouts gated. |
| Medium | Optional Cloudflare KV | Not bound | Provision and bind KV only if globally shared rate limiting/cache is required. In-isolate fallback remains active. |
| Medium | Optional Cloudflare R2 | Not bound | Provision R2 and upload verified archives only if hosted ZIP downloads and object storage are required. |
| Mainnet-only | Legal entity, governing law, financial/custodial permissions | Not finalized | Obtain qualified legal review and complete Pi/financial compliance before any Mainnet commercial launch. |

## Safety invariants

- Mainnet Worker and Mainnet D1 are not to be deployed, migrated, or modified as part of Testnet remediation.
- ENABLE_CUSTODIAL_A2U_PAYOUTS and ENABLE_HIGH_VALUE_PAYMENTS remain false.
- No real Pi payout or Mainnet payment is authorized by this readiness document.
- Never claim personal identity verification from a manual merchant registry-reference review.
- Historical audit records are append-only evidence; recovery must preserve the original rows and clearly disclose the historical incident.