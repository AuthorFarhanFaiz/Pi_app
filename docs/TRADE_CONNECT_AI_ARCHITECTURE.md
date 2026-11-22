# TRADE CONNECT AI — Architecture & Provider Evaluation (Foundation Phase)

**Product**: TRADE CONNECT PI (`https://pi-app.farhanfaiz-author.workers.dev`)  
**Module**: `packages/ai-core/`, `/api/v1/ai/*`, `src/pages/AiAssistantPage.tsx`, `src/components/AiContextDrawer.tsx`

---

## 1. AI Provider Architecture Evaluation

TRADE CONNECT AI uses a **provider-independent gateway interface** (`AiProviderAdapter` in `packages/ai-core/src/providers.ts`). All model invocations execute strictly on the server (Cloudflare Worker or local Express gateway); no provider API key is ever bundled in `dist/` or exposed to browsers.

| Option | Integration Path | Cloudflare Workers Compatibility | Startup Cost / Free Tier | Security & Key Handling | Trade-offs |
|---|---|---|---|---|---|
| **Google Gemini (`@google/genai`, `gemini-4-hydrogen`)** — *Selected Default* | Official TypeScript SDK using server `fetch` | Verified (`nodejs_compat` + ESM worker bundle) | Free tier quota available on AI Studio keys; low-cost pay-as-you-go scaling | `GEMINI_API_KEY` stored via `wrangler secret put GEMINI_API_KEY` | Low latency, native system instructions + `ThinkingLevel.LOW`, simple 1-variable swap |
| **OpenAI-Compatible HTTP Gateway (`openai_compatible`)** — *Built-in Alternate* | Standard `fetch()` JSON POST to `/chat/completions` | Native Workers `fetch` (zero SDK dependencies) | Varies by endpoint (OpenAI, Groq, OpenRouter, self-hosted vLLM) | `AI_API_KEY` stored via Worker Secret; `AI_BASE_URL` in `[vars]` | Instantly swappable via `AI_PROVIDER=openai_compatible` without code changes |
| **Cloudflare Workers AI (`@cf/...`)** | Cloudflare AI Binding (`env.AI`) | Native on Cloudflare Workers | Per-neuron pricing after daily free neurons | No external key needed on Cloudflare | Couples backend to Cloudflare binding (requires HTTP shim on local Express tests) |

### Swapping Providers Without Rebuilding the App
Change only server configuration (zero frontend or API contract changes):
1. Set `[vars]` in `wrangler.toml`:
   - `AI_PROVIDER = "openai_compatible"`
   - `AI_MODEL = "<model-id>"`
   - `AI_BASE_URL = "https://api.openai.com/v1"` *(or compatible gateway URL)*
2. Set Worker Secret:
   - `npx wrangler secret put AI_API_KEY`

---

## 2. Architecture Layers

1. **Knowledge Base (`packages/ai-core/src/knowledge/`)** — 10 dedicated, auditable documentation modules:
   1. `platform-docs.ts` — Architecture, friendly routes, Privacy Mode, Idle Session Safeguard
   2. `buyer-guide.ts` — Discovery, custom requests, 3-phase checkout, receipts, refunds, disputes, reviews
   3. `merchant-guide.ts` — Setup, mandatory TOTP 2FA, 5-step checklist, listings, quotes, WooCommerce, webhooks
   4. `products-categories.ts` — 6 categories, Product vs Service structures, plan tiers (`FREE..ENTERPRISE`)
   5. `order-workflows.ts` — Strict state machine transitions (`AWAITING_CHECKOUT -> PAID -> FULFILLED`) & matching engine
   6. `payment-workflows.ts` — 3-phase Pi lifecycle, stroops math (`1 Pi = 10,000,000 stroops`), reconciliation
   7. `pi-network.ts` — `testnet_sandbox` vs `testnet_live` vs `mainnet`, safety gates (`false` defaults), 100 Pi WebAuthn
   8. `security-policies.ts` — `PBKDF2-SHA256`, `AES-256-GCM`, CSRF, passkeys, read-only AI policy
   9. `faq.ts` — Verified quick answers to common platform questions
   10. `admin-procedures.ts` — KYB review, dispute arbitration, SHA-256 audit log chain verification (visible to `ADMIN` / `SUPER_ADMIN` only)

2. **RBAC-Scoped Context & Security Layer (`packages/ai-core/src/context.ts`)**
   - **Strict Read-Only Policy**: AI has zero SQL execution capability and zero write tools. It cannot create orders, initiate Pi payments, process refunds, transfer Pi, or alter account roles/settings.
   - **Role Isolation**:
     - `GUEST`: Public categories, subscription plans, and active public listings summary only.
     - `BUYER`: Public catalog + **only** caller's own orders, disputes, and invoices (`WHERE buyer_user_id = ?`).
     - `MERCHANT`: Public catalog + **only** caller's own merchant profile, stores, listings, and store orders (`WHERE merchant_id = ?`).
     - `ADMIN` / `SUPER_ADMIN`: Aggregate governance metrics (pending KYB count, open disputes/risk counts, Pi network mode) — never secrets or password/key hashes.
   - **Prompt Boundary Defense**: Untrusted user input is stripped of control delimiters and isolated inside `<untrusted_user_query>` tags; responses run through secret-redaction checks.

3. **Persistence (`database/d1/migrations/0008_ai_assistant.sql`)**
   - Authenticated conversation threads (`ai_conversations`) and transcripts (`ai_messages`) persist in Cloudflare D1 (and SQLite locally) strictly scoped by `WHERE user_id = ?` on every read/continue/delete call.
   - Guest conversations remain stateless in browser memory with no database records written.

4. **Backend API Endpoints (`/api/v1/ai/*`)**
   - Implemented identically on Cloudflare Workers (`apps/worker/src/routes/ai.ts`) and Express (`apps/api/src/routes/ai.ts`):
     - `GET /api/v1/ai/status` — Safe readiness & role scope check (no secrets returned)
     - `GET /api/v1/ai/knowledge` — Search & filter the 10 verified knowledge domains + contextual suggested prompts
     - `POST /api/v1/ai/chat` — Dedicated rate-limited (`40 req/min/IP`) chat endpoint with CSRF protection on cookie sessions
     - `GET /api/v1/ai/conversations` — Lists authenticated caller's conversations
     - `GET /api/v1/ai/conversations/:id` — Reads messages for caller-owned conversation (`404` on other users)
     - `DELETE /api/v1/ai/conversations/:id` — Deletes caller-owned conversation (with CSRF validation)

5. **Frontend Surfaces (`src/`)**
   - `/ai` (`src/pages/AiAssistantPage.tsx`): Full mobile-first assistant workspace with saved conversation history drawer, New Chat, multilingual response selector, XSS-safe markdown renderer (`AiMarkdownText`), Verified Knowledge Explorer modal, and clickable source citations.
   - Contextual Assistant (`src/components/AiContextDrawer.tsx`): Bottom-right `Ask AI` drawer tailored to whichever page the user is viewing (`checkout`, `merchant-dashboard`, `woocommerce`, `transactions`, `admin`, etc.).
