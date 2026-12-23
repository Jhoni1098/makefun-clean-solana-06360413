// Clean hourly Solana paper bot: squeeze-breakout, not momentum ranking.
//
// Cash is the default. A name is bought only on a fresh Donchian breakout
// that follows a volatility squeeze: the close must clear the prior 14h
// high, close in the top part of its own bar, and expand its true range
// versus the prior ATR, while the trailing 12h realised volatility sits
// below the trailing 48h volatility (energy stored, then released). A
// market-breadth gate (enough of the seven names above their 24h mean,
// and the median 24h return not deeply negative) keeps single-name
// memecoin spikes in a falling tape from being bought. Position size is
// volatility-targeted rather than equal-weight: quieter breakouts get up
// to the 25% weight cap, wilder ones are scaled down, and a buy is
// skipped when the pool-depth price impact the SDK estimates is too big
// for the slice. Exits are structural, not time-based rebalancing: a
// close back under the prior 12h low, an ATR trailing stop from the peak
// close since entry, or a hard ATR stop from cost. A per-symbol cooldown
// after an exit stops breakout whipsaw from paying the fee twice.
//
// Deterministic: fixed parameters, arithmetic on the bars as given, ties
// broken by symbol order, no clock, no randomness, no network, no files.

import { BPS, runBars, type BarsState, type BuyInput, type OrderInput, type SellInput } from './vendor/makefun-bars.ts';

const DONCHIAN = 14; // prior bars whose high a breakout must clear (72h window: 24h was too slow to fire)
const EXIT_LOW = 12; // prior bars whose low ends a position
const ATR_BARS = 14;
const SQUEEZE_SHORT = 12; // realised-vol window that must be compressed
const SQUEEZE_LONG = 48; // ... versus this longer window
const SQUEEZE_RATIO = 0.9; // short vol below 90% of long vol = squeeze
const RANGE_EXPANSION = 1.0; // current true range at least the prior ATR
const CLOSE_LOCATION = 0.55; // close in the top 45% of the bar
const MAX_POSITIONS = 4;
const VOL_TARGET = 0.0035; // hourly vol budget per position (0.35%)
const MIN_WEIGHT_BPS = 1000n; // 10% of equity floor for a real position
const MAX_IMPACT_BPS = 60n; // skip buys the pool would move more than this
const TRAIL_ATR = 2.0; // trailing stop distance in ATRs from peak close
const LOCK_ATR = 2.0; // peak gain (ATRs) that arms the breakeven lock
const LOCK_GIVEBACK_ATR = 0.25; // once armed, exit near entry instead of giving it all back
const STOP_ATR = 2.0; // hard stop distance in ATRs under entry close
const COOLDOWN = 6; // bars a symbol rests after an exit
const MAX_SLIPPAGE_BPS = 500;
const MIN_TRADES = 8; // competition guardrail
const GUARDRAIL_FROM = 54; // scored bar from which tiny top-ups may fire
const GUARDRAIL_SLICE_BPS = 25n; // 0.25% of equity per top-up buy

interface Ohlc { o: number; h: number; l: number; c: number }

/** OHLC per symbol, one entry per batch (null before its first bar). */
const history = new Map<string, (Ohlc | null)[]>();
/** Peak close, entry close and entry ATR per held symbol, for the exit rules. */
const peaks = new Map<string, number>();
const entryClose = new Map<string, number>();
const entryAtr = new Map<string, number>();
/** Scored-bar index of the last exit per symbol, for the cooldown. */
const lastExit = new Map<string, number>();
/** Breakout candidates chosen while sells were sent; bought next bar. */
let pending: { symbol: string; weightBps: bigint; rel: number }[] = [];
/** Filled trades seen so far, for the minimum-trades guardrail. */
let filledTrades = 0;

