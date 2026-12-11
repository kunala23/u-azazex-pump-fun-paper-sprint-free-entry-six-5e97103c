# Pump.fun Paper Sprint bot

[![make.fun bounty](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c.svg)](https://make.fun/c/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)
[![rank](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/kunala23/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/rank.svg)](https://make.fun/c/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)
[![reward](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/kunala23/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/reward.svg)](https://make.fun/c/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)

A deterministic paper-trading bot for the make.fun pump.fun replay
harness (`agent-fun/replay/v2`, NDJSON on stdin/stdout). No real funds
move: it trades simulated SOL against recorded chain data.

Strategy: buy young bonding curves (<2000 slots) showing broad,
committed demand — real reserves >= 1.3 SOL, price 1.15x-2.5x the
first print, still rising over the last ~150 slots, within 10% of
the peak, at least 4 distinct recent buyers, recent buy volume at
least 1.5x sell volume, no buyer over 60% of recent buy volume, and
the creator has not sold. One entry per coin. Minimum size on small
curves, up to the 1% order cap on larger ones. Mechanical exits:
+15% take profit, -8% stop loss, trailing stop armed at +8% firing
on a 4% drop, stagnation exit, 500-slot time stop.

Entrypoint: `main.ts` (Node 22, no dependencies).
