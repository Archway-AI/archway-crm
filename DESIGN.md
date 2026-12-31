# Archway CRM — Design System & Surface Specification

Archway CRM follows **Archway New v3** (`@archwayai/ui@0.15.0`, `data-ds-surface="app"`, `data-ds-theme="archway"`, `data-ds-preset="teal"`).

## Console sign-in

The account menu shows the person's name or “Your account”. “Sign in with Archway Console” returns to the current CRM page and keeps the selected tab. The page explains sign-in failures. If a link names another organization, CRM tries sign-in once and stops if Console still returns a different organization.

## Product Philosophy: The Calm 4-Screen Daily Driver

Instead of forcing sales and partnerships teams into dense 20-column spreadsheets or click-ops schema builders, Archway CRM puts **4 calm, keyboard-first surfaces** on top of an enterprise-grade Postgres 18 + Rust `crm-kernel` engine:

1. **Today (`/today`)** — Action & Briefing Inbox. Leads with **Needs Your Decision** (`<DecisionCard />` + `<ImpactPreview />` + `<DeclineReasonPicker />` from `@archwayai/ui/decision`), followed by rotting deal alerts, open tasks, and a quiet read-only `<ExecutiveAwarenessList />`.
2. **Pipeline (`/pipeline`)** — Focused Deal Board. Integer-cents raw & weighted stage totals, rotting thresholds, and structured Stage-Gate Blueprint violation callouts (`422`) or Action Ledger approval prompts (`403`).
3. **Record 360 (`/records/[slug]/[id]`)** — Universal metadata-driven view serving Companies, People, Deals, and any GitOps Custom Object (`wholesale_contract`, `retainer`). Includes Buying Committee roles, Warmest Intro score, Versioned Quotes, unified Timeline, and Property History + `<ReceiptAuditSection />`.
4. **Directory (`/directory` & `/directory/[slug]`)** — Fast paginated table + Folk-style Lists + **Natural Language → `crm-kernel` Filter AST** removable chips + CSV Bulk Import with `crm-kernel` fuzzy dedupe preview.

Global `Cmd+K` Command Bar and the slide-over Revenue Assistant connect all 4 screens without modal clutter.

## Typography, Tokens & Color Discipline

- **Display & UI:** `Instrument Sans` (`--font-instrument-sans`)
- **Numeric & Technical:** `Geist Mono` (`--font-geist-mono`) with `tabular-nums` on every monetary value, percentage, date, and count.
- **Colors:** Strictly semantic `--ds-*` tokens (`--ds-ground`, `--ds-card`, `--ds-subtle`, `--ds-line`, `--ds-line-strong`, `--ds-foreground`, `--ds-muted`, `--ds-brand`, `--ds-success`, `--ds-warning`, `--ds-danger`). Zero hardcoded hex colors in component styles; light and dark modes flip cleanly via `document.documentElement.dataset.dsMode`.
- **Decision Cards:** Keep ledger hashes, action IDs, and timelines strictly off 3-second approval cards; place them behind `View details →` inside `<ReceiptAuditSection />`.
