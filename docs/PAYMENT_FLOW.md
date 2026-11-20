# Payment Lifecycle & State Machine

## Payment States
`PENDING` -> `APPROVED` -> `COMPLETED`
Terminal failure/cancellation states: `FAILED`, `CANCELLED`, `EXPIRED`, `REFUNDED`
Post-completion review states: `REFUND_PENDING`, `DISPUTED`

## Three-Phase Verification Rules
1. **Order Creation (`POST /api/v1/commerce/orders`)**: Server recalculates subtotal, discounts, and service fees in integer stroops. Browser-submitted totals are never accepted.
2. **Payment Registration (`POST /api/v1/payments/create`)**: Evaluates transaction risk score, high-value gate, and idempotency key before creating a `PENDING` payment record.
3. **Server Approval (`POST /api/v1/payments/approve`)**: Backend calls Pi Platform API `POST /v2/payments/{id}/approve` using the confidential `PI_API_KEY`.
4. **Server Completion (`POST /api/v1/payments/complete`)**: Backend calls Pi Platform API `POST /v2/payments/{id}/complete` with blockchain `txid`, verifies completion flags, updates order to `PAID`, records commission & transaction ledger atomically, and dispatches HMAC-SHA256 webhooks.
