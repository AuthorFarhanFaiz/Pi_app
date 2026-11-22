# TRADE CONNECT PI — Design System Specification

## 1. Aesthetic Direction
TRADE CONNECT PI uses an institutional financial-grade dark theme balanced for high legibility on desktop and mobile Pi Browser screens:
- **Canvas & Surfaces**: Deep Midnight Slate (`#0B0D12`), Elevated Card Surface (`#121620`), Subtle 1px Hairlines (`rgba(255,255,255,0.10)`).
- **Accent**: Refined Gold (`#D4AF37`, hover `#E5C158`) reserved strictly for primary actions, active tabs, and Pi payment amounts.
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
