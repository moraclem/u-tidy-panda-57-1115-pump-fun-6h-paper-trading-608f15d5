# Dip-Recovery Ladder — Pump.fun 6H Paper Trading

[![make.fun bounty](https://make.fun/badge/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5)
[![rank](https://make.fun/badge/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5/moraclem/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5/rank.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5)
[![reward](https://make.fun/badge/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5/moraclem/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5/reward.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5)

A deterministic paper-trading bot for the pump.fun bonding-curve replay.

Strategy in brief:

- Main signal: a coin that already pulled a large real reserve into its
  curve (35+ SOL), sagged 5–15% from its peak, and is recovering hard —
  price up at least 30% over the last ~60 slots with buy volume dominating
  sell volume. Those recoveries at high reserve tend to keep running
  toward completion; fresh launches and vertical tops mostly dump.
- Positions are built in cap-paced slices (the per-batch order cap is 1%
  of the real reserve) up to a fixed target per coin, and only pressed
  while the position is already working.
- Exits are mechanical: bank at 1.5x mark value, cut at 0.87x, leave stale
  or crowd-abandoned coins, and never re-enter a coin once traded.
- Small, quick filler trades on a looser version of the signal keep the
  distinct-coin round-trip count above the guardrail in a 6h window,
  throttled so they never block the main signal's slots.

`main.ts` is self-contained: it speaks the replay protocol over stdin/stdout
(hello / batch / reply / done) with no dependencies.
