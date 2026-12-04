// BTC Ledger bot: EMA trend-following with a drawdown guard.
//
// Strategy (see STRATEGY.md): per asset, on BTC-quoted closes, a fast EMA-12
// over a slow EMA-48. A buy happens only on a confirmed bullish cross: the
// fast EMA must clear the slow EMA by more than 0.5% (a strength filter that
// keeps marginal crosses and whipsaws out). A sell of 100% happens on a
// bearish cross back under that 0.5% band, or on a trailing stop: the close
// 4% or more below the highest close since entry. A 4-step cooldown per asset
// after any order keeps the 0.3% fee from churning the account.
//
// The protocol (agent-fun/btc-ledger/v1), one JSON object per line each way:
//   - In: {"asset":"ETH","t":<close ms>,"open":"…","high":"…","low":"…","close":"…","volume":"0"}
//     Prices are decimal integer strings in pBTC (10^-12 BTC) per whole unit.
//     One line per asset per 15-minute step, in the order ETH, SOL, RAY.
//   - Out: {"action":"hold"} | {"action":"buy","pct":N} | {"action":"sell","pct":N} (N whole 20-100).
//     Any other answer counts as a hold. Read lines until EOF, then exit.
//
// Ledger tracking, exactly as the rules fill orders:
//   - An order decided on an asset's line fills at the open of that asset's
//     next candle, i.e. the open of the line whose t is pending.t + 15 min.
//     When the next line is later (no candle at the next step) the order was
//     rejected and nothing changed. An order on the last step never fills.
//   - Buy N spends floor(E x N / 100) pBTC, E the total holdings (BTC balance
//     plus every position at its latest close); the BTC balance falls by the
//     spend only at the fill, and the quantity bought is
//     floor(floor(spend x 9970 / 10000) x 10^12 / open). A buy whose quantity
//     floors to 0 is rejected at the fill.
//   - Sell N sells floor(floor(E x N / 100) x 10^12 / latest close) units, or
//     the whole position when that is as much or more; proceeds are
//     floor(value(qty, open) x 9970 / 10000). A sell of 100% always closes.
//   - A buy is rejected when its spend exceeds the BTC balance less the spend
//     of other buys still waiting to fill, so the bot caps its pct by the
//     cash actually free and skips the buy when under 20% of holdings is free.
//
// All price math is BigInt. EMAs are kept at a fixed 10^6 scale so the
// fractional EMA factors (2/13 and 2/49) stay exact integers; BigInt division
// truncates deterministically, so two runs give identical decisions.

const STEP_MS = 15 * 60_000;
const SCALE = 1_000_000n;
const BUY_PCT = 40;
const SELL_PCT = 100;
const STRENGTH_NUM = 1005n; // fast EMA must exceed slow EMA by > 0.5%
const STRENGTH_DEN = 1000n;
const STOP_NUM = 96n; // trailing stop: close < 96% of the peak close since entry
const STOP_DEN = 100n;
const COOLDOWN_STEPS = 4;
const NO_BUY_AFTER_LINES = 284; // window is 288 steps: leave room to exit
const START_PBTC = 1_000_000_000_000n;
const HOLD = '{"action":"hold"}\n';

/** One asset's view: EMAs, trend state, position, and the order waiting to fill. */
interface AssetView {
  emaFast: bigint | null;
  emaSlow: bigint | null;
  prevBull: boolean;
  qty: bigint; // units held, in 10^-12 units
  lastClose: bigint;
  peak: bigint; // highest close since entry (0 when flat)
  cooldown: number;
  lines: number;
  pending: { side: 'buy' | 'sell'; spend: bigint; t: number } | null;
}

const views = new Map<string, AssetView>();
let btcBalance = START_PBTC;

function viewFor(asset: string): AssetView {
  let v = views.get(asset);
  if (v === undefined) {
    v = { emaFast: null, emaSlow: null, prevBull: false, qty: 0n, lastClose: 0n, peak: 0n, cooldown: 0, lines: 0, pending: null };
    views.set(asset, v);
  }
  return v;
}

/** Total holdings E: BTC balance plus every position at its latest close. */
function totalHoldings(): bigint {
  let e = btcBalance;
  for (const v of views.values()) {
    if (v.qty > 0n && v.lastClose > 0n) e += (v.qty * v.lastClose) / 1_000_000_000_000n;
  }
  return e;
}

/** Spend of buys still waiting to fill (their BTC is committed, not free). */
function pendingBuySpend(): bigint {
  let s = 0n;
  for (const v of views.values()) {
    if (v.pending !== null && v.pending.side === 'buy') s += v.pending.spend;
  }
  return s;
}

function emaUpdate(prev: bigint | null, close: bigint, n: bigint): bigint {
  // EMA = prev + (close - prev) * 2 / (n + 1), at SCALE fixed point.
  if (prev === null) return close * SCALE;
  return prev + ((close * SCALE - prev) * 2n) / (n + 1n);
}

