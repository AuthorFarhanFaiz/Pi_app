# TRADE CONNECT PI — Known Limitations & Safety Boundaries

1. **Testnet-First Default Configuration**
   - Production `wrangler.toml` keeps `PI_NETWORK_MODE = "testnet_sandbox"`, `ENABLE_CUSTODIAL_A2U_PAYOUTS = "false"`, and `ENABLE_HIGH_VALUE_PAYMENTS = "false"`. Real Mainnet commerce and automated App-to-User payouts remain blocked until Pi Network Business KYB verification and owner sign-off are explicitly configured.

2. **Live Pi Portal Testing Requires Server Secret**
   - Switching `pi_network_mode` to `testnet_live` or `mainnet` requires pushing `PI_API_KEY` via `npx wrangler secret put PI_API_KEY` and setting `PI_APP_ID` in `wrangler.toml [vars]`. When `PI_API_KEY` is unset, live Testnet/Mainnet verification fails safely (`PI_SERVER_API_KEY_MISSING`).

3. **Optional Cloudflare KV & R2 Bindings**
   - `KV_STORE` (distributed rate limiting/caching) and `STORAGE_BUCKET` (R2 object storage for ZIP downloads) are optional in `wrangler.toml`. When unbound on Free Tier, rate limiting falls back cleanly to per-isolate memory and `/downloads/*.zip` serves dynamically generated plugin ZIP manifests where appropriate.

4. **Pi Browser Context for Real Wallet Popups**
   - Live `Pi.authenticate()` and `Pi.createPayment()` SDK calls execute inside the Pi Browser environment (`window.Pi`). In standard desktop/mobile browsers during Testnet Sandbox verification, the explicit Testnet Sandbox helper completes the 3-phase server lifecycle without faking Mainnet liquidity.

5. **Cloudflare Remote Operations Require Authenticated Environment**
   - Applying D1 migrations (`--remote`) and deploying updated static assets/Workers (`npx wrangler deploy`) must be executed in an environment authenticated with Cloudflare (`npx wrangler whoami`).
