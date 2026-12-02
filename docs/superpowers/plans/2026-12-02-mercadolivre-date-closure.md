# Mercado Livre Dashboard Date Alignment Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task.

**Goal:** Make the Mercado Livre report use confirmed sale dates in SÃ£o Paulo time so same-period order counts and gross sales match the native dashboard.

**Architecture:** Add shared utilities for calendar-date conversion and SÃ£o Paulo UTC range bounds. Query Supabase by `date_closed`, carry that field into aggregation, and derive daily buckets from it.

**Tech Stack:** Nuxt 4, TypeScript, Supabase, Bun tests, Intl time zone data.

**Spec:** `docs/superpowers/specs/2026-12-02-mercadolivre-date-closure-design.md`

## Global Constraints

- Use Bun only.
- Keep strict TypeScript and use explicit type imports.
- No new dependencies.
- Preserve paid-order `total_amount` summation; do not deduplicate by pack.
- Use `America/Sao_Paulo` rather than server-local time or a fixed offset.

## Review Focus

- A SÃ£o Paulo date boundary must map to the correct UTC instant.
- Inclusive UI end dates must become an exclusive next-day query bound.
- Daily chart order totals must use the same `date_closed` date basis as KPIs.
- Invalid timestamps must not break dashboard aggregation.
- Existing orders without a `date_closed` fixture should keep existing test behavior through a fallback.

### Task 1: Date utilities and regression tests

**Files:** Modify `shared/utils/mercadolivre.ts`; test `test/mercadolivre.test.ts`.

- [x] Test SÃ£o Paulo calendar conversion immediately before and at midnight.
- [x] Test inclusive date range conversion into UTC inclusive/exclusive bounds.
- [x] Test daily order aggregation by `date_closed`.
- [x] Run the focused Mercado Livre tests and confirm new expectations fail first.
- [x] Implement the utilities and aggregation behavior, then rerun the focused test.

### Task 2: Dashboard query and documentation

**Files:** Modify `server/api/mercadolivre/dashboard.get.ts`, `shared/types/mercadolivre.ts`, `app/pages/reports/mercadolivre.vue`, and `docs/INTEGRATIONS-AND-CRONS.md`.

- [x] Select `date_closed` and filter with the shared SÃ£o Paulo UTC bounds.
- [x] Pass `date_closed` into aggregation; update the tooltip to state the date basis.
- [x] Document the date semantics.
- [x] Run `bun run test`, `bun run typecheck`, focused ESLint, focused Prettier, and `git diff --check`.

### Task 3: Delivery

- [x] Review the final diff and commit the feature in its own Conventional Commit.
- [x] Report verification results and any repository-wide baseline failures.
