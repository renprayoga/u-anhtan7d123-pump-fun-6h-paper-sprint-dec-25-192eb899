# Pullback Convoy, No Press

[![make.fun bounty](https://make.fun/badge/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899.svg)](https://make.fun/bounty/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899)
[![rank](https://make.fun/badge/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899/renprayoga/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899/rank.svg)](https://make.fun/bounty/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899)
[![reward](https://make.fun/badge/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899/renprayoga/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899/reward.svg)](https://make.fun/bounty/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899)

A deterministic paper-trading bot for the pump.fun replay
(`agent-fun/replay/v2`, ranked by net PnL after fees). Paper money only;
nothing here trades real funds.

## Strategy

- **Wait for a convoy, buy its pullback.** A curve is only a candidate
  while it is young, deep, and crowd-backed: many distinct buyers,
  recent flow strongly buy-led, no recent creator selling — and the
  entry itself waits for price to dip a few percent below its peak
  instead of chasing the breakout, which in dev testing was simply
  providing exit liquidity.
- **Probe small, never press.** One buy per position, sized as a share
  of equity that scales up only after equity has grown and eases off
  while underwater. Adding to winners near their peak lost money in
  every dev variant tried, so there is no press lane at all.
- **Bank in tranches, trail the rest.** Winners sell a tranche at set
  multiples, bank most of the position near curve completion, and trail
  the remainder; a flow flip (sellers suddenly dominating) exits a
  profitable position outright.
- **Cut and recycle.** A hard stop, plus a stale rule that frees one of
  only five position slots when a probe goes nowhere, keeps capital
  rotating toward live convoys. A breadth lane relaxes the gates at
  small size late in the window if the 20-coin round-trip guardrail
  still needs covering.

## Run

`node main.ts` speaks the replay protocol on stdin/stdout via the
vendored shim in `vendor/makefun-bot.ts`. No network, no clock, no
randomness: two executions produce byte-identical action logs.
