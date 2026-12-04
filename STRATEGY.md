# STRATEGY.md — BTC Ledger bot

## Idea in one line

Ride confirmed uptrends in ETH, SOL and RAY (quoted in BTC) with a slow
enough trend filter that the 0.3% fee per trade never churns the account,
and cut every position the moment the trend breaks or the price slips 4%
off its peak, so the score's drawdown multiplier stays near 1.

## Why this shape wins the score, not just the final BTC

Score = final BTC × (1 − worst drawdown). Two facts drive every choice:

1. **Fees dominate.** The momentum baseline trades 440 times on the practice
   window and pays ~23% of the starting 1 BTC in fees, finishing at 0.788
   BTC. A strategy that trades rarely keeps almost everything it earns.
   This bot made 7 trades on the practice window.
2. **Drawdown is charged even on recovered dips.** Holding a position
   through a 4% dip costs 4% of score even if the price fully recovers.
   So exits must be prompt, and entries must not buy marginal chop.

## Rules

Per asset, on BTC-quoted closes, all math in BigInt (EMAs at 10^6 fixed
point; no floats touch money):

- **Trend:** fast EMA-12 vs slow EMA-48 of closes.
- **Buy (40% of total holdings):** only on a bullish cross where the fast
  EMA clears the slow EMA by **more than 0.5%**, and the close itself is
  above the slow EMA. The 0.5% band is the whole point: a plain EMA cross
  whipsaws on flat markets (in backtests the band alone lifted a downtrend
  stress test from 0.91 to 0.98 and cut trades from 20 to 5). Buy size is
  capped by the cash actually free (BTC balance less pending buys) and
  skipped when under 20% of holdings is free, so the third asset's entry
  never gets rejected for insufficient BTC.
- **Sell (100%):** on a bearish cross back under the 0.5% band, **or** on a
  trailing stop — close 4% or more below the highest close since entry.
- **Cooldown:** 4 steps per asset after any order, so a fill and an exit
  signal on consecutive candles cannot double-pay the fee.
- **No new buys in the last 4 steps** of the 288-step window: a buy there
  would fill with no room left to exit before the forced closing sale.
- **Ledger tracking:** the bot mirrors the engine exactly — an order fills
  at the next candle's open (the open of the line whose `t` is exactly
  15 minutes after the decision), a later next line means the order was
  rejected, and the BTC balance only falls when a buy actually fills.

## Practice-window result (grade-local, `--driver process`)

- **Score 1,030,377,164,386 pBTC** — final BTC 1.0503, worst drawdown 1.90%,
  7 trades, 0 rejected decisions, determinism regrade reproduced byte for byte.
- Momentum baseline on the same window: score 620,892,344,722 pBTC
  (final 0.7880 BTC, drawdown 21.20%, 440 trades).

## What it does not do

- No leverage, no shorting (the protocol has none), no martingale or
  averaging down — a losing position is exited, never enlarged.
- No fitted magic numbers: EMA-12/48, the 0.5% band, the 4% stop and the
  4-step cooldown sit in a flat cluster — neighbouring parameter choices
  (EMA-12/60, EMA-12/72, EMA-20/40, band 0.3–0.8%) all score within ~0.3%
  of each other on the practice window, and the band also protects the
  reversed (downtrend) window, so the result does not depend on one
  threshold being exactly right.
- No network, no randomness, no time dependence: two runs give identical
  decisions.
