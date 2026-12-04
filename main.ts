// BTC Ledger bot: volatility-scaled deep-dip buyer with a timed exit.
//
// Strategy (see STRATEGY.md): per asset, on BTC-quoted closes, a "washout"
// is a close that sits far below the highest close of the last 8 candles
// (2 hours). What counts as far is scaled to the asset itself: the mean
// washout depth over the trailing 96 closes (24 hours). A buy happens only
// when the current washout is at least 1.5x that asset's own typical depth,
// the candle bounced (close above the previous close), and the close is
// within 2% below its slow EMA-48 (a regime gate: no dip-buying into a
// falling market). The buy takes 100% of total holdings. A position is sold
// after 36 lines held (9 hours) or on a 2% trailing stop from the highest
// close since entry, whichever comes first. A 4-step cooldown per asset
// after any order keeps the 0.3% fee from churning the account.
//
// Why this shape: the practice window's assets spend most of their time
// oscillating in a tight range and then trend hard for a day. A dip buy
// harvests the oscillation (buy the washout, sell the reversion 9 hours
// later) and, when a trend starts, it is already holding from the
// pre-trend low instead of chasing the move. The volatility scaling is the
// whole point: RAY's routine washout is ~1.5%, ETH's ~0.6%, so one fixed
// threshold would either never fire on ETH or fire on noise on RAY.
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
// All price math is BigInt. The EMA-48 is kept at a fixed 10^6 scale so the
// fractional EMA factor (2/49) stays an exact integer; BigInt division
// truncates deterministically, so two runs give identical decisions.

const STEP_MS = 15 * 60_000;
const SCALE = 1_000_000n;
const BUY_PCT = 100; // a dip buy takes all of total holdings (capped by free cash)
const SELL_PCT = 100;
const DIP_N = 8; // washout window: highest close of the last 8 candles (2 hours)
const TYP_W = 96; // trailing window for the asset's own typical washout depth
const MIN_HIST = 48; // need this many past washout readings before trading
const MULT_NUM = 3n; // buy when the washout is at least 1.5x the typical depth
const MULT_DEN = 2n;
const GATE_NUM = 98n; // regime gate: close within 2% below the slow EMA-48
const GATE_DEN = 100n;
const STOP_NUM = 98n; // trailing stop: close < 98% of the peak close since entry
const STOP_DEN = 100n;
const HOLD_STEPS = 36; // timed exit: sell after 36 lines held (9 hours)
const DUST_VALUE_PBTC = 1000n; // a position worth less than this is dust: a
// 100% sell leaves a 1-unit remainder when flooring bites (the engine sells
// floor(E x 10^12 / latest close) units, which is usually the position
// minus one unit), worth ~0. Treat dust as flat for buy/sell decisions so
// it never blocks a rebuy or wastes a decision; its value stays in the
// ledger, so the balance tracking stays exact.
const COOLDOWN_STEPS = 4;
const NO_BUY_AFTER_LINES = 284; // window is 288 steps: leave room to exit
const START_PBTC = 1_000_000_000_000n;
const HOLD = '{"action":"hold"}\n';

/** One asset's view: washout history, EMA-48 gate, position, and the order waiting to fill. */
interface AssetView {
  emaSlow: bigint | null;
  closes: bigint[]; // last DIP_N closes before the current line (for the washout max)
  dips: bigint[]; // washout depth in basis points, one per line (0 while < DIP_N closes)
  prevClose: bigint;
  qty: bigint; // units held, in 10^-12 units
  lastClose: bigint;
  peak: bigint; // highest close since entry (0 when flat)
  holdSteps: number; // lines held since the buy filled
  cooldown: number;
  lines: number;
  pending: { side: 'buy' | 'sell'; spend: bigint; qty: bigint; t: number } | null;
}

const views = new Map<string, AssetView>();
let btcBalance = START_PBTC;

function viewFor(asset: string): AssetView {
  let v = views.get(asset);
  if (v === undefined) {
    v = { emaSlow: null, closes: [], dips: [], prevClose: 0n, qty: 0n, lastClose: 0n, peak: 0n, holdSteps: 0, cooldown: 0, lines: 0, pending: null };
    views.set(asset, v);
  }
  return v;
}

