# TRADE CONNECT PI — Third-Party Dependency & License Inventory

**Acquisition Data Room Item `14`**  
**Audit Basis**: Directly verified against `/package.json`, `node_modules/*/package.json`, `/LICENSE`, and `/integrations/woocommerce/LICENSE.txt`.  
**Production Vulnerability Status**: **0 vulnerabilities** (`npm audit --omit=dev`).

---

## 1. Dual License Architecture Summary

| Component Scope | License | Copyleft Impact |
|---|---|---|
| **Core Platform (`src/`, `apps/worker/`, `apps/api/`, `packages/`, `database/`, `scripts/`, `integrations/sdk/`)** | **Apache License 2.0** (`/LICENSE`) | Commercial & proprietary transfer/modification friendly (permissive). |
| **Core Production & Dev Dependencies (All 40 Direct npm Packages)** | **MIT / Apache-2.0 / ISC / BSD-2-Clause** (exact inventory below) | **Zero GPL/AGPL dependencies** in the core web/worker/API bundles. |
| **WordPress / WooCommerce Plugin (`integrations/woocommerce/`)** | **GNU GPL v3 or later** (`GPL-3.0-or-later`, `/integrations/woocommerce/LICENSE.txt`) | Standard WordPress ecosystem requirement; runs **strictly out-of-process** inside buyer WordPress sites and communicates only over public REST APIs. Does **not** taint or apply GPL to the core platform. |

---

## 2. Production Dependencies (`package.json` `"dependencies"` — 31 Packages)

| Package | Spec Range | Installed Version | SPDX License | Commercial Transfer Status |
|---|---|---|---|---|
| `@cloudflare/workers-types` | `^5.20261121.1` | `5.20261121.1` | `MIT OR Apache-2.0` | Clean / Permissive |
| `@google/genai` | `^2.4.0` | `2.32.0` | `Apache-2.0` | Clean / Permissive |
| `@simplewebauthn/browser` | `^14.0.0` | `14.0.0` | `MIT` | Clean / Permissive |
| `@simplewebauthn/server` | `^14.1.0` | `14.1.0` | `MIT` | Clean / Permissive |
| `@tailwindcss/vite` | `^4.3.3` | `4.3.5` | `MIT` | Clean / Permissive |
| `@types/better-sqlite3` | `^9.6.0` | `9.6.0` | `MIT` | Clean / Permissive |
| `@types/cookie-parser` | `^1.4.10` | `1.4.10` | `MIT` | Clean / Permissive |
| `@types/cors` | `^2.8.19` | `2.8.19` | `MIT` | Clean / Permissive |
| `@types/qrcode` | `^1.5.6` | `1.5.6` | `MIT` | Clean / Permissive |
| `@vitejs/plugin-react` | `^6.1.1` | `6.3.0` | `MIT` | Clean / Permissive |
| `better-sqlite3` | `^13.2.0` | `13.2.0` | `MIT` | Clean / Permissive (Local dev/test parity only; Worker uses D1) |
| `cookie-parser` | `^1.4.7` | `1.4.7` | `MIT` | Clean / Permissive |
| `cors` | `^2.8.6` | `2.8.6` | `MIT` | Clean / Permissive |
| `decimal.js` | `^10.6.0` | `10.6.0` | `MIT` | Clean / Permissive |
| `dotenv` | `^17.2.3` | `17.4.2` | `BSD-2-Clause` | Clean / Permissive |
| `express` | `^4.21.2` | `4.22.3` | `MIT` | Clean / Permissive |
| `helmet` | `^8.3.0` | `8.3.0` | `MIT` | Clean / Permissive |
| `hono` | `^4.13.20` | `4.13.20` | `MIT` | Clean / Permissive |
| `jspdf` | `^4.2.1` | `4.2.1` | `MIT` | Clean / Permissive |
| `jspdf-autotable` | `^5.0.9` | `5.0.9` | `MIT` | Clean / Permissive |
| `jsqr` | `^1.4.0` | `1.4.0` | `Apache-2.0` | Clean / Permissive |
| `lucide-react` | `^0.546.0` | `0.546.0` | `ISC` | Clean / Permissive |
| `motion` | `^12.23.24` | `12.43.0` | `MIT` | Clean / Permissive |
| `qrcode` | `^1.5.4` | `1.5.4` | `MIT` | Clean / Permissive |
| `react` | `^19.0.1` | `19.3.1` | `MIT` | Clean / Permissive |
| `react-dom` | `^19.0.1` | `19.3.1` | `MIT` | Clean / Permissive |
| `recharts` | `^3.11.0` | `3.11.0` | `MIT` | Clean / Permissive |
| `vite` | `^8.3.0` | `8.3.8` | `MIT` | Clean / Permissive |
| `vitest` | `^5.1.1` | `5.1.1` | `MIT` | Clean / Permissive |
| `wrangler` | `^4.166.0` | `4.166.0` | `MIT OR Apache-2.0` | Clean / Permissive |
| `zod` | `^4.6.7` | `4.6.7` | `MIT` | Clean / Permissive |

---

## 3. Development Dependencies (`package.json` `"devDependencies"` — 9 Packages)

| Package | Spec Range | Installed Version | SPDX License | Purpose |
|---|---|---|---|---|
| `@types/express` | `^4.17.21` | `4.17.25` | `MIT` | Express API TypeScript definitions |
| `@types/node` | `^22.14.0` | `22.20.5` | `MIT` | Node.js TypeScript definitions |
| `@types/react` | `^19.3.0` | `19.3.0` | `MIT` | React TypeScript definitions |
| `@types/react-dom` | `^19.3.0` | `19.3.0` | `MIT` | React DOM TypeScript definitions |
| `autoprefixer` | `^10.4.21` | `10.7.0` | `MIT` | CSS vendor prefixing |
| `esbuild` | `^0.28.0` | `0.28.2` | `MIT` | TypeScript bundler |
| `tailwindcss` | `^4.3.3` | `4.3.5` | `MIT` | Utility CSS build engine |
| `tsx` | `^4.21.0` | `4.23.15` | `MIT` | Local TypeScript runtime runner |
| `typescript` | `^7.0.2` | `7.0.2` | `Apache-2.0` | Static typechecking |

*(Total direct npm package count: `31 + 9 = 40` packages. Zero copyleft dependencies exist in either list. External runtime browser script `https://sdk.minepi.com/pi-sdk.js` is loaded from Pi Network's CDN per official Pi SDK integration guidelines and governed by Pi Network Developer Terms.)*