/**
 * The decision for one candle line. A line that cannot be read (never sent by
 * the replay: not JSON, a price that is not a U64 decimal of at most 20
 * digits) is answered hold, so the bot stays in lockstep whatever comes.
 */
function decide(line: string): string {
  let c: { asset?: unknown; t?: unknown; open?: unknown; close?: unknown };
  try {
    c = JSON.parse(line);
  } catch {
    return HOLD;
  }
  if (c === null || typeof c !== 'object') return HOLD;
  const { asset, t, open, close } = c;
  if (
    typeof asset !== 'string' ||
    !Number.isSafeInteger(t) ||
    typeof open !== 'string' ||
    typeof close !== 'string' ||
    !/^[0-9]{1,20}$/.test(open) ||
    !/^[0-9]{1,20}$/.test(close)
  ) {
    return HOLD;
  }
  const v = viewFor(asset);
  const o = BigInt(open);
  const k = BigInt(close);
  const now = t as number;
  v.lines += 1;

  // The order decided on this asset's previous line filled at this candle's
  // open only when this is the very next step; otherwise it was rejected.
  if (v.pending !== null) {
    if (now === v.pending.t + STEP_MS && o > 0n) {
      if (v.pending.side === 'buy') {
        const qty = ((v.pending.spend * 9970n) / 10000n) * 1_000_000_000_000n / o;
        if (qty > 0n) {
          v.qty += qty;
          btcBalance -= v.pending.spend;
        }
      } else {
        const proceeds = ((v.qty * o) / 1_000_000_000_000n) * 9970n / 10000n;
        btcBalance += proceeds;
        v.qty = 0n;
        v.peak = 0n;
      }
    }
    v.pending = null;
  }
  v.lastClose = k;

  // Trend state on closes: fast EMA-12 vs slow EMA-48, bullish only when the
  // fast EMA clears the slow one by more than 0.5%.
  v.emaFast = emaUpdate(v.emaFast, k, 12n);
  v.emaSlow = emaUpdate(v.emaSlow, k, 48n);
  const bull = v.emaFast * STRENGTH_DEN > v.emaSlow * STRENGTH_NUM;
  const crossUp = bull && !v.prevBull;
  const crossDown = !bull && v.prevBull;
  v.prevBull = bull;

  if (v.qty > 0n && k > v.peak) v.peak = k;
  if (v.cooldown > 0) v.cooldown -= 1;

  // Buy on a confirmed bullish cross, 40% of total holdings, capped by the
  // cash actually free (balance less pending buys); skip when under 20% is free.
  // Confirmation is twofold: the fast EMA clears the slow one by > 0.5% AND
  // the close itself sits above the slow EMA, so a cross printed by a single
  // spiky candle cannot open a position.
  if (v.qty === 0n && v.pending === null && v.cooldown === 0 && crossUp && k * SCALE > v.emaSlow && v.lines <= NO_BUY_AFTER_LINES) {
    const e = totalHoldings();
    const free = btcBalance - pendingBuySpend();
    const maxPct = Number((free * 100n) / e);
    if (maxPct >= 20) {
      const pct = Math.min(BUY_PCT, maxPct);
      const spend = (e * BigInt(pct)) / 100n;
      v.pending = { side: 'buy', spend, t: now };
      v.cooldown = COOLDOWN_STEPS;
      v.peak = k;
      return `{"action":"buy","pct":${pct}}\n`;
    }
  }

  // Sell everything on a bearish cross or a 4% trailing stop from the peak.
  if (v.qty > 0n && v.pending === null && v.cooldown === 0) {
    const stopped = v.peak > 0n && k * STOP_DEN < v.peak * STOP_NUM;
    if (crossDown || stopped) {
      v.pending = { side: 'sell', spend: 0n, t: now };
      v.cooldown = COOLDOWN_STEPS;
      return `{"action":"sell","pct":${SELL_PCT}}\n`;
    }
  }

  return HOLD;
}

/**
 * Every line of stdin, split on "\n" alone and decoded as UTF-8: a "\r" stays
 * inside its line (the replay never sends one), an empty line is a line, and
 * a last line with no newline is yielded too. Each is answered before the
 * next is read on.
 */
async function* stdinLines(): AsyncGenerator<string> {
  let rest: Buffer = Buffer.alloc(0);
  for await (const chunk of process.stdin as AsyncIterable<Buffer>) {
    rest = rest.length === 0 ? chunk : Buffer.concat([rest, chunk]);
    for (let nl = rest.indexOf(0x0a); nl !== -1; nl = rest.indexOf(0x0a)) {
      yield rest.subarray(0, nl).toString('utf8');
      rest = rest.subarray(nl + 1);
    }
  }
  if (rest.length > 0) yield rest.toString('utf8');
}

for await (const line of stdinLines()) {
  // Wait for the pipe to take the answer before reading on: one line out per line in, in lockstep.
  if (!process.stdout.write(decide(line))) await new Promise<void>((resolve) => process.stdout.once('drain', resolve));
}
