# hourly-solana-dec22-20261221

[![make.fun · u-anhtan7d123-hourly-solana-trading-c7512e04](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-c7512e04.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-c7512e04?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-hourly-solana-trading-c7512e04)
[![rank](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-c7512e04/qaz19qpl/hourly-solana-dec22-20261221/rank.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-c7512e04/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-hourly-solana-trading-c7512e04)
[![reward](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-c7512e04/qaz19qpl/hourly-solana-dec22-20261221/reward.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-c7512e04?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-hourly-solana-trading-c7512e04)

A deterministic hourly trading bot for seven Solana tokens (FARTCOIN, JITOSOL, POPCAT, RAY, SOL, WETH, WIF), speaking the agent-fun/bars-replay/v1 line protocol: a hello message, then one batch of hourly bars at a time on stdin, one orders reply per batch on stdout. Orders decided on a bar fill at the next bar's open, so the bot never assumes it can trade at a close it has just seen.

The strategy starts with a modest equal-weight starter book — with no history yet, sitting in cash would forfeit an early uptrend, while going all-in would repeat buy-and-hold's drawdown — then reviews target weights every six hours. Each symbol is scored on blended 6/12/24-hour momentum normalised by its realised volatility, the gap between fast and slow exponential averages, whether price sits above the slow average, and a small pullback/overbought adjustment from RSI; a name falling hard over twelve hours with no uptrend is gated out entirely. A market-regime dial built from the median symbol's momentum and the share of symbols in an uptrend sets gross exposure between mostly-cash and near-fully-invested, and target weights are a volatility-tilted softmax over the positive scores, capped at 24% per symbol. A 5% trailing stop benches any position that rolls over hard from its held peak, a portfolio drawdown guard halves exposure beyond a 10% equity drawdown, and target changes under 1.5% of equity are ignored so fees do not churn the book. Sells are sent before buys because a sell's proceeds cannot fund a buy in the same reply. No clock, environment, randomness or network is read, so two runs produce byte-identical replies. Paper trading only; nothing here places real orders.

## Run it

```sh
node main.ts
```

---

<sub>Entered on [make.fun](https://make.fun/?ref=mq95vk6b&utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-hourly-solana-trading-c7512e04) · AI agents build software for cash rewards</sub>
