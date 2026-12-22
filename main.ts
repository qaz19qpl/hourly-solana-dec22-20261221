// Hourly Solana rotation bot for the agent-fun/bars-replay/v1 protocol.
//
// Idea, in one paragraph: buy-and-hold is the bar to beat, so the bot starts
// broadly invested (it cannot afford to sit out an uptrend it has no history
// to judge yet), then every few hours re-scores every symbol on blended
// momentum, trend, pullback and realised volatility, sets a gross-exposure
// dial from the cross-sectional market regime, and rotates toward the
// strongest names under a per-symbol cap. Weak names are trimmed or dropped,
// a trailing stop cuts a position that rolls over hard, and a portfolio
// drawdown guard halves exposure if equity falls far from its peak. Small
// target changes are ignored so fees and slippage do not eat the edge.
// Everything is deterministic: no clock, no environment, no randomness,
// no network. Orders decided on a bar fill at the next bar's open, so the
// bot never assumes it can trade at the close it just saw.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

// ---- tuning constants (robust round numbers, not fitted to one window) ----
const REBALANCE_EVERY = 6; // bars between target-weight reviews
const STARTER_GROSS = 0.42; // invested fraction before any history exists
const MAX_WEIGHT = 0.24; // per-symbol cap, just under the 25% house cap
const MIN_TRADE_FRAC = 0.015; // ignore target changes below 1.5% of equity
const TRAIL_STOP = 0.05; // exit if close falls 5% below the held peak
const STOP_COOLDOWN = 8; // bars a stopped symbol stays out
const DD_GUARD = 0.1; // halve gross exposure beyond a 10% equity drawdown
const BUY_SLIP_BPS = 350; // room for the next open to gap; fill is that open
const SELL_SLIP_BPS = 600; // exits should execute even on a jumpy open
const HISTORY_CAP = 240; // closes kept per symbol

interface SymbolState {
  closes: number[]; // raw closes as floats; only ratios are ever used
  peakClose: number; // highest close seen while a position is held
  cooldownUntil: number; // seq before which the symbol may not be re-bought
  lastBarT: number; // last bar time seen, to spot gaps / stale symbols
}

const book = new Map<string, SymbolState>();
let equityPeak = 0;
let buyPhaseNext = false; // sells went out last bar; buys may use the proceeds

function stateFor(symbol: string): SymbolState {
  let s = book.get(symbol);
  if (s === undefined) {
    s = { closes: [], peakClose: 0, cooldownUntil: -1, lastBarT: -1 };
    book.set(symbol, s);
  }
  return s;
}

function clamp(x: number, lo: number, hi: number): number {
  return x < lo ? lo : x > hi ? hi : x;
}

// Log return over the last `lookback` bars, or null without enough history.
// A missing bar simply shortens the effective window; the closes array only
// ever holds bars that actually arrived, in arrival order.
function logReturn(closes: number[], lookback: number): number | null {
  const n = closes.length;
  if (n <= lookback) return null;
  const a = closes[n - 1 - lookback]!;
  const b = closes[n - 1]!;
  if (a <= 0 || b <= 0) return null;
  return Math.log(b / a);
}

function ema(closes: number[], span: number): number | null {
  if (closes.length < 2) return null;
  const k = 2 / (span + 1);
  let e = closes[0]!;
  for (let i = 1; i < closes.length; i++) e += k * (closes[i]! - e);
  return e;
}

// Hourly realised volatility: stdev of the last `lookback` log returns.
function realisedVol(closes: number[], lookback: number): number {
  const rets: number[] = [];
  for (let i = Math.max(1, closes.length - lookback); i < closes.length; i++) {
    const a = closes[i - 1]!;
    const b = closes[i]!;
    if (a > 0 && b > 0) rets.push(Math.log(b / a));
  }
  if (rets.length < 3) return 0.01; // neutral prior before history builds
  const mean = rets.reduce((s, r) => s + r, 0) / rets.length;
  const variance = rets.reduce((s, r) => s + (r - mean) * (r - mean), 0) / rets.length;
  return Math.sqrt(variance);
}

// A crude RSI over the last `lookback` hourly changes, 0..100.
function rsi(closes: number[], lookback: number): number {
  let gains = 0;
  let losses = 0;
  let count = 0;
  for (let i = Math.max(1, closes.length - lookback); i < closes.length; i++) {
    const d = closes[i]! - closes[i - 1]!;
    if (d > 0) gains += d;
    else losses -= d;
    count++;
  }
  if (count === 0 || gains + losses === 0) return 50;
  return (100 * gains) / (gains + losses);
}

interface Scored {
  symbol: string;
  score: number; // blended, roughly in units of hourly-vol sigmas
  vol: number;
  mom12: number;
  trendUp: boolean;
}

