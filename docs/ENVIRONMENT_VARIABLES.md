# Environment Variables

| Variable | Default / Example | Description |
|---|---|---|
| `PORT` | `3000` | HTTP port for Express + Vite |
| `NODE_ENV` | `development` | `development` or `production` |
| `DATABASE_PATH` | `./data/pi-trade-connect.db` | SQLite database file path |
| `SESSION_SECRET` | 64-hex random string | Session signing secret |
| `COOKIE_SECRET` | 64-hex random string | Cookie signing secret |
| `WEBHOOK_SIGNING_SECRET` | 64-hex random string | HMAC-SHA256 webhook signature secret |
| `PI_NETWORK_MODE` | `testnet_sandbox` | `testnet_sandbox`, `testnet_live`, or `mainnet` |
| `PI_API_BASE_URL` | `https://api.minepi.com/v2` | Official Pi Platform API v2 host |
| `PI_API_KEY` | empty in sandbox | Server API Key from Pi Developer Portal |
| `ENABLE_CUSTODIAL_A2U_PAYOUTS` | `false` | Must stay `false` until KYB & compliance approval |
| `ENABLE_HIGH_VALUE_PAYMENTS` | `false` | Must stay `false` until KYB & liquidity verified |
| `HIGH_VALUE_THRESHOLD_STROOPS` | `10000000000` | 1,000 Pi default gate threshold |
| `ALLOWED_ORIGINS` | `http://localhost:3000` | Comma-separated production CORS origins |
