# Environment Variables

| Variable | Default / Example | Description |
|---|---|---|
| `APP_URL` | `http://localhost:3000` | Public HTTPS application URL |
| `PORT` | `3000` | HTTP port for Express + Vite |
| `NODE_ENV` | `development` | `development` or `production` |
| `DATABASE_PATH` | `./data/pi-trade-connect.db` | SQLite database file path |
| `SESSION_SECRET` | 64-hex random string | Session signing secret |
| `COOKIE_SECRET` | 64-hex random string | Cookie signing secret |
| `WEBHOOK_SIGNING_SECRET` | 64-hex random string | HMAC-SHA256 webhook fallback secret & AES-256-GCM key derivation |
| `WEBAUTHN_RP_ID` | `localhost` | WebAuthn Relying Party domain ID in production |
| `WEBAUTHN_ORIGIN` | `http://localhost:3000` | Expected HTTPS WebAuthn origin in production |
| `PI_NETWORK_MODE` | `testnet_sandbox` | `testnet_sandbox`, `testnet_live`, or `mainnet` |
| `PI_API_BASE_URL` | `https://api.minepi.com/v2` | Official Pi Platform API v2 host |
| `PI_API_KEY` | empty in sandbox | Server API Key from Pi Developer Portal |
| `PI_APP_ID` | empty in sandbox | Registered Pi Developer Portal App ID |
| `ENABLE_CUSTODIAL_A2U_PAYOUTS` | `false` | Must stay `false` until KYB & compliance approval |
| `ENABLE_HIGH_VALUE_PAYMENTS` | `false` | Must stay `false` until KYB & liquidity verified |
| `HIGH_VALUE_THRESHOLD_STROOPS` | `10000000000` | 1,000 Pi default high-value gate threshold |
| `SINGLE_TX_MAX_STROOPS` | `50000000000` | 5,000 Pi maximum single-transaction cap |
| `REQUIRE_MANUAL_REVIEW_ABOVE_STROOPS` | `5000000000` | 500 Pi manual risk review threshold |
| `ALLOWED_ORIGINS` | `http://localhost:3000` | Comma-separated production CORS origins |
