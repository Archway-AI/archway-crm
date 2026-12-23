# Archway CRM — Paper Design & Visual Polish Brief

**Repository:** `/Users/archwayai/Projects/archwayai/archway-crm` (currently `v0.1.2`, Apache-2.0)  
**Design System:** Archway New v3 (`@archwayai/ui@0.12.0`, `data-ds-surface="app"`, `data-ds-theme="archway"`, `data-ds-preset="teal"`)  
**Typography:** `Instrument Sans` (`--font-instrument-sans`) for display & UI; `Geist Mono` (`--font-geist-mono`) with `tabular-nums` strictly for money, counts, percentages, and technical IDs  
**Tokens:** Semantic `--ds-*` tokens (`--ds-ground`, `--ds-card`, `--ds-subtle`, `--ds-line`, `--ds-line-strong`, `--ds-foreground`, `--ds-muted`, `--ds-brand`, `--ds-success`, `--ds-warning`, `--ds-danger`) across Light and Dark modes. Zero hardcoded hex colors in app components.  
**Reference Files:**
- `/Users/archwayai/Projects/archwayai/archway-crm/DESIGN.md`
- `/Users/archwayai/Projects/archwayai/archway-crm/apps/app/src/components/*.tsx`
- `/Users/archwayai/Projects/archwayai/archway-crm/apps/portals/src/`

---

## Goal

Design in **Paper** the complete set of Archway CRM screens and states so we can dial in spacing, typographic hierarchy, density, status treatments, empty/error states, and cross-app cohesion to match the rest of the Archway Estate (Console, Flows, Helpdesk, Campaigns, Commerce).

---

## Screens & States to Design in Paper

### 1. App Shell & Global Overlays (`CrmAppFrame.tsx`, `CommandBar.tsx`)
- **AppFrame Chrome:** Left rail (Daily driver: Today with pending count badge, Pipeline, Directory, plus GitOps Custom Objects), top bar (Console workspace switcher, calm live indicator, `Cmd+K` trigger, Revenue Assistant toggle, Light/Dark toggle).
- **`Cmd+K` Command Bar:** Idle shortcuts view, live NL query / record search results, and keyboard focus state.
- **Revenue Assistant Slide-Over Drawer:** Empty prompt-starters state + active Q&A turn with deep-link to filtered Directory / Record 360.

### 2. Screen 1 — Today (`/today`, `TodayWorkspace.tsx`)
- **Populated Default State:**
  - Calm KPI summary strip (Open Pipeline, Weighted Forecast, Rotting Deals, Pending Decisions — all `tabular-nums`).
  - **Needs Your Decision:** `<DecisionCard />` + `<ImpactPreview />` + `<DeclineReasonPicker />` (pending quotes & stage-gate approvals; keep ledger hashes / action IDs strictly behind `View details →`).
  - Rotting Deals watch strip with days-in-stage & quick action.
  - Open Tasks checklist + Upcoming Bookings strip.
  - Quiet read-only `<ExecutiveAwarenessList />` (agent & Archway Flows activity).
- **Additional States:**
  - Zero-decisions "All caught up" empty state.
  - Degraded / API unreachable retry state.
  - Narrow / tablet-mobile responsive layout.

### 3. Screen 2 — Pipeline (`/pipeline`, `PipelineBoard.tsx`)
- **Populated Default State:**
  - Pipeline switcher + header totals (raw & weighted forecast).
  - 5-stage horizontal Kanban board (e.g., Application → Sample Review → Proposal → Negotiation → Closed Won) with stage headers (count, raw & weighted `tabular-nums` totals, rotting threshold indicator).
  - Calm deal cards: company, deal title, integer-cents amount, probability, days-in-stage rotting warning pill, owner, buying committee count, and clean unclipped stage-move control.
- **Additional States:**
  - **Stage-Gate Blueprint Violation (`422`)** structured inline callout listing missing required fields / exit criteria.
  - **Action Ledger Approval Required (`403`)** prompt state with clear next step.
  - Empty stage column + empty pipeline onboarding state.

### 4. Screen 3 — Record 360 (`/records/[slug]/[id]`, `Record360View.tsx`)
- **Universal Metadata-Driven Layout across 4 Record Types:**
  - **Company:** Hierarchy / ARR / Industry / Linked People & Deals.
  - **Person:** Warmest Intro / 30-day decay Relationship Score breakdown (`strong` / `warm` / `fading` / `cold`) + consent status badge.
  - **Deal:** Buying Committee roles (`champion`, `economic_buyer`, `blocker`), Versioned Quotes table/drawer (`v1`, `v2`, status pill, PDF download, governed Issue action).
  - **GitOps Custom Object** (e.g., `wholesale_contract`): Dynamic custom fields rendered calmly with `Instrument Sans` prose and `Geist Mono` numerics.
- **Estate & Agent Right Rail:**
  - **Archway Estate 360** sidebar signals (Commerce orders, Subscriptions renewals/risk, Helpdesk urgent tickets).
  - **Pre-Meeting Brief** card (synthesized talking points + risks).
  - **Transcript → CRM** composer (paste call/meeting transcript → extracted tasks + governed proposals preview).
- **Tabs & Edge States:**
  - Unified Timeline (with `metadata_only` email privacy badge, calls, meetings, flow/agent receipts).
  - Tasks tab + Property History + `<ReceiptAuditSection />`.
  - **Merged Record Redirect (`X-Merged-Into`)** subtle informational banner.
  - Subtle bottom footer row for internal Record ID (never dominating the hero header).

### 5. Screen 4 — Directory & Bulk Dedupe (`/directory/[slug]`, `DirectoryView.tsx`, `CsvImportDialog.tsx`)
- **Populated Default State:**
  - Object tabs (Companies, People, Deals, Folk-style Lists, Custom Objects).
  - **Natural Language → `crm-kernel` Filter AST** bar with removable semantic filter chips (e.g., `stage: customer`, `arr >= $100k`).
  - Calm, scannable paginated data table (`tabular-nums`) + Folk-style List table view with custom list columns.
- **CSV Bulk Import & `crm-kernel` Fuzzy Dedupe Preview Modal (`CsvImportDialog.tsx`):**
  - Upload/paste + column mapping step.
  - Dedupe preview table with disposition summary pills (`create`, `update_exact`, `possible_duplicate`, `invalid`) and match score/reason.
- **Additional States:**
  - Zero-results filter empty state ("Clear filters") + loading skeleton state.

### 6. Public Buyer Portals (`apps/portals`, Archway New v3 Warm-Paper & Ink)
- **Buyer Quote Room (`/q/[token]`):** Desktop + mobile zero-overflow receipt layout, subtotal/discount/total breakdown, Download PDF, Accept & E-Sign form, and Accepted/Signed confirmation state.
- **Public Meeting Scheduler (`/book/[token]`):** Tactile zero-JS time-slot selector + confirmed booking state.
- **B2B Wholesale Application (`/apply/[token]`):** Turnstile-ready application form + submitted state, plus Portal Hub (`/`).

---

## Deliverable

1. Paper artboards covering the screens & states above (Light mode primary, plus Dark mode reference for key surfaces).
2. A concise summary of concrete visual/spacing/component polish deltas against our current implementation so we can apply them cleanly to `apps/app` and `apps/portals`.