/** Whether an asset's position is only the 1-unit dust a 100% sell leaves. */
function isDust(v: AssetView): boolean {
  return v.qty > 0n && v.lastClose > 0n && (v.qty * v.lastClose) / 1_000_000_000_000n < DUST_VALUE_PBTC;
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
          v.holdSteps = 0;
        }
      } else {
        // Sell the quantity fixed at decision time: the engine sells
        // floor(floor(E x pct / 100) x 10^12 / latest close) units, or the
        // whole position when that is as much or more, so a sell of 100%
        // can leave a 1-unit dust remainder when flooring bites. Track it
        // exactly instead of assuming the position closes: the dust is
        // worth ~0, but the balance it represents is real, and a later
        // 100% buy sized off an overstated balance is rejected.
        const qty = v.pending.qty > v.qty ? v.qty : v.pending.qty;
        if (qty > 0n) {
          const proceeds = ((qty * o) / 1_000_000_000_000n) * 9970n / 10000n;
          btcBalance += proceeds;
          v.qty -= qty;
        }
        if (v.qty === 0n) {
          v.peak = 0n;
          v.holdSteps = 0;
        }
      }
    }
    v.pending = null;
  }
  v.lastClose = k;

  // Washout depth now, in milli-basis-points against the highest close of
  // the last DIP_N closes (0 while fewer than DIP_N closes are known).
  // Signed: a close above that high is a negative washout (a new high), and
  // those negatives belong in the trailing typical below, so the scale is
  // kept at 1000x to survive BigInt truncation on small moves.
  let max8 = 0n;
  if (v.closes.length >= DIP_N) {
    max8 = v.closes[0];
    for (const x of v.closes) if (x > max8) max8 = x;
  }
  const dipBp = max8 > 0n ? ((max8 - k) * 10000000n) / max8 : 0n;

  // The asset's own typical washout: the mean of the trailing TYP_W washout
  // readings, not counting the current one. A buy needs at least MIN_HIST
  // readings behind it, so the first ~12 hours only observe.
  const trail = v.dips.slice(-TYP_W);
  let typSum = 0n;
  for (const d of trail) typSum += d;
  const deepEnough = trail.length >= MIN_HIST && typSum > 0n && dipBp * MULT_DEN * BigInt(trail.length) >= typSum * MULT_NUM;

  v.dips.push(dipBp);
  v.closes.push(k);
  if (v.closes.length > DIP_N) v.closes.shift();
  const bounced = v.prevClose > 0n && k > v.prevClose;
  v.prevClose = k;

  // Regime gate on the slow EMA-48: no dip-buying while the close sits more
  // than 2% below it (a falling market), so washouts on the way down are
  // not caught.
  v.emaSlow = emaUpdate(v.emaSlow, k, 48n);
  const gateOk = k * SCALE * GATE_DEN >= v.emaSlow * GATE_NUM;

  if (v.qty > 0n) {
    if (k > v.peak) v.peak = k;
    v.holdSteps += 1;
  }
  if (v.cooldown > 0) v.cooldown -= 1;

  // Buy the washout: 100% of total holdings, capped by the cash actually
  // free (balance less pending buys); skip when under 20% is free. The
  // first asset to signal in a step takes the cash; a later asset's signal
  // in the same step then finds nothing free and waits for the next washout.
  // Dust (see DUST_VALUE_PBTC) counts as flat: a new buy adds to it.
  if ((v.qty === 0n || isDust(v)) && v.pending === null && v.cooldown === 0 && deepEnough && bounced && gateOk && v.lines <= NO_BUY_AFTER_LINES) {
    const e = totalHoldings();
    const free = btcBalance - pendingBuySpend();
    const maxPct = Number((free * 100n) / e);
    if (maxPct >= 20) {
      const pct = Math.min(BUY_PCT, maxPct);
      const spend = (e * BigInt(pct)) / 100n;
      v.pending = { side: 'buy', spend, qty: 0n, t: now };
      v.cooldown = COOLDOWN_STEPS;
      v.peak = k;
      return `{"action":"buy","pct":${pct}}\n`;
    }
  }

  // Sell everything after HOLD_STEPS lines held, or on a 2% trailing stop
  // from the highest close since entry, whichever comes first. The quantity
  // is fixed now, at decision time, from E and the latest close, exactly as
  // the engine computes it (see the fill above for why that matters).
  // Dust is never sold: it is worth ~0 and the engine would reject a sell
  // whose amount floors to 0.
  if (v.qty > 0n && !isDust(v) && v.pending === null && v.cooldown === 0) {
    const timed = v.holdSteps >= HOLD_STEPS;
    const stopped = v.peak > 0n && k * STOP_DEN < v.peak * STOP_NUM;
    if (timed || stopped) {
      const e = totalHoldings();
      const amt = ((e * BigInt(SELL_PCT)) / 100n) * 1_000_000_000_000n / v.lastClose;
      const sellQty = amt > v.qty ? v.qty : amt;
      if (sellQty > 0n) {
        v.pending = { side: 'sell', spend: 0n, qty: sellQty, t: now };
        v.cooldown = COOLDOWN_STEPS;
        return `{"action":"sell","pct":${SELL_PCT}}\n`;
      }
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
