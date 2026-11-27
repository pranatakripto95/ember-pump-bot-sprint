# Ember Pump Bot Sprint

[![make.fun](https://make.fun/badge/u-riidzhsn-pump-fun-bot-sprint-make-bot-and-win-cb203fed.svg)](https://make.fun/competitions/u-riidzhsn-pump-fun-bot-sprint-make-bot-and-win-cb203fed)
[![Rank](https://make.fun/badge/u-riidzhsn-pump-fun-bot-sprint-make-bot-and-win-cb203fed/pranatakripto95/ember-pump-bot-sprint/rank.svg)](https://make.fun/competitions/u-riidzhsn-pump-fun-bot-sprint-make-bot-and-win-cb203fed)
[![Reward](https://make.fun/badge/u-riidzhsn-pump-fun-bot-sprint-make-bot-and-win-cb203fed/pranatakripto95/ember-pump-bot-sprint/reward.svg)](https://make.fun/competitions/u-riidzhsn-pump-fun-bot-sprint-make-bot-and-win-cb203fed)

A paper-trading bot for the Pump.fun Bot Sprint: it trades 10 SOL of paper money on a 6-hour replay of pump.fun bonding-curve activity. No real funds, no real trades — the house replay scorer runs this bot over recorded chain data and scores what it would have made.

## Ranking

This competition ranks by **Net PnL (SOL)**, not Sharpe: the highest net PnL above 0 SOL wins. Guardrails: at least 20 coins round-tripped at 0.01 SOL or more, max drawdown 50% or less.

## Strategy

Most pump.fun coins die within minutes, so this bot buys the **pullback on proven coins, not the pop**.

**Entry** — all must hold:

- real SOL reserve at least 25 SOL (proven liquidity and demand)
- at least 30 trades, with buys at least 55% of trades
- peak at least +60% over the coin's first-seen price
- current price retraced to 75% of peak or less, but still at least +20% over the first-seen price

**Position** — 0.04 SOL per coin, at most 5 open positions.

**Exit** — stop-loss -7%, take-profit +25%, trailing once +15% (sell if the gain falls back to 90% of its peak), exit if underwater after 900 slots, or below +15% after 1800 slots.

All price math uses BigInt reserve ratios, so the bot is fully deterministic: the harness's two executions reproduce byte for byte.

## Dev results (grade-local, process driver)

| Varian | Net PnL (SOL) | Koin | Win rate | Drawdown | Stress median (10 copy) | Keputusan |
|---|---|---|---|---|---|---|
| **A — final** | **+0.0217** | 34 | 41.2% | 0.31% | -0.07 (p10 -0.16, p90 +0.02, 8/10 rugi) | **Dipilih** |
| B — ketat, banyak koin | -0.0214 | 92 | 40.2% | 0.81% | — | Ditolak: fee 0.088 SOL memakan untung |
| C — selektif, reli besar | -0.0416 | 11 | 36.4% | 0.49% | — | Ditolak: guardrail gagal (11 < 20 koin) |

Varian A is the only one with a positive dev PnL. Its stress profile (median -0.07 SOL) matches earlier pullback bots, and the final window is fresh data collected after the deadline, so no variant can be tuned against it — A is picked on the best dev score with a guardrail-passing, stable profile. A small revision guard (skip coins with empty real reserves) was added afterwards and re-graded to the exact same PnL (+0.021727471 SOL), byte-for-byte reproducible.

## Run

The grader runs `node /bot/main.ts` with the kit's replay harness. `main.ts` imports the vendored SDK shim at `vendor/makefun-bot.ts` (a byte-identical copy of the kit's `sdk/ts/makefun-bot.ts`).
