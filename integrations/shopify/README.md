# Shopify Integration Architecture & Compliance Blueprint

## Policy & Approval Constraint
Shopify strictly governs checkout payment methods via the **Shopify Payments Platform / Offsite Payments App Extension** program. Third-party apps must **never** bypass Shopify Checkout or inject unauthorized payment scripts into checkout pages.

## Compliant Integration Path
1. Apply for **Shopify Payments Partner** approval and register an Offsite Payments App Extension.
2. Map Shopify `payment_session` initiation requests (`x-shopify-request-id`) to `POST /api/v1/commerce/orders` (`sourcePlatform: "SHOPIFY"`).
3. Redirect the buyer to the hosted PI TRADE CONNECT Pi Browser checkout URL (`/checkout/:orderId`).
4. On server-verified `COMPLETED` status, call Shopify's `paymentSessionResolve` GraphQL mutation (never mark paid on frontend callback alone).
5. Support `refundSessionResolve` only when merchant refund or approved A2U settlement executes.
