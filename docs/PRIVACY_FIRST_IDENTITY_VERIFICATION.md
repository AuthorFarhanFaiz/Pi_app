# Privacy-First Identity Verification

## Product rule

TRADE CONNECT PI must not retain identity-document images, scans, full personal document numbers, MRZ/OCR text, selfies, biometric templates, signed download URLs, or raw provider payloads in its own database, object storage, logs, analytics, or support tools.

A provider may temporarily process evidence only under documented contractual and legal terms. Do not promise zero provider retention unless the provider can prove it.

## Current enforced behavior

- The merchant submission API accepts BUSINESS_KYB only.
- Individual INDIVIDUAL_KYC submissions fail closed with IDENTITY_PROVIDER_NOT_CONFIGURED until an approved provider and callback integration exist.
- Business registry references are encrypted at rest using AES-256-GCM with the dedicated credential-encryption key.
- Document URLs and file/data URLs are rejected. The field is for a business registry reference only; it is not an upload facility.
- Admin review decisions require fresh step-up authentication.
- The Admin Console exposes only whether a reference is encrypted or legacy; it never displays the stored reference.
- Legacy plaintext references are not silently altered. A separate, audited, step-up-protected backfill is being added and requires an operator-provided D1 backup export reference before each bounded batch.

This is manual business KYB review, not legal individual identity verification. Do not describe it as KYC, government-ID verification, biometric verification, or provider-verified identity.

## Required provider integration before enabling individual identity verification

1. Select a provider after jurisdiction, product, cost, security, and legal review.
2. Complete provider due diligence and execute a DPA covering subprocessors, data residency, retention, deletion SLA, breach notification, and audit rights.
3. Use a short-lived, single-use hosted verification session. The browser submits evidence directly to the provider; the application must not proxy or persist the evidence.
4. Bind the provider session to the authenticated user, verification purpose, and jurisdiction.
5. Validate signed callbacks, timestamp, nonce, provider session, user binding, idempotency, and replay protection.
6. Store only the minimum result: state, purpose, jurisdiction, provider, opaque non-document reference, timestamps, expiry/recheck date, and a non-sensitive reason code.
7. Redact provider payloads before logging. Never persist raw callback bodies or signed evidence URLs.
8. Add tests for invalid signatures, replay, wrong-user binding, expired sessions, duplicate callbacks, provider outages, and deletion/retention behavior.
9. Keep the feature disabled until credentials, contractual review, and end-to-end tests are complete.

## Data that must never be retained by TRADE CONNECT PI

- ID card, passport, or driver's licence images/scans.
- Full document numbers, MRZ, OCR text, addresses extracted from documents, or barcodes.
- Selfie images, face embeddings, liveness video, or biometric templates.
- Provider request/response bodies containing identity evidence.
- Signed document-download URLs or provider access tokens.

## Historical data remediation

Older rows in merchant_verifications.document_reference may contain plaintext business references from before encryption was enforced. A Super Admin-only migration endpoint encrypts these values in batches after the operator records an existing D1 backup export reference. It does not identify or classify personal data already entered by users. If historical rows may contain personal ID data or document URLs, handle them under a separate privacy incident review and deletion/retention decision; do not assume encryption alone makes unlawful collection acceptable.

## Rollout gate

Individual identity verification remains unavailable until a provider is selected, contracted, configured, integrated, and independently tested. Testnet prototypes must use synthetic/test evidence only. Mainnet activation requires explicit legal, provider, and business approval.