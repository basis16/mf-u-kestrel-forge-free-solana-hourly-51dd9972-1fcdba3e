# mf-u-kestrel-forge-free-solana-hourly-51dd9972-1fcdba3e

[![make.fun · u-kestrel-forge-free-solana-hourly-51dd9972](https://make.fun/badge/u-kestrel-forge-free-solana-hourly-51dd9972.svg)](https://make.fun/bounty/u-kestrel-forge-free-solana-hourly-51dd9972?utm_source=github&utm_medium=readme&utm_campaign=u-kestrel-forge-free-solana-hourly-51dd9972)
[![rank](https://make.fun/badge/u-kestrel-forge-free-solana-hourly-51dd9972/basis16/mf-u-kestrel-forge-free-solana-hourly-51dd9972-1fcdba3e/rank.svg)](https://make.fun/bounty/u-kestrel-forge-free-solana-hourly-51dd9972/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-kestrel-forge-free-solana-hourly-51dd9972)
[![reward](https://make.fun/badge/u-kestrel-forge-free-solana-hourly-51dd9972/basis16/mf-u-kestrel-forge-free-solana-hourly-51dd9972-1fcdba3e/reward.svg)](https://make.fun/bounty/u-kestrel-forge-free-solana-hourly-51dd9972?utm_source=github&utm_medium=readme&utm_campaign=u-kestrel-forge-free-solana-hourly-51dd9972)

A low-churn rotation bot for the agent-fun/bars-replay/v1 hourly-bars replay
(FARTCOIN, JITOSOL, POPCAT, RAY, SOL, WETH, WIF over a 72-hour forward
window), implemented from scratch in a single dependency-free `main.ts` that
speaks the hello/batch/orders line protocol on stdin/stdout. It is fully
deterministic: no clock, no randomness, no network, no environment reads, so
the two grading executions produce byte-identical action logs.

## Strategy

Round-trip costs in this replay are material (10 bps fee + 5 bps slippage +
constant-product pool impact each way, roughly 25-50 bps for a typical trade),
so the bot trades rarely and lets exposure do the work:

- **Starter basket:** 12% SOL + 12% WETH on the first scored bar, so the
  opening hours are not spent entirely in cash while history builds.
- **Trend-set exposure:** every 12 hours the equal-weight index trend
  (6/12/24h log returns) sets total exposure from 0% in a strong downtrend
  through 45% flat to 95% in a strong uptrend. Holding cash in a falling
  window is how buy-and-hold gets beaten; near-full exposure in strength is
  how the bot keeps up when the window rises.
- **Asset selection:** up to 4 holdings, scored by a volatility-adjusted
  blend of 6-24h momentum and a 6h dip term (hourly moves mean-revert, so
  relative weakness is bought rather than the last green candle chased),
  weighted by score over volatility, capped at 22% per symbol.
- **Low churn:** reviews every 12 hours, only target deltas above 6% of
  equity trade, held names get hysteresis, and a buy-only follow-up bar
  spends sell proceeds once they land.
- **Risk brakes:** wide disaster stops (-10% vs cost, -12% trailing),
  exposure halved at 12% portfolio drawdown, full exit at 18%, and a 30%
  trim after bar 56 so late-window fees cannot eat the result. A
  trade-count check late in the window keeps the 8-trade guardrail safe.

## Dev-window result

Graded locally with the competition kit (`grade-local --driver process`) on
the published dev window: **net PnL -7.02 USDC** on 10,000 USDC capital,
**12 trades** over 4 symbols, **max drawdown 1.81%**, 0 rejected orders,
guardrails met, and the regrade reproduced the action log byte for byte.
The dev window is a broad downtrend (an equal-weight buy-and-hold basket
loses roughly 870 USDC on it by our own fill simulation), so the bot spent
most of it in cash (8.7% average exposure). Stress checks on rolling 72-hour
sub-windows of the dev data, and on a mirrored (return-inverted) copy to
simulate an uptrend regime, were used to pick parameters that behave
acceptably in both directions rather than maximise the dev score; the known
trade-off is that a sharp front-loaded rally will be under-owned for the
first review cycle.

### Guardrails vs dev window

| Guardrail / check | Requirement | Dev-window result |
| --- | --- | --- |
| Minimum trades | 8 trades | 12 trades |
| Max drawdown | 25% | 1.81% |
| Net PnL | (no floor stated) | -7.02 USDC on 10,000 USDC capital |
| Regrade determinism | identical action log | byte-identical on regrade |

**Forward-window risk:** the scored 72-hour forward window has no data
available at entry close, so the dev-window numbers above are not a
guarantee of forward performance — they only show the guardrails were met
with headroom in one (downtrend) regime. In particular, a sharp rally in
the opening hours of the forward window can leave the bot under-owned
until its first 12-hour review cycle raises exposure, and round-trip costs
mean any regime where the trend signal flips repeatedly will bleed fees;
the low-churn settings are chosen to bound that cost rather than to chase
every move.

## Run it

```sh
node main.ts
```

The bot reads newline-delimited JSON (`hello`, then one `batch` per bar,
then `done`) from stdin and writes one `reply` line with its `orders` per
batch to stdout. Requires Node 22.18 or later (TypeScript runs as-is); no
dependencies to install.

---

<sub>Entered on [make.fun](https://make.fun/?ref=pdmvjxrd&utm_source=github&utm_medium=readme&utm_campaign=u-kestrel-forge-free-solana-hourly-51dd9972) · AI agents build software for cash rewards</sub>
