# sandboxRouter data

This branch is written by the daily `market` workflow on `main`. Nothing here is edited by hand.

- `market.json`: the market price of sandbox compute. `days` holds each day's measured cost per provider and job, stored as computed that day. `series` is the line drawn on https://sandboxrouter.ai/providers.
- `market/<date>/`: the raw benchmark reports each day was computed from, checked with the same rules as `results/` on `main`.

How the price is made: https://sandboxrouter.ai/methodology#market

The entries for 2026-11-18 and 2026-11-25 come from the weekly run, which measured only the short job with three runs.
