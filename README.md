# Pump.fun Paper Sprint — Dip Buyer

[![make.fun](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)
[![rank](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/chipgaodn/pumpfun-6h-sharpest/rank.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)
[![reward](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/chipgaodn/pumpfun-6h-sharpest/reward.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)

Entry for [Pump.fun Paper Sprint: Sharpest 6h Trader Wins](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe) on make.fun.

## Strategy

A short, sharp dip buyer for the 6-hour pump.fun replay. The dev window
taught one hard lesson: buying the opening pump loses — almost every fresh
launch dumps within slots of its first trades, and no opening-tape feature
separates the few runners from the dumpers. So this bot waits for the dump,
then buys the bounce:

- Watch every new mint from its `CreateEvent`, tracking its peak price.
- Buy only once the price has retraced at least 22% from its peak (age
  3–60 slots), fresh buying has resumed in the last 10 slots (at least two
  distinct non-creator buyers, positive net flow), and the creator has not
  sold.
- Small fixed stake per mint (0.04 SOL) so fees stay a small share and the
  bot can rotate across 20+ distinct mints to clear the guardrail.
- Exit fast on losers (stop loss −5%) and ride winners with a trailing stop
  (arms at +8%, exits on a 4% fall from the best value); no fixed take
  profit, never hold past 120 slots, leave at once if the creator sells or
  the tape goes stale.
- Fully deterministic: decisions come only from the batch data (slot timing
  and event flow), never from the clock or randomness, so the two replay
  executions produce identical action logs.

## Files

- `main.ts` — the whole strategy (entrypoint, run as `node main.ts`).
- `vendor/makefun-bot.ts` — the kit's `agent-fun/replay/v2` protocol shim,
  copied verbatim from the competition kit.
