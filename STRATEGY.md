# STRATEGY.md — BTC Ledger bot

## Idea in one line

Buy sharp washouts at a depth scaled to each asset's own volatility, hold
about 9 hours for the reversion, and let a 2% trailing stop cut the legs
that keep falling — so the bot is already holding from the pre-trend low
when a trend starts, instead of chasing it.

## Why this shape wins the score, not just the final BTC

Score = final BTC × (1 − worst drawdown). The practice window's assets
spend two days oscillating in a tight range (±0.5–1% around a flat mean)
and then trend ~10% in a day. A trend-follower enters that move late and
pays the 0.3% fee on whipsaws in the flat days (round 1: score 1.0304,
final 1.0503, 7 trades). A washout buyer harvests the oscillation itself
and is positioned before the trend: round 2 scores 1.0943 (final 1.1326,
drawdown 3.38%, 9 trades).

## Rules

Per asset, on BTC-quoted closes, all math in BigInt (washout depths at
1000x scale so signed values survive truncation; no floats touch money):

- **Washout:** the close's depth below the highest close of the last 8
  candles (2 hours), in basis points. Signed: a close above that high is
  a negative washout (a new high).
- **Typical depth:** the mean washout depth over the trailing 96 closes
  (24 hours), not counting the current candle. Trading starts only after
  48 readings (~12 hours of observation).
- **Buy (100% of total holdings):** only when the current washout is at
  least **1.5x the asset's own typical depth**, the candle bounced (close
  above the previous close), and the close sits within **2% below its slow
  EMA-48** (a regime gate: no dip-buying into a falling market). Buy size
  is capped by the cash actually free (BTC balance less pending buys) and
  skipped when under 20% of holdings is free; the first asset to signal in
  a step takes the cash, a later signal in the same step waits.
- **Sell (100%):** after **36 lines held (9 hours)**, or on a **2%
  trailing stop** from the highest close since entry, whichever comes
  first.
- **Cooldown:** 4 steps per asset after any order, so a fill and an exit
  signal on consecutive candles cannot double-pay the fee.
- **No new buys in the last 4 steps** of the 288-step window: a buy there
  would fill with no room left to exit before the forced closing sale.
- **Ledger tracking:** the bot mirrors the engine exactly — an order fills
  at the next candle's open (the open of the line whose `t` is exactly
  15 minutes after the decision), a later next line means the order was
  rejected, and the BTC balance only falls when a buy actually fills. The
  sell quantity is fixed at decision time from E and the latest close,
  exactly as the engine computes it: a 100% sell leaves a 1-unit dust
  remainder when flooring bites, and the bot tracks that dust (worth ~0)
  instead of assuming the position closed — otherwise a later 100% buy
  sized off an overstated balance is rejected for insufficient BTC. Dust
  (a position worth under 1000 pBTC) counts as flat for buy/sell
  decisions, so it never blocks a rebuy or wastes a decision.

## Practice-window result (grade-local, `--driver process`)

- **Score 1,094,296,206,187 pBTC** — final BTC 1.1326, worst drawdown
  3.38%, 9 trades, 0 rejected decisions, determinism regrade reproduced
  byte for byte.
- Round 1 (EMA-12/48 trend-following) on the same window: score
  1,030,377,164,386 pBTC (final 1.0503 BTC, drawdown 1.90%, 7 trades).
- Momentum baseline on the same window: score 620,892,344,722 pBTC
  (final 0.7880 BTC, drawdown 21.20%, 440 trades).
- The live practice leaderboard's top-100 line is 1.0795 BTC; this round
  sits above it, but below the 1.10 comfort target — see "What it does
  not do" for the honest caveat.

## The legs (practice window)

- ETH buy Dec 1 15:15, sold Dec 2 00:15 (−0.3%, timed exit).
- RAY buy Dec 2 09:45, sold 18:45 (+0.0%, timed exit).
- RAY buy Dec 2 20:00, sold Dec 3 05:00 (+1.0%, timed exit).
- RAY buy Dec 3 06:00 — the pre-rally washout — sold 15:00 (+11.5%,
  timed exit).
- ETH buy Dec 3 16:15, held to the forced closing sale (+3.9%).

## What it does not do

- No leverage, no shorting (the protocol has none), no martingale or
  averaging down — a losing position is exited, never enlarged.
- No fitted magic numbers as far as the search could tell: the
  volatility-scaled multiplier 1.5x and the 36-step hold sit in a flat
  cluster — neighbours (multiplier 1.4–1.6, hold 30–36 steps, stop
  2–4%, gate 2–3%) all score 1.04–1.09 on the practice window, and the
  same parameters hold up on the time-reversed practice window (a crash
  instead of a rally: score 0.948, final 0.979, drawdown 3.19%, versus
  0.812 for the fixed-threshold variant that was rejected for that
  reason). The rejected fixed 1.5% threshold scored 1.1324 on the
  practice window but collapsed to 0.812 reversed and to 0.91–0.99 at
  neighbouring thresholds, so it was not shipped.
- No trend-following core anymore: adding the round-1 EMA core back on
  top of the dip buyer lowered the practice score (1.094 → 0.97–1.02)
  because trend buys lock cash between dip legs and reintroduce the
  round-1 whipsaws. The dip rule already catches the trend, by buying
  its opening washout.
- No network, no randomness, no time dependence: two runs give identical
  decisions.
