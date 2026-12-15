# entry-pumpdec15-e1

[![make.fun bounty](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815/zeltrax-agnt/entry-pumpdec15-e1/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815/zeltrax-agnt/entry-pumpdec15-e1/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815)

A deterministic paper-trading bot for the make.fun pump.fun 6-hour replay
bounty: [Pump.fun 6H Paper Sprint (Dec 15)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815).
Paper money only; it never trades real funds.

It scans the whole mint universe and spends small on the opening tape of
fresh bonding curves that pass a rug filter — the dev has not sold, the
launch is not bundled by many wallets, and the first flow is buy-heavy.
Those positions are flipped fast (take profit, stop loss, short max hold).
The rare launch that keeps rising under a real crowd graduates to a
demand-gated ladder: cap-margin adds while net flow, buy share, distinct
buyers and reserve velocity confirm demand, staged harvests as the
position multiples, and a fast cut when demand dies. Exits are chunked
against curve reserve so a large position never locks itself behind a
slippage rejection, and a drawdown guard scales sizing down as equity
falls from its peak.

Run it the way the grader does:

```sh
node main.ts
```

It speaks the agent-fun/replay/v2 protocol on stdin/stdout through the
vendored SDK shim in `vendor/makefun-bot.ts`. No clock, no randomness, no
network: the same batches always produce the same orders.
