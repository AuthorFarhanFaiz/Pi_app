# Order Lifecycle, Delivery Tracking & Returns — TRADE CONNECT PI

## 1. Validated Server-Enforced State Machine (`packages/shared/src/order-lifecycle.ts`)
Arbitrary status changes from the frontend are rejected (`409 INVALID_STATUS_TRANSITION`). Every order transitions strictly through `validateLifecycleTransition(currentStage, nextStage)`:

| Lifecycle Stage | Allowed Next Stages | Actor / Trigger |
| :--- | :--- | :--- |
| `CART` | `CREATED`, `AWAITING_PAYMENT`, `CANCELLED` | Checkout / Buyer |
| `CREATED` | `AWAITING_PAYMENT`, `PAID`, `CANCELLED` | Order Creation / Payment Init |
| `AWAITING_PAYMENT` | `PAID`, `CANCELLED`, `DISPUTED` | Pi Payment Completion / Cancel |
| `PAID` | `CONFIRMED`, `PROCESSING`, `READY_FOR_SHIPMENT`, `SHIPPED`, `CANCELLED`, `RETURN_REQUESTED`, `REFUND_PENDING`, `DISPUTED` | Merchant / System |
| `CONFIRMED` | `PROCESSING`, `READY_FOR_SHIPMENT`, `SHIPPED`, `CANCELLED`, `RETURN_REQUESTED`, `DISPUTED` | Merchant |
| `PROCESSING` | `READY_FOR_SHIPMENT`, `SHIPPED`, `DELIVERED`, `CANCELLED`, `RETURN_REQUESTED`, `DISPUTED` | Merchant |
| `READY_FOR_SHIPMENT` | `SHIPPED`, `IN_TRANSIT`, `DELIVERED`, `CANCELLED`, `RETURN_REQUESTED`, `DISPUTED` | Merchant |
| `SHIPPED` | `IN_TRANSIT`, `OUT_FOR_DELIVERY`, `DELIVERED`, `RETURN_REQUESTED`, `DISPUTED` | Merchant |
| `IN_TRANSIT` | `OUT_FOR_DELIVERY`, `DELIVERED`, `RETURN_REQUESTED`, `DISPUTED` | Merchant |
| `OUT_FOR_DELIVERY` | `DELIVERED`, `RETURN_REQUESTED`, `DISPUTED` | Merchant |
| `DELIVERED` | `RETURN_REQUESTED`, `DISPUTED` | Buyer (Return / Dispute) |
| `RETURN_REQUESTED` | `RETURN_APPROVED`, `RETURN_REJECTED`, `RETURNED`, `REFUND_PENDING`, `DISPUTED` | Merchant Review |
| `RETURN_APPROVED` | `RETURNED`, `REFUND_PENDING`, `DISPUTED` | Merchant RMA |
| `RETURN_REJECTED` | `DISPUTED` | Buyer Dispute |
| `RETURNED` | `REFUND_PENDING`, `REFUNDED`, `DISPUTED` | Merchant / Refund Settlement |
| `REFUND_PENDING` | `REFUNDED`, `DISPUTED` | Verified TXID Refund Record |
| Terminal (`REFUNDED`, `CANCELLED`) | *(none)* | Terminal |

---

## 2. Shipments & Buyer Timeline Tracking
- **`order_shipments`**: Stores `carrier`, `tracking_number`, `tracking_url` (HTTPS validated), `shipping_address_json`, `estimated_delivery_at`, `shipped_at`, and `delivered_at` whenever the merchant updates fulfillment via `PATCH /api/v1/merchants/orders/:orderId/lifecycle`.
- **`order_timeline_events`**: Appends immutable chronological events (`stage`, `actor_role`, `actor_user_id`, `title`, `notes`, `metadata_json`, `created_at`) automatically across checkout, payment completion, merchant fulfillment, shipment dispatch, return request, and refund transitions.
- **Buyer Track Order Modal (`src/pages/CommercePages.tsx`)**: Fetches `GET /api/v1/commerce/orders/:id` and renders line items, shipping address, carrier/tracking/ETA, and the full chronological timeline.

---

## 3. Returns & Honest Refund Workflow
1. **Eligibility Validation (`isOrderEligibleForReturn`)**: Permits buyer return requests (`POST /api/v1/commerce/orders/:id/returns`) ONLY for paid/fulfilled stages (`PAID`, `CONFIRMED`, `PROCESSING`, `READY_FOR_SHIPMENT`, `SHIPPED`, `IN_TRANSIT`, `OUT_FOR_DELIVERY`, `DELIVERED`) within the configured return window (default 30 days) and rejects duplicate active requests (`409`).
2. **Buyer Submission**: Captures `reasonCategory`, `description`, and validated optional `evidenceRef` (URL/reference check via `isSafeEvidenceRefOrUrl`), creates a `return_requests` row (`REQUESTED`), sets order `lifecycle_stage = 'RETURN_REQUESTED'`, logs a timeline event, and notifies the merchant.
3. **Merchant Review & Decision (`POST /api/v1/merchants/returns/:returnId/decision`)**:
   - Supports `APPROVE`, `REJECT`, `MARK_RETURNED`, and `LINK_REFUND`.
   - When `APPROVE` (`createRefundRequest: true`) or `LINK_REFUND` is executed, the platform creates a `refunds` record in **`REFUND_PENDING`** status (and moves order `lifecycle_stage` to `REFUND_PENDING`).
   - **No Fake Automated Refunds**: Refunds are NEVER marked `REFUNDED` automatically. Completion to `REFUNDED` strictly follows the existing merchant-managed refund confirmation flow once an actual verified TXID (`POST /api/v1/payments/refunds/:refundId/confirm`) is supplied and verified.
