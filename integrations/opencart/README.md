# OpenCart & Adobe Commerce (Magento) Integration Adapter

OpenCart 4.x and Adobe Commerce / Magento 2.4+ storefronts can connect directly to PI TRADE CONNECT using the standalone PHP 8.1+ SDK (`integrations/sdk/php/PiTradeConnectClient.php`).

## Integration Sequence
1. Instantiate `PiTradeConnectClient($apiBaseUrl, $merchantApiKey)` on the storefront backend.
2. Call `createExternalOrder()` upon checkout submission with an idempotency key derived from `order_id`.
3. Render the Pi SDK v2.0 frontend payment flow (`Pi.init`, `Pi.authenticate`, `Pi.createPayment`) forwarding callbacks to your store controller -> `approvePayment()` and `completePayment()`.
4. Configure the HMAC-SHA256 webhook receiver using `PiTradeConnectClient::verifyWebhookSignature()`.
