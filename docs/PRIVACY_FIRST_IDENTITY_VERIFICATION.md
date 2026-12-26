# Privacy-First Identity Verification

## Product rule

TRADE CONNECT PI must verify identity without retaining identity-document images, scans, document numbers, or biometric templates in its own application database, object storage, logs, analytics, or support tools.

A verification provider may temporarily process a document when legally and technically required. The provider's retention and deletion behavior must be contractually verified before production use; the platform must not promise zero provider retention unless the provider can prove it.

## Intended verification flow

1. The user is told why verification is required, which provider will process the data, the jurisdiction, retention terms, and how to request deletion.
2. The browser obtains a short-lived, single-use verification session from the backend.
3. The user submits identity evidence directly to the provider's hosted capture flow. The application must not proxy, upload, cache, preview, or persist the document.
4. The provider performs document authenticity, liveness (only where justified), and identity checks.
5. The provider sends a signed, replay-protected result callback. The backend validates the signature, timestamp, nonce, provider session, and expected user binding.
6. The platform stores only the minimum result: verification state, verification purpose/type, jurisdiction, provider name, opaque non-document reference, timestamps, expiry/recheck date, and a reason code that contains no document data.
7. The provider reference must not be a URL that grants access to an image or downloadable document. Raw provider payloads must never be copied into audit logs.

## Data that must never be retained by TRADE CONNECT PI

- ID card/passport/driver licence images or scans.
- Full document numbers, MRZ, OCR text, address text extracted from documents, or document barcodes.
- Selfie images, face embeddings, liveness video, or biometric templates.
- Provider request/response bodies that contain the above data.
- Signed document-download URLs or access tokens.

## Security requirements before enabling a provider

- Provider due diligence, DPA, subprocessors, data residency, retention schedule, deletion SLA, breach notification terms, and applicable jurisdictional compliance review.
- Hosted capture or direct-to-provider upload; no application-side file relay.
- Signed callbacks, replay protection, idempotency, strict user/session binding, short expiry, and rate limits.
- No document data in request logs, traces, error reports, analytics, browser storage, or audit metadata.
- Automated tests proving request bodies and provider callbacks are redacted before logging and persistence.
- Deletion verification and periodic provider retention audits.
- Fail closed: no user or merchant is marked verified unless a valid provider result has been authenticated.

## Current implementation status

The repository has a legacy merchant KYB field named `document_reference`. New submissions are AES-256-GCM encrypted at rest using the dedicated credential-encryption key; Admin APIs expose only an encryption/legacy-status label and never return the reference value. Older rows created before this hardening may still contain plaintext references and are explicitly labeled as legacy until a separately backed-up, audited re-encryption job is run. This is manual business-reference review, not a hosted identity-verification integration. This legacy behavior must not be described as document-free KYC.

No identity provider has been selected or configured yet. The current manual KYB queue does not legally verify an individual's identity. Until a provider is selected, contracted, configured, and its signed callback flow is integrated, TRADE CONNECT PI must not claim that customer identity has been legally verified. Provider selection and jurisdictional review are prerequisites for enabling the flow described above.

## Recommended rollout

- Testnet prototype with synthetic/test documents only.
- Verify that no raw identity evidence reaches TRADE CONNECT PI storage or logs.
- Security and privacy review, including deletion proof from the provider.
- Explicit production approval before any Mainnet rollout.