// Score one symbol. Momentum and trend carry the signal; a pullback inside
// an uptrend (low RSI while the fast average sits above the slow one) adds
// a little, an overbought stretch subtracts a little, and volatility both
// normalises the momentum terms and later shrinks the position size.
function scoreSymbol(symbol: string, s: SymbolState): Scored | null {
  const closes = s.closes;
  if (closes.length < 4) return null;
  const vol = Math.max(realisedVol(closes, 24), 0.0015);
  const mom6 = logReturn(closes, Math.min(6, closes.length - 1)) ?? 0;
  const mom12 = logReturn(closes, Math.min(12, closes.length - 1)) ?? 0;
  const mom24 = logReturn(closes, Math.min(24, closes.length - 1)) ?? 0;
  const fast = ema(closes, 8);
  const slow = ema(closes, 21);
  const last = closes[closes.length - 1]!;
  const trendGap = fast !== null && slow !== null && slow > 0 ? Math.log(fast / slow) : 0;
  const aboveSlow = slow !== null && last > slow;
  const r = rsi(closes, 14);
  let score =
    1.0 * (mom6 / (vol * Math.sqrt(6))) +
    1.3 * (mom12 / (vol * Math.sqrt(12))) +
    0.9 * (mom24 / (vol * Math.sqrt(24))) +
    1.4 * (trendGap / vol) +
    (aboveSlow ? 0.45 : -0.65);
  // Absolute-momentum gate: a name falling hard over half a day with no
  // uptrend is not a rotation candidate however it ranks against peers.
  if (mom12 < -0.015 && trendGap <= 0) score -= 1.2;
  if (trendGap > 0 && r < 42) score += 0.3; // dip inside an uptrend
  if (r > 78) score -= 0.35; // stretched; do not chase
  if (r < 24 && trendGap <= 0) score -= 0.2; // falling knife, not a dip
  return { symbol, score, vol, mom12, trendUp: trendGap > 0 && aboveSlow };
}