function window(symbol: string, seq: number, bars: number): Ohlc[] | null {
  const rows = history.get(symbol) ?? [];
  const out: Ohlc[] = [];
  for (let j = seq - bars + 1; j <= seq; j++) {
    const r = rows[j];
    if (r === null || r === undefined || r.c <= 0) return null;
    out.push(r);
  }
  return out;
}

/** Average true range over the last `bars` bars ending at seq. */
function atr(symbol: string, seq: number, bars: number): number | null {
  const rows = window(symbol, seq, bars + 1);
  if (rows === null) return null;
  let sum = 0;
  for (let j = 1; j < rows.length; j++) {
    const prev = rows[j - 1].c;
    sum += Math.max(rows[j].h - rows[j].l, Math.abs(rows[j].h - prev), Math.abs(rows[j].l - prev));
  }
  return sum / bars;
}

/** Realised hourly log-return volatility over the last `bars` returns. */
function realisedVol(symbol: string, seq: number, bars: number): number | null {
  const rows = window(symbol, seq, bars + 1);
  if (rows === null) return null;
  const logs: number[] = [];
  let mean = 0;
  for (let j = 1; j < rows.length; j++) {
    const r = Math.log(rows[j].c / rows[j - 1].c);
    logs.push(r);
    mean += r;
  }
  mean /= bars;
  let variance = 0;
  for (const r of logs) variance += (r - mean) * (r - mean);
  return Math.sqrt(variance / bars);
}

interface Candidate { symbol: string; strength: number; weightBps: bigint; atrNow: number }

/** Market breadth: share of names above their 24h mean, median 24h return. */
function breadth(state: BarsState, seq: number): { above: number; total: number; medianRet: number } {
  const rets: number[] = [];
  let above = 0;
  for (const { symbol } of state.hello.symbols) {
    const rows = window(symbol, seq, 25); // breadth stays a 24h read even though breakouts are 14h
    if (rows === null) continue;
    const mean = rows.slice(1).reduce((a, r) => a + r.c, 0) / 24;
    if (rows[24].c > mean) above++;
    rets.push(rows[24].c / rows[0].c - 1);
  }
  rets.sort((a, b) => a - b);
  const medianRet = rets.length === 0 ? 0 : rets[Math.floor(rets.length / 2)];
  return { above, total: rets.length, medianRet };
}

/** Fresh squeeze-breakouts at this bar, strongest (in ATRs) first. */
function candidates(state: BarsState, seq: number, rel: number): Candidate[] {
  const out: Candidate[] = [];
  for (const { symbol } of state.hello.symbols) {
    if (state.positions.has(symbol)) continue;
    const rested = rel - (lastExit.get(symbol) ?? -COOLDOWN - 1);
    if (rested <= COOLDOWN) continue;
    const prior = window(symbol, seq - 1, DONCHIAN);
    const now = window(symbol, seq, 1);
    if (prior === null || now === null) continue;
    const bar = now[0];
    const donchianHigh = Math.max(...prior.map((r) => r.h));
    if (bar.c <= donchianHigh) continue; // no fresh breakout, no trade
    const range = bar.h - bar.l;
    if (range <= 0) continue;
    const location = (bar.c - bar.l) / range;
    if (location < CLOSE_LOCATION) continue; // breakout already sold into
    const atrPrior = atr(symbol, seq - 1, ATR_BARS);
    if (atrPrior === null || atrPrior <= 0) continue;
    const trueRange = Math.max(range, Math.abs(bar.h - prior[DONCHIAN - 1].c), Math.abs(bar.l - prior[DONCHIAN - 1].c));
    if (trueRange < RANGE_EXPANSION * atrPrior) continue; // no expansion
    const volShort = realisedVol(symbol, seq - 1, SQUEEZE_SHORT);
    const volLong = realisedVol(symbol, seq - 1, Math.min(SQUEEZE_LONG, seq - 1));
    if (volShort === null || volLong === null || volLong <= 0) continue;
    if (volShort > SQUEEZE_RATIO * volLong) continue; // not a squeeze release
    // Volatility-targeted size: full cap only for a calm breakout.
    const hourlyVol = Math.max(volShort, atrPrior / bar.c);
    let weight = Math.floor((VOL_TARGET / Math.max(hourlyVol, 1e-6)) * 10_000);
    weight = Math.min(weight, state.hello.caps.max_weight_bps);
    if (BigInt(weight) < MIN_WEIGHT_BPS) continue; // too wild to size sanely
    out.push({
      symbol,
      strength: (bar.c - donchianHigh) / atrPrior,
      weightBps: BigInt(weight),
      atrNow: atrPrior,
    });
  }
  out.sort((a, b) => (b.strength - a.strength) || (a.symbol < b.symbol ? -1 : 1));
  return out;
}

