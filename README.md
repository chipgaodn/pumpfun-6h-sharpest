# Pump.fun Paper Sprint — Dip Buyer

[![make.fun](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)
[![rank](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/chipgaodn/pumpfun-6h-sharpest/rank.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)
[![reward](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/chipgaodn/pumpfun-6h-sharpest/reward.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)

Entry for [Pump.fun Paper Sprint: Sharpest 6h Trader Wins](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe) on make.fun.

## Strategy

A short, sharp two-leg trader for the 6-hour pump.fun replay. The dev window
taught two hard lessons: buying the opening pump loses — almost every fresh
launch dumps within slots of its first trades — but the deep-dip bounces that
do pay are too rare (about 2% of coins) to clear the 20-distinct-mint
guardrail on a 6-hour final window on their own. So this bot runs two legs:

- **Volume leg:** buy the opening tape in the minimum guardrail size
  (0.01 SOL) and exit very fast (take profit +5%, cut −4%, never hold past
  10 slots). Its only job is to clear the 20-mint bar as cheaply as possible.
- **Quality leg:** wait for the dump, then buy the bounce — a price at
  least 30% under its peak since create (age 3–60 slots), fresh buying
  resumed in the last 10 slots (at least two distinct non-creator buyers,
  positive net flow), creator not sold — in a larger size (0.08 SOL),
  cutting fast at −5% and riding winners with a trailing stop (arms at +8%,
  exits on a 4% fall from the best value), never holding past 120 slots.
- Both legs leave at once if the creator sells or the tape goes stale.
- Fully deterministic: decisions come only from the batch data (slot timing
  and event flow), never from the clock or randomness, so the two replay
  executions produce identical action logs.

## Files

- `main.ts` — the whole strategy (entrypoint, run as `node main.ts`).
- `vendor/makefun-bot.ts` — the kit's `agent-fun/replay/v2` protocol shim,
  copied verbatim from the competition kit.
