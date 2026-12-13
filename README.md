# Pump.fun Paper Sprint — Early-Momentum Sniper

[![make.fun](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)
[![rank](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/chipgaodn/pumpfun-6h-sharpest/rank.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)
[![reward](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/chipgaodn/pumpfun-6h-sharpest/reward.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)

Entry for [Pump.fun Paper Sprint: Sharpest 6h Trader Wins](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe) on make.fun.

## Strategy

A short, sharp early-momentum sniper for the 6-hour pump.fun replay:

- Watch every new mint from its `CreateEvent`.
- Buy only in the first few slots after launch, when the opening tape shows
  real crowd momentum: several distinct non-creator buyers, positive net buy
  flow, a modest price run-up (not yet mooned, not dead), and no creator sell.
- Small fixed stake per mint (0.04 SOL) so fees stay a small share and the bot
  can rotate across 20+ distinct mints to clear the guardrail.
- Exit fast: take profit at +10%, cut at −8%, trail the best value once up
  +6%, never hold past 30 slots, and leave at once if the creator sells or
  the tape goes stale.
- Fully deterministic: decisions come only from the batch data (slot timing
  and event flow), never from the clock or randomness, so the two replay
  executions produce identical action logs.

## Files

- `main.ts` — the whole strategy (entrypoint, run as `node main.ts`).
- `vendor/makefun-bot.ts` — the kit's `agent-fun/replay/v2` protocol shim,
  copied verbatim from the competition kit.
