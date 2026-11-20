# Pi Network Integration & Payment Feasibility Assessment

## Verified Official Pi Platform API v2 Capabilities
- **Frontend SDK (`https://sdk.minepi.com/pi-sdk.js`)**: `Pi.init({ version: "2.0", sandbox })`, `Pi.authenticate(['username', 'payments'], onIncompletePaymentFound)`, `Pi.createPayment({ amount, memo, metadata }, callbacks)`.
- **Backend API (`https://api.minepi.com/v2`)**:
  - `GET /v2/me` (`Authorization: Bearer <accessToken>`)
  - `POST /v2/payments/{payment_id}/approve` (`Authorization: Key <PI_API_KEY>`)
  - `POST /v2/payments/{payment_id}/complete` (`Authorization: Key <PI_API_KEY>`, body `{ txid }`)
  - `GET /v2/payments/{payment_id}` (`Authorization: Key <PI_API_KEY>`)
  - `POST /v2/payments/{payment_id}/cancel` (`Authorization: Key <PI_API_KEY>`)

## Critical Feasibility Findings (7-Point Assessment)
1. **Customer payment destination**: Standard User-to-App (`Pi.createPayment`) pays the **Application Wallet** linked to the Pi App in the Pi Developer Portal, not arbitrary third-party merchant personal wallets directly.
2. **Direct merchant receipt**: Achievable when each merchant connects their own Pi Developer Portal App (`Direct Merchant-Owned App Mode`).
3. **Application wallet payouts (A2U)**: Supported via Pi App-to-User (`POST /v2/payments` with `uid` + app wallet signing + `/complete`), subject to Pi Developer Portal approval and Mainnet wallet activation.
4. **Automatic split payments**: **NOT supported natively** by official Pi Platform API v2 in a single U2A transaction.
5. **Commission collection**: Platform service fees cannot be auto-split natively on-chain by Pi Platform v2. Compliant collection uses (a) Direct Merchant-Owned App Mode + SaaS subscription/service-fee invoicing, or (b) KYB-approved payment facilitator model.
6. **Refunds**: Supported via merchant direct refund or A2U payout when funded and KYB-authorized; never promised as automated custody without compliance approval.
7. **Required approvals**: Pi Developer Portal App registration, Mainnet App listing approval, and **Pi Network Business KYB** are mandatory before Mainnet commercial operation.
