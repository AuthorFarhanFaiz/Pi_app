# TRADE CONNECT PI — Design System Specification

## 1. Aesthetic Direction (Dual Light Paper & Dark Obsidian)
TRADE CONNECT PI uses an institutional financial-grade dual theme (`src/index.css`, `src/lib/theme.tsx`) tuned for high legibility on desktop browsers and mobile Pi Browser screens:
- **Light Paper (Default, `:root`)**:
  - Canvas (`bg-canvas`): `#F7F6F2` | Elevated Surface (`bg-surface`): `#FFFFFF` | Secondary Surface (`bg-surface-alt`): `#EFECE4`
  - Primary Ink (`text-ink`): `#12151C` | Secondary Ink (`text-ink-2`): `#4B5563` | Muted Ink (`text-ink-muted`): `#6B7280`
  - Subtle Borders (`border-subtle` / `border-strong`): `rgba(18,21,28,0.09)` / `rgba(18,21,28,0.16)`
  - Accessible Brand Gold (`text-accent`): `#8A5E0B` (`bg-accent-fill`: `#D4AF37` paired with dark `#0B0D12` button text)
- **Dark Obsidian (`.dark`)**:
  - Canvas (`bg-canvas`): `#0B0D12` | Elevated Surface (`bg-surface`): `#121620` | Secondary Surface (`bg-surface-alt`): `#192030`
  - Primary Ink (`text-ink`): `#F1F3F7` | Secondary Ink (`text-ink-2`): `#9AA3B5` | Muted Ink (`text-ink-muted`): `#768198`
  - Brand Gold (`text-accent`): `#D4AF37` (hover `#E5C158`)
- **Theme Persistence**: Controlled via `ThemeProvider` / `ThemeToggle` (`localStorage` key `ptc_theme`, OS `prefers-color-scheme: dark` fallback when unset, otherwise Light Paper default) with an early boot script in `index.html` preventing first-paint flash.
- **Typography**:
  - Headings: `Outfit` (`font-display`)
  - Body Copy: `Plus Jakarta Sans` (`font-sans`)
  - Currency & Reference IDs: `JetBrains Mono` (`font-mono tabular-nums`)

## 2. Structural & Layout Rules
- **Minimalism & Density**: Scannable cards, clear hierarchy, plain-English labels, and generous spacing. Avoid cluttering surfaces with unnecessary badges or status pills.
- **Mobile-First Ergonomics**:
  - Single-line responsive top bar + fixed mobile bottom bar (`MobileBottomNav`, total fixed bar height `<= 120px`, with `pb-safe` clearance).
  - Interactive buttons, inputs, and tap targets maintain at least `44px` height on touch viewports.
  - Responsive tables automatically switch to scannable cards (`md:hidden`) on narrow mobile viewports.
- **Accessible States**: High-contrast focus rings (`focus-visible:outline-2`), keyboard-escapable modals (`Modal`, `ConfirmDialog`), and semantic ARIA roles (`tablist`, `dialog`, `alertdialog`, `status`).

## 3. Shared UI Primitives (`src/components/ui.tsx`)
| Component | Purpose |
|---|---|
| `PageHeader` | Consistent page breadcrumbs, eyebrow label, title, subtitle, and primary action slot |
| `Button` | Standardized `primary`, `secondary`, `ghost`, and `danger` actions in `sm`/`md`/`lg` sizes |
| `Card` | Standard surface container (`highlight` adds subtle gold border) |
| `InputField` / `SelectField` / `TextareaField` | Unified form controls with label, hint, inline validation error, and 44px minimum height |
| `SegmentedTabs` | Horizontal scrollable tab switchers with optional counts |
| `AlertBanner` | Unified error/success/warning/info banner with optional `Retry` and `Dismiss` buttons |
| `StatusText` | Crisp monospace semantic status label (`good`, `gold`, `warn`, `bad`, `neutral`) without pill clutter |
| `LoadingGrid` / `EmptyState` | Predictable loading skeletons and guided zero-data empty states |
| `Modal` / `ConfirmDialog` | Accessible overlays with Backdrop/Escape close and destructive-action confirmation |
| `GuidanceBanner` | Dismissible (`localStorage`), restorable 3-step helper guide on marketplace pages |

## 4. Formatting & Localization Readiness (`src/lib/format.ts` & `src/lib/errors.ts`)
- `formatPi(value)`: Locale-aware number formatting with 2–4 decimals and `Pi` suffix.
- `humanizeStatus(code)` / `humanizeRole(role)` / `humanizeNetworkMode(mode)`: Maps backend enums into clear English labels ready for future i18n keys.
- `formatUserError(err)`: Translates raw API error codes into actionable guidance.