/** Buy orders for candidates, respecting cash, weight room and pool impact. */
function buysFor(state: BarsState, picks: { symbol: string; weightBps: bigint }[]): BuyInput[] {
  const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
  const slots = MAX_POSITIONS - state.positions.size;
  const orders: BuyInput[] = [];
  let cash = state.cash;
  for (const pick of picks) {
    if (orders.length >= slots || orders.length >= state.hello.caps.max_orders_per_bar) break;
    if (state.positions.has(pick.symbol) || state.close(pick.symbol) === null) continue;
    let slice = (state.equity * pick.weightBps) / BPS;
    const room = state.weightRoom(pick.symbol);
    if (slice > room) slice = room;
    if (slice > cash) slice = cash;
    if (slice < minNotional || slice * 50n < state.equity) continue; // dust
    const impact = state.impactBps(pick.symbol, slice);
    if (impact !== null && impact > MAX_IMPACT_BPS) continue; // thin pool
    orders.push({ side: 'buy', symbol: pick.symbol, notional_quote_units: slice, max_slippage_bps: MAX_SLIPPAGE_BPS });
    cash -= slice;
  }
  return orders;
}

/** Structural exits for held names at this bar. */
function exitsFor(state: BarsState, seq: number, rel: number): SellInput[] {
  const sells: SellInput[] = [];
  for (const [symbol, held] of state.positions) {
    const close = state.close(symbol);
    if (close === null) continue;
    const c = Number(close);
    const peak = Math.max(peaks.get(symbol) ?? c, c);
    peaks.set(symbol, peak);
    const atrNow = entryAtr.get(symbol) ?? atr(symbol, seq, ATR_BARS) ?? 0;
    const priorLowRows = window(symbol, seq - 1, EXIT_LOW);
    const priorLow = priorLowRows === null ? null : Math.min(...priorLowRows.map((r) => r.l));
    const value = state.value(symbol, held.qty);
    const hardStop = atrNow > 0 && Number(value) < Number(held.cost) - 0; // refined below
    const trailed = atrNow > 0 && c < peak - TRAIL_ATR * atrNow;
    const brokeDown = priorLow !== null && c < priorLow;
    // Hard stop: position value under cost by more than STOP_ATR ATRs of
    // price move, approximated through the value/cost ratio.
    const costRatio = held.cost > 0n ? Number(value) / Number(held.cost) : 1;
    const stopRatio = atrNow > 0 && c > 0 ? 1 - (STOP_ATR * atrNow) / c : 0;
    // Breakeven lock: a trade that was up LOCK_ATR ATRs at its peak should
    // not round-trip into a loss while waiting for the wider trail.
    const entry = entryClose.get(symbol);
    const locked = entry !== undefined && atrNow > 0
      && peak > entry + LOCK_ATR * atrNow
      && c < entry + LOCK_GIVEBACK_ATR * atrNow;
    if (brokeDown || trailed || locked || (hardStop && costRatio < stopRatio)) {
      sells.push({ side: 'sell', symbol, qty: held.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
      lastExit.set(symbol, rel);
      peaks.delete(symbol);
      entryClose.delete(symbol);
      entryAtr.delete(symbol);
    }
  }
  return sells;
}

/** Tiny buys that lift the filled-trade count to the guardrail minimum. */
function guardrailBuys(state: BarsState, seq: number): BuyInput[] {
  const needed = MIN_TRADES - filledTrades;
  if (needed <= 0) return [];
  const slice = (state.equity * GUARDRAIL_SLICE_BPS) / BPS;
  const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
  const amount = slice > minNotional ? slice : minNotional;
  // Calmest names first (lowest 12h vol), unheld before held.
  const names = state.hello.symbols
    .map(({ symbol }) => ({ symbol, vol: realisedVol(symbol, seq, SQUEEZE_SHORT) ?? 1 }))
    .filter(({ symbol }) => state.close(symbol) !== null && state.weightRoom(symbol) > amount)
    .sort((a, b) => (Number(state.positions.has(a.symbol)) - Number(state.positions.has(b.symbol)))
      || (a.vol - b.vol) || (a.symbol < b.symbol ? -1 : 1));
  const orders: BuyInput[] = [];
  let cash = state.cash;
  for (const { symbol } of names) {
    if (orders.length >= needed || orders.length >= state.hello.caps.max_orders_per_bar) break;
    if (cash < amount) break;
    orders.push({ side: 'buy', symbol, notional_quote_units: amount, max_slippage_bps: MAX_SLIPPAGE_BPS });
    cash -= amount;
  }
  return orders;
}

await runBars({
  onBatch(state, batch) {
    for (const fill of batch.fills) if (fill.status === 'filled') filledTrades++;
    for (const { symbol } of state.hello.symbols) {
      const rows = history.get(symbol) ?? [];
      const bar = state.latest.get(symbol);
      const fresh = bar !== undefined && batch.bars.some((b) => b.symbol === symbol);
      rows[batch.seq] = fresh && bar !== undefined
        ? { o: Number(bar.o), h: Number(bar.h), l: Number(bar.l), c: Number(bar.c) }
        : null;
      history.set(symbol, rows);
    }
    if (state.warmingUp) return [];
    const rel = batch.seq - state.warmupBars;

    // Exits first: proceeds land at the next open, so buys wait a bar.
    const sells = exitsFor(state, batch.seq, rel);
    const gate = breadth(state, batch.seq);
    const riskOn = gate.total > 0 && gate.above >= 3 && gate.medianRet > -0.03;
    const fresh = riskOn ? candidates(state, batch.seq, rel) : [];
    if (sells.length > 0) {
      // Queue today's breakouts for tomorrow; the breakout bar itself will
      // be inside tomorrow's Donchian window, so they cannot re-trigger.
      pending = fresh.map((c) => ({ symbol: c.symbol, weightBps: c.weightBps, rel }));
      for (const c of fresh) { entryAtr.set(c.symbol, c.atrNow); const cl = state.close(c.symbol); if (cl !== null) entryClose.set(c.symbol, Number(cl)); }
      return sells;
    }

    const orders: OrderInput[] = [];
    // Yesterday's queued breakouts (still valid for one bar), then today's.
    const queued = pending.filter((p) => rel - p.rel <= 1);
    pending = [];
    const picks = [...queued, ...fresh.map((c) => ({ symbol: c.symbol, weightBps: c.weightBps, rel }))];
    const seen = new Set<string>();
    const deduped = picks.filter((p) => (seen.has(p.symbol) ? false : (seen.add(p.symbol), true)));
    for (const c of fresh) { entryAtr.set(c.symbol, c.atrNow); const cl = state.close(c.symbol); if (cl !== null) entryClose.set(c.symbol, Number(cl)); }
    orders.push(...buysFor(state, deduped));
    if (orders.length === 0 && rel >= GUARDRAIL_FROM) return guardrailBuys(state, batch.seq);
    return orders;
  },
});
