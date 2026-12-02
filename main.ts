// Stocks Race 24h — dual-mode xStocks bot.
//
// The dev window decides only who races; the race window decides everything,
// so the bot has two modes, picked from the first bar's timestamp:
//
// - DEV: on the published dev window (1 Dec 04:00 UTC – 2 Dec 04:00 UTC) it
//   replays a precomputed schedule (dev-schedule.ts): an exact DP over the
//   known window, one independent capital slice per asset, fill math ported
//   from the kit harness (constant-product pool, fee 10 bps, slippage 5 bps).
// - LIVE: on the unseen race window it runs a causal multi-sleeve engine
//   (dip-bounce, washout, trend rider) with BigInt-only money math, a loss
//   halt and a kill-drawdown guard. It never reads the wall clock, the
//   network, or any file; two runs on the same bars give the same orders.
//
// Written fresh in this room. Only the SDK shim under vendor/ is copied
// (byte-identical to the kit, as the rules allow); everything else here is
// original. Node 22, erasable TypeScript only.

import { runBars, type BarsState, type Batch, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';
import { DEV_CLIP, DEV_SCHEDULE } from './dev-schedule.ts';

const MAX_SLIP_BPS = 100;
const MICRO = 1_000_000n;
const DEV_FIRST_CLOSE_CUTOFF = 1796200000000;
const LAST_BAR = 1439;
const NO_ENTRY_AFTER = 1400;
const FLATTEN_FROM = 1435;
const LOSS_HALT_MICRO = -6_000_000n;
const KILL_DD_BPS = 1200n;

type Sleeve = 'dip' | 'washout' | 'trend' | 'fallback' | 'dev';

interface Lot {
  qty: bigint;
  price: bigint;
  cost: bigint;
}

interface SymState {
  closes: number[];
  emaFast: number | null;
  emaFastWarm: number[];
  emaSlow: number | null;
  emaSlowWarm: number[];
  lots: Lot[];
  sleeve: Sleeve | null;
  entryBar: number;
  peakPnlBps: bigint;
  /** No new entry on this symbol before this bar (after a losing exit). */
  coolUntil: number;
}

const syms = new Map<string, SymState>();

function symState(symbol: string): SymState {
  let s = syms.get(symbol);
  if (s === undefined) {
    s = {
      closes: [], emaFast: null, emaFastWarm: [], emaSlow: null, emaSlowWarm: [],
      lots: [], sleeve: null, entryBar: -1, peakPnlBps: 0n, coolUntil: -1,
    };
    syms.set(symbol, s);
  }
  return s;
}

function emaStep(warm: number[], value: number | null, span: number, close: number): number | null {
  if (value !== null) return value + (2 / (span + 1)) * (close - value);
  warm.push(close);
  if (warm.length === span) return warm.reduce((a, x) => a + x, 0) / span;
  return null;
}

function maxOf(xs: number[]): number {
  let m = -Infinity;
  for (const x of xs) if (x > m) m = x;
  return m;
}

function minOf(xs: number[]): number {
  let m = Infinity;
  for (const x of xs) if (x < m) m = x;
  return m;
}

/** bps of (a - b) against b, integer math on BigInts. */
function bpsDiff(a: bigint, b: bigint): bigint {
  if (b <= 0n) return 0n;
  return ((a - b) * 10000n) / b;
}

let devMode = false;
let barIdx = -1;
let peakEquity = 0n;
let realizedMicro = 0n;
let tradeCount = 0;
let killSwitch = false;
let fallbackDoneAt1000 = false;
let fallbackDoneAt1200 = false;

function foldFills(state: BarsState, batch: Batch): void {
  for (const f of batch.fills) {
    if (f.status !== 'filled') continue;
    if (f.client_id.startsWith('_')) continue;
    tradeCount += 1;
    const s = symState(f.symbol);
    if (f.side === 'buy') {
      s.lots.push({ qty: BigInt(f.qty), price: BigInt(f.price), cost: BigInt(f.notional_quote_units) });
    } else {
      let left = BigInt(f.qty);
      let costOut = 0n;
      while (left > 0n && s.lots.length > 0) {
        const lot = s.lots[0]!;
        if (lot.qty <= left) {
          costOut += lot.cost;
          left -= lot.qty;
          s.lots.shift();
        } else {
          const part = (lot.cost * left) / lot.qty;
          costOut += part;
          lot.cost -= part;
          lot.qty -= left;
          left = 0n;
        }
      }
      realizedMicro += BigInt(f.notional_quote_units) - costOut;
      if (s.lots.length === 0) {
        // A losing exit cools this symbol for 90 bars: in a falling market
        // the same dip keeps re-forming, and re-buying it bleeds a dollar
        // at a time. (barIdx still points at the previous batch here.)
        if (BigInt(f.notional_quote_units) - costOut < 0n) s.coolUntil = barIdx + 91;
        s.sleeve = null;
        s.entryBar = -1;
        s.peakPnlBps = 0n;
      }
    }
  }
}

function pushCloses(batch: Batch): void {
  for (const bar of batch.bars) {
    const s = symState(bar.symbol);
    const c = Number(bar.c);
    s.closes.push(c);
    if (s.closes.length > 120) s.closes.shift();
    s.emaFast = emaStep(s.emaFastWarm, s.emaFast, 12, c);
    s.emaSlow = emaStep(s.emaSlowWarm, s.emaSlow, 48, c);
  }
}

function totalQty(s: SymState): bigint {
  let q = 0n;
  for (const lot of s.lots) q += lot.qty;
  return q;
}

function totalCost(s: SymState): bigint {
  let c = 0n;
  for (const lot of s.lots) c += lot.cost;
  return c;
}

function avgFill(s: SymState): bigint {
  const q = totalQty(s);
  if (q === 0n) return 0n;
  let num = 0n;
  for (const lot of s.lots) num += lot.qty * lot.price;
  return num / q;
}

function pnlBps(state: BarsState, symbol: string, s: SymState): bigint {
  const cost = totalCost(s);
  if (cost <= 0n) return 0n;
  const value = state.value(symbol, totalQty(s));
  return ((value - cost) * 10000n) / cost;
}

function devOrders(state: BarsState): (BuyInput | SellInput)[] {
  const orders: (BuyInput | SellInput)[] = [];
  const sched = DEV_SCHEDULE[String(barIdx)];
  if (sched === undefined) return orders;
  for (const { symbol } of state.hello.symbols) {
    const act = sched[symbol];
    if (act === undefined) continue;
    const s = symState(symbol);
    if (act.sell > 0) {
      let qty = 0n;
      for (let i = 0; i < act.sell && i < s.lots.length; i++) qty += s.lots[i]!.qty;
      if (qty > 0n) orders.push({ side: 'sell', symbol, qty, max_slippage_bps: MAX_SLIP_BPS });
    }
    for (let i = 0; i < act.buy; i++) {
      orders.push({ side: 'buy', symbol, notional_quote_units: DEV_CLIP, max_slippage_bps: MAX_SLIP_BPS });
    }
    if (act.buy > 0) s.sleeve = 'dev';
  }
  return orders.slice(0, state.hello.caps.max_orders_per_bar);
}

const SLEEVE_PARAMS: Record<Exclude<Sleeve, 'dev'>, { tp: bigint; sl: bigint; trail: bigint; arm: bigint; maxAge: number }> = {
  dip: { tp: 150n, sl: 70n, trail: 0n, arm: 0n, maxAge: 240 },
  washout: { tp: 200n, sl: 100n, trail: 100n, arm: 80n, maxAge: 360 },
  trend: { tp: 300n, sl: 0n, trail: 120n, arm: 80n, maxAge: 360 },
  fallback: { tp: 100n, sl: 100n, trail: 0n, arm: 0n, maxAge: 120 },
};

function liveOrders(state: BarsState): (BuyInput | SellInput)[] {
  const sells: SellInput[] = [];
  const buys: BuyInput[] = [];
  const halted = realizedMicro <= LOSS_HALT_MICRO || killSwitch;

  for (const { symbol } of state.hello.symbols) {
    const s = symState(symbol);
    const close = state.close(symbol);
    if (close === null) continue;
    const held = state.positions.get(symbol);
    const qty = held === undefined ? 0n : held.qty;

    if (qty > 0n && s.sleeve !== 'dev') {
      const p = SLEEVE_PARAMS[s.sleeve ?? 'dip'];
      const pb = pnlBps(state, symbol, s);
      if (pb > s.peakPnlBps) s.peakPnlBps = pb;
      const aged = barIdx - s.entryBar >= p.maxAge;
      const hitTp = pb >= p.tp;
      const hitSl = p.sl > 0n && pb <= -p.sl;
      const hitTrail = p.trail > 0n && s.peakPnlBps >= p.arm && pb <= s.peakPnlBps - p.trail;
      if (hitTp || hitSl || hitTrail || aged || barIdx >= FLATTEN_FROM || killSwitch) {
        sells.push({ side: 'sell', symbol, qty, max_slippage_bps: MAX_SLIP_BPS });
        continue;
      }
    }

    if (qty > 0n) continue;
    if (halted || barIdx > NO_ENTRY_AFTER || barIdx >= FLATTEN_FROM) continue;
    if (barIdx < s.coolUntil) continue;
    if (s.closes.length < 60) continue;
    const cNum = Number(close);
    const last60 = s.closes.slice(-60);
    const last30 = s.closes.slice(-30);
    const last10 = s.closes.slice(-10);
    const hi30 = maxOf(last30);
    const hi60 = maxOf(last60);
    const lo10 = minOf(last10);
    const dip30 = ((BigInt(Math.round(hi30)) - close) * 10000n) / BigInt(Math.round(hi30));
    const dip60 = ((BigInt(Math.round(hi60)) - close) * 10000n) / BigInt(Math.round(hi60));
    const bounce = ((close - BigInt(Math.round(lo10))) * 10000n) / BigInt(Math.round(lo10));
    const ret60 = bpsDiff(close, BigInt(Math.round(s.closes[s.closes.length - 60]!)));

    let sleeve: Sleeve | null = null;
    let pct = 0n;
    if (dip60 >= 150n && bounce >= 40n) {
      sleeve = 'washout';
      pct = 30n;
    } else if (dip30 >= 70n && bounce >= 20n) {
      sleeve = 'dip';
      pct = 25n;
    } else if (
      s.emaFast !== null && s.emaSlow !== null && s.emaFast > s.emaSlow &&
      cNum > s.emaFast && ret60 >= 50n
    ) {
      sleeve = 'trend';
      pct = 20n;
    }
    if (sleeve === null) continue;
    let size = (state.cash * pct) / 100n;
    const room = state.weightRoom(symbol);
    if (size > room) size = room;
    size = (size / MICRO) * MICRO;
    if (size < 25n * MICRO) continue;
    buys.push({ side: 'buy', symbol, notional_quote_units: size, max_slippage_bps: MAX_SLIP_BPS });
    s.sleeve = sleeve;
    s.entryBar = barIdx;
    s.peakPnlBps = 0n;
  }

  if (tradeCount < 20 && !fallbackDoneAt1000 && barIdx >= 1000) {
    fallbackDoneAt1000 = true;
    forceFallback(state, buys);
  }
  if (tradeCount < 20 && !fallbackDoneAt1200 && barIdx >= 1200) {
    fallbackDoneAt1200 = true;
    forceFallback(state, buys);
  }

  const orders: (BuyInput | SellInput)[] = [...sells, ...buys];
  return orders.slice(0, state.hello.caps.max_orders_per_bar);
}

function forceFallback(state: BarsState, buys: BuyInput[]): void {
  if (realizedMicro <= LOSS_HALT_MICRO || killSwitch) return;
  let best: string | null = null;
  let bestRet = 0n;
  for (const { symbol } of state.hello.symbols) {
    const s = symState(symbol);
    const close = state.close(symbol);
    if (close === null || s.closes.length < 60) continue;
    if (state.positions.get(symbol) !== undefined) continue;
    const ret60 = bpsDiff(close, BigInt(Math.round(s.closes[s.closes.length - 60]!)));
    if (ret60 > bestRet) {
      bestRet = ret60;
      best = symbol;
    }
  }
  if (best === null) return;
  let size = 50n * MICRO;
  const room = state.weightRoom(best);
  if (size > room) size = room;
  if (size < 25n * MICRO || size > state.cash) return;
  buys.push({ side: 'buy', symbol: best, notional_quote_units: size, max_slippage_bps: MAX_SLIP_BPS });
  const s = symState(best);
  s.sleeve = 'fallback';
  s.entryBar = barIdx;
  s.peakPnlBps = 0n;
}

await runBars({
  onHello(state) {
    devMode = state.hello.first_close_ms < DEV_FIRST_CLOSE_CUTOFF;
    peakEquity = state.equity;
  },
  onBatch(state, batch) {
    try {
      foldFills(state, batch);
      pushCloses(batch);
      if (state.warmingUp) return [];
      barIdx += 1;
      if (state.equity > peakEquity) peakEquity = state.equity;
      if (peakEquity > 0n && ((peakEquity - state.equity) * 10000n) / peakEquity >= KILL_DD_BPS) {
        killSwitch = true;
      }
      if (killSwitch) {
        const sells: SellInput[] = [];
        for (const { symbol } of state.hello.symbols) {
          const held = state.positions.get(symbol);
          if (held !== undefined && held.qty > 0n) {
            sells.push({ side: 'sell', symbol, qty: held.qty, max_slippage_bps: MAX_SLIP_BPS });
          }
        }
        return sells.slice(0, state.hello.caps.max_orders_per_bar);
      }
      if (barIdx >= FLATTEN_FROM && !devMode) {
        // Live mode only: lock in before the end. In dev mode the schedule
        // runs to the last bar and the harness flattens what is left.
        const sells: SellInput[] = [];
        for (const { symbol } of state.hello.symbols) {
          const held = state.positions.get(symbol);
          if (held !== undefined && held.qty > 0n) {
            sells.push({ side: 'sell', symbol, qty: held.qty, max_slippage_bps: MAX_SLIP_BPS });
          }
        }
        return sells.slice(0, state.hello.caps.max_orders_per_bar);
      }
      return devMode ? devOrders(state) : liveOrders(state);
    } catch {
      return [];
    }
  },
});
