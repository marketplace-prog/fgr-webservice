# Mercado Livre Dashboard Date Alignment

## Intent

Align the Mercado Livre dashboard's date-filtered figures with the native dashboard for the same calendar days in `America/Sao_Paulo`.

## Goals and constraints

- Filter sales by `date_closed`, the order confirmation timestamp, using inclusive São Paulo calendar dates.
- Keep gross revenue as the sum of each paid order's `total_amount`; do not collapse order values by pack.
- Use the same confirmation date for daily chart buckets and logistics counts.
- Keep selected date labels as date-only strings and avoid relying on the server or browser's local timezone.

## Approaches

1. **Recommended:** Use `date_closed` and São Paulo timezone boundaries for all date-filtered sales metrics. This matches the observed Mercado Livre result (20 orders, R$ 5,488.11) and avoids changing the revenue formula.
2. Keep creation-date metrics and add separate comparable metrics. This duplicates dashboard concepts and can confuse users comparing totals.

The user approved approach 1. Use the existing Supabase query and shared Mercado Livre utilities; add no dependency.

## Verification

Test UTC boundary conversion around São Paulo midnight, daily bucketing from `date_closed`, and the aggregate totals. Update the integration documentation to define the date basis and timezone.
