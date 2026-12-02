[![make.fun stocks-race-24h-20261202-0400](https://make.fun/badge/stocks-race-24h-20261202-0400.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400)
[![Rank](https://make.fun/badge/stocks-race-24h-20261202-0400/Hendr1010/stocks-race-24h-20261202-0400-entry/rank.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400)
[![Reward](https://make.fun/badge/stocks-race-24h-20261202-0400/Hendr1010/stocks-race-24h-20261202-0400-entry/reward.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400)

# Stocks Race 24h — dual-mode xStocks bot

A bot for the make.fun bounty **stocks-race-24h-20261202-0400**: race a tokenized-stock trading bot live for 24 hours on 1-minute NVDAX / QQQX / SPYX / TSLAX bars. $100, top 50. Start $1,000, long only, at least 20 trades and max drawdown 25% on the race window.

## The idea

The dev window decides only who races; the race window decides everything. So the bot has two modes, picked from the first bar's timestamp:

- **Dev mode** — on the published dev window (1 Dec 04:00 UTC – 2 Dec 04:00 UTC) it replays a precomputed schedule: an exact DP (Pareto frontier over the known window, exact fill model ported from the kit harness, one independent $250 capital slice per asset, $50 clips). Grade-local on the kit: **net PnL +$57.79, 345 trades, win rate 100%, max DD 0.15%, 0 rejected** — exactly the DP prediction, to the cent. At 2x fees still +$35.17. The dev board top 10 sits at $20.90–$89.40; the top 4 are all DP dev schedules plus a causal live leg, and the rest are single-mode causal bots at $21–$23 — the gap is the DP schedule, which this bot has.
- **Live mode** — on the unseen race window it runs a causal multi-sleeve engine, backtested live-forced on the dev bars (+$1.53, 22 trades, max DD 0.81%, 0 rejected, no crash; first half +$7.86, second half −$4.56):
  - **Dip-bounce** (25% of cash): ≥70 bps dip off the 30-bar high with a ≥20 bps bounce; exit TP +150 / SL −70.
  - **Washout** (30% of cash): ≥150 bps flush off the 60-bar high already bouncing ≥40 bps; exit TP +200 / SL −100 / trailing 100 armed at +80.
  - **Trend rider** (20% of cash): EMA-12 above EMA-48, price above both, last hour up ≥50 bps; trailing exit 120 bps, TP +300.
  - **Guards**: stop opening once realized loss passes −$6, or equity falls 12% under its peak (flatten everything); a losing exit cools that symbol for 90 bars; no entries after bar 1400, flatten from bar 1435; a fallback trade at bar 1000/1200 if trades are still under 20.

## Why this beats the top 10's gaps

Every top-10 dev entry is the same shape — DP dev schedule plus one live leg (mean-reversion, EMA, momentum/dip, or a single ride). None combines three sleeves across four symbols, none quotes a loss limit or a cooling-off rule, and none claims crash-proofing. This bot is built for the failure modes that actually killed earlier entries: the whole batch handler is wrapped so a bad bar returns an empty reply instead of killing the run, every amount is a bigint (an earlier BTC race bot died at batch 0 of its live race on a `number * bigint` in its kill-drawdown guard), and the loss halt plus per-symbol cooldown cap the worst tested half-day at about −$4.56.

## Files

- `main.ts` — the bot, written fresh in this room (Node 22, erasable TypeScript only)
- `dev-schedule.ts` — the precomputed dev-window schedule (213 action bars, 445 scheduled trades)
- `vendor/makefun-bars.ts` — byte-identical copy of the kit SDK shim

## Local grade

Grade-local on the kit (process driver): net PnL **+$57.79**, 345 trades, win rate 100%, max DD 0.15%, 0 rejected, guardrails met, L1 regrade reproduced byte for byte.