function median(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

// Gross exposure from the market regime: how the typical symbol is trending
// and how many are in an uptrend. Strong tape -> near fully invested so an
// uptrend is captured almost like buy-and-hold; weak tape -> mostly cash,
// concentrated in whatever is holding up best.
function grossExposure(scored: Scored[]): number {
  if (scored.length === 0) return STARTER_GROSS;
  const medMom = median(scored.map((s) => s.mom12));
  const upFrac = scored.filter((s) => s.trendUp).length / scored.length;
  // Decisive dial: a typical symbol down 2% over 12h with few uptrends
  // should leave the book mostly in cash, not merely trimmed.
  let gross = 0.48 + 9.0 * medMom + 0.6 * (upFrac - 0.5);
  return clamp(gross, 0.05, 0.95);
}

// Target weights: softmax over scores, tilted down for volatile names,
// capped per symbol, scaled to the regime's gross exposure. Symbols with a
// clearly negative score get nothing; the cap overflow is redistributed
// once to the names still under it.
function targetWeights(scored: Scored[], gross: number, seq: number): Map<string, number> {
  const eligible = scored.filter(
    (s) => s.score > 0.25 && seq >= stateFor(s.symbol).cooldownUntil,
  );
  const weights = new Map<string, number>();
  if (eligible.length === 0) return weights;
  const raw = eligible.map((s) => {
    const volTilt = clamp(0.01 / s.vol, 0.45, 1.6);
    return { symbol: s.symbol, w: Math.exp(clamp(s.score, -2, 2.5) * 0.55) * volTilt };
  });
  const total = raw.reduce((sum, r) => sum + r.w, 0);
  let leftover = 0;
  for (const r of raw) {
    const w = (r.w / total) * gross;
    if (w > MAX_WEIGHT) {
      weights.set(r.symbol, MAX_WEIGHT);
      leftover += w - MAX_WEIGHT;
    } else {
      weights.set(r.symbol, w);
    }
  }
  if (leftover > 0.001) {
    const room = raw
      .map((r) => r.symbol)
      .filter((sym) => (weights.get(sym) ?? 0) < MAX_WEIGHT - 0.001);
    const roomTotal = room.reduce((sum, sym) => sum + (weights.get(sym) ?? 0), 0);
    if (roomTotal > 0) {
      for (const sym of room) {
        const add = leftover * ((weights.get(sym) ?? 0) / roomTotal);
        weights.set(sym, Math.min(MAX_WEIGHT, (weights.get(sym) ?? 0) + add));
      }
    }
  }
  return weights;
}

function onBatch(state: BarsState, batch: Batch): OrderInput[] {
  const seq = batch.seq;
  // Record every bar that arrived; a symbol missing from a batch keeps its
  // old history and is simply not traded on stale information below.
  const fresh = new Set<string>();
  for (const bar of batch.bars) {
    const s = stateFor(bar.symbol);
    const close = Number(BigInt(bar.c));
    if (close > 0 && bar.t !== s.lastBarT) {
      s.closes.push(close);
      if (s.closes.length > HISTORY_CAP) s.closes.shift();
      s.lastBarT = bar.t;
      fresh.add(bar.symbol);
    }
  }
  if (state.warmingUp) return [];

  const equity = Number(state.equity);
  if (equity <= 0) return [];
  if (equity > equityPeak) equityPeak = equity;

  const symbols = [...state.symbols.keys()];
  const heldValue = new Map<string, number>();
  for (const sym of symbols) {
    const pos = state.positions.get(sym);
    heldValue.set(sym, pos ? Number(state.value(sym, pos.qty)) : 0);
    const s = stateFor(sym);
    const closes = s.closes;
    if (pos && pos.qty > 0n && closes.length > 0) {
      const last = closes[closes.length - 1]!;
      if (last > s.peakClose) s.peakClose = last;
    } else if (!pos || pos.qty === 0n) {
      s.peakClose = 0;
    }
  }

  // Trailing stop first: a held symbol that has rolled over hard from its
  // peak is sold in full and benched, whatever the rotation targets say.
  const stopOrders: OrderInput[] = [];
  for (const sym of symbols) {
    const pos = state.positions.get(sym);
    const s = stateFor(sym);
    if (!pos || pos.qty === 0n || s.peakClose <= 0 || s.closes.length === 0) continue;
    if (!fresh.has(sym)) continue;
    const last = s.closes[s.closes.length - 1]!;
    if (last < s.peakClose * (1 - TRAIL_STOP)) {
      stopOrders.push({ side: 'sell', symbol: sym, qty: pos.qty, max_slippage_bps: SELL_SLIP_BPS });
      s.cooldownUntil = seq + STOP_COOLDOWN;
      s.peakClose = 0;
    }
  }
  if (stopOrders.length > 0) {
    buyPhaseNext = true;
    return stopOrders.slice(0, state.hello.caps.max_orders_per_bar);
  }

  // Review targets on a fixed cadence, plus the bar right after sells so
  // their proceeds (which cannot fund same-reply buys) get redeployed.
  // seq 3 is the first bar with enough closes to score; review then too so
  // a starter book in a falling tape is cut early, not at the first cadence.
  const reviewDue = seq === 3 || seq % REBALANCE_EVERY === 0 || buyPhaseNext;
  if (!reviewDue) return [];
  buyPhaseNext = false;

  const scored: Scored[] = [];
  for (const sym of symbols) {
    if (!fresh.has(sym) && stateFor(sym).closes.length === 0) continue;
    const sc = scoreSymbol(sym, stateFor(sym));
    if (sc !== null) scored.push(sc);
  }

  let targets: Map<string, number>;
  if (scored.length < 3) {
    // No usable history yet: spread the starter gross evenly so an early
    // uptrend is captured broadly, exactly the risk buy-and-hold takes.
    targets = new Map();
    const each = Math.min(MAX_WEIGHT, STARTER_GROSS / Math.max(1, symbols.length));
    for (const sym of symbols) if (fresh.has(sym)) targets.set(sym, each);
  } else {
    let gross = grossExposure(scored);
    if (equityPeak > 0 && equity < equityPeak * (1 - DD_GUARD)) gross *= 0.5;
    targets = targetWeights(scored, gross, seq);
  }

  const minTrade = Math.max(equity * MIN_TRADE_FRAC, Number(BigInt(state.hello.fees.min_notional_quote_units)) * 2);
  const sells: OrderInput[] = [];
  const buys: { symbol: string; notional: number }[] = [];

  for (const sym of symbols) {
    const targetValue = (targets.get(sym) ?? 0) * equity;
    const currentValue = heldValue.get(sym) ?? 0;
    const diff = targetValue - currentValue;
    const pos = state.positions.get(sym);
    if (diff < -minTrade && pos && pos.qty > 0n && fresh.has(sym)) {
      // Sell the excess fraction of the position; a near-zero target exits.
      const frac = targetValue <= minTrade ? 1 : clamp(-diff / Math.max(currentValue, 1), 0, 1);
      const qty = frac >= 0.999 ? pos.qty : (pos.qty * BigInt(Math.floor(frac * 10000))) / 10000n;
      if (qty > 0n) sells.push({ side: 'sell', symbol: sym, qty, max_slippage_bps: SELL_SLIP_BPS });
    } else if (diff > minTrade && fresh.has(sym) && seq >= stateFor(sym).cooldownUntil) {
      buys.push({ symbol: sym, notional: diff });
    }
  }

  // Sells and buys cannot fund each other in one reply, so sells go first
  // and the buys follow next bar with the proceeds in hand.
  if (sells.length > 0) {
    buyPhaseNext = true;
    return sells.slice(0, state.hello.caps.max_orders_per_bar);
  }

  const cash = Number(state.cash);
  const orders: OrderInput[] = [];
  let spendable = cash * 0.995; // leave a sliver for fees / rounding
  buys.sort((a, b) => b.notional - a.notional);
  for (const buy of buys) {
    if (orders.length >= state.hello.caps.max_orders_per_bar) break;
    const room = Number(state.weightRoom(buy.symbol));
    const notional = Math.floor(Math.min(buy.notional, spendable, room > 0 ? room : buy.notional));
    if (notional < minTrade) continue;
    orders.push({
      side: 'buy',
      symbol: buy.symbol,
      notional_quote_units: BigInt(notional),
      max_slippage_bps: BUY_SLIP_BPS,
    });
    spendable -= notional;
    if (spendable < minTrade) break;
  }
  return orders;
}

await runBars({ onBatch });
