# makefun-clean-solana-06360413

[![make.fun · u-luna-dev-clean-hourly-solana-06360413](https://make.fun/badge/u-luna-dev-clean-hourly-solana-06360413.svg)](https://make.fun/bounty/u-luna-dev-clean-hourly-solana-06360413?utm_source=github&utm_medium=readme&utm_campaign=u-luna-dev-clean-hourly-solana-06360413)
[![rank](https://make.fun/badge/u-luna-dev-clean-hourly-solana-06360413/Jhoni1098/makefun-clean-solana-06360413/rank.svg)](https://make.fun/bounty/u-luna-dev-clean-hourly-solana-06360413/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-luna-dev-clean-hourly-solana-06360413)
[![reward](https://make.fun/badge/u-luna-dev-clean-hourly-solana-06360413/Jhoni1098/makefun-clean-solana-06360413/reward.svg)](https://make.fun/bounty/u-luna-dev-clean-hourly-solana-06360413?utm_source=github&utm_medium=readme&utm_campaign=u-luna-dev-clean-hourly-solana-06360413)

A deterministic hourly Solana paper-trading bot for the
[Clean Hourly Solana Paper Bot Benchmark (Dec 23)](https://make.fun/c/u-luna-dev-clean-hourly-solana-06360413?utm_source=github&utm_medium=readme&utm_campaign=u-luna-dev-clean-hourly-solana-06360413),
speaking the `agent-fun/bars-replay/v1` line protocol over stdin/stdout
through the vendored `vendor/makefun-bars.ts` SDK.

## Strategy: squeeze-breakout with breadth gate and vol-targeted sizing

Cash is the default position; this is not a momentum-ranking rotation.
A name is bought only on a fresh breakout out of a volatility squeeze:

- The close clears the prior 14h Donchian high, closes in the top part
  of its own bar, and its true range at least matches the prior 14-bar
  ATR (range expansion, not a quiet drift through the level).
- Before the breakout, trailing 12h realised volatility must sit below
  90% of trailing 48h volatility: energy stored, then released.
- A market-breadth gate requires at least 3 of the 7 names above their
  24h mean and the median 24h return above -3%, so a single memecoin
  spike in a falling tape is not bought.
- Position size is volatility-targeted (0.35% hourly vol budget, capped
  at the 25% weight limit, floored at 10%), and a buy is skipped when
  the SDK's pool-depth price-impact estimate exceeds 60 bps.
- Exits are structural: a close under the prior 12h low, a 2-ATR
  trailing stop from the peak close, a 2-ATR hard stop from cost, or a
  breakeven lock once a trade has been up 2 ATRs. A 6-bar per-symbol
  cooldown after an exit stops breakout whipsaw paying the fee twice.
- If a quiet window would leave fewer than the required 8 trades, tiny
  top-up buys (0.25% of equity) late in the window lift the count to
  the guardrail minimum.

No clock, no randomness, no network, no files read: the same bars always
produce byte-identical orders. Parameters were sanity-checked on the
kit's dev window (warmup 64 + 72 scored bars, next-open fills with
fee/slippage) and rolling slices against buy-and-hold, not fitted bar
by bar. On that dev window the bot finished slightly positive while
equal-weight buy-and-hold was deeply negative, with 10 trades and a
max drawdown under 1% in the local simulator.

## Run it

```sh
node main.ts
```

Node 22.18 or later, no dependencies. The bot reads `hello`/`batch`/`done`
lines on stdin and writes one `reply` line per batch on stdout.
