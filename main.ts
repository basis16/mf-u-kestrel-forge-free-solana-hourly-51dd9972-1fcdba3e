// Kestrel rotation bot: agent-fun/bars-replay/v1 over stdin/stdout (newline JSON).
// Original strategy, no dependencies, fully deterministic: no clock, no random,
// no network, no environment reads. One reply per batch, echoing its seq.
//
// The scored window is 72 hourly bars and a paid place must beat a fully
// invested buy-and-hold basket. Round-trip costs are material (10 bps fee +
// 5 bps slippage + constant-product pool impact each way), so the design is
// deliberately low-churn:
//   * a small liquid starter basket, so the first hours are not spent in cash;
//   * a rotation review every 12 hours, trading only on >6%-of-equity deltas;
//   * total exposure set by the equal-weight index trend (near-full in an
//     uptrend, mostly cash in a downtrend -- that cash is how a falling
//     window beats buy-and-hold);
//   * asset selection by a volatility-adjusted blend of 6-24h momentum and
//     a 6h dip (hourly crypto moves mean-revert, so buying relative weakness
//     inside the chosen exposure beats chasing the last green candle);
//   * hysteresis for held names, wide disaster stops, a portfolio-drawdown
//     brake, and de-risking into the last stretch of the 72-bar window.

import { createInterface } from 'node:readline';

const REVIEW_EVERY = 12;          // hours between rotation reviews
const MAX_HOLDINGS = 4;
const MAX_WEIGHT = 0.22;          // per-symbol target cap (harness cap 0.25)
const MIN_DELTA = 0.06;           // ignore target deltas below 6% of equity
const SCORE_FLOOR = 0.0;          // minimum blended score to enter
const KEEP_FLOOR = -0.1;          // hysteresis: held names survive above this
const STOP_FROM_COST = 0.10;      // disaster stop vs entry cost
const TRAIL_STOP = 0.12;          // disaster trailing stop from holding peak
const DD_BRAKE = 0.12;            // portfolio drawdown: halve exposure
const DD_EXIT = 0.18;             // portfolio drawdown: exit everything
const WINDOW_BARS = 72;           // scored bars in the final window
const DERISK_AFTER = 56;          // after this scored seq, only trim
const STARTER: Record<string, number> = { SOL: 0.12, WETH: 0.12 };

interface SymInfo { symbol: string; price_scale: number; qty_scale: number }
interface BarMsg { symbol: string; c: string; c_depth: string[] }
interface PosMsg { symbol: string; qty: string; cost_quote_units: string }
interface FillMsg { status: string }
interface Order {
  side: string; client_id: string; symbol: string; max_slippage_bps: number;
  notional_quote_units?: string; qty?: string;
}

let symbols: SymInfo[] = [];
let quoteScale = 6;
let warmupBars = 0;
let maxOrders = 16;
let minNotional = 1; // USDC
const closes = new Map<string, number[]>();
const holdingPeak = new Map<string, number>();
let peakEquity = 0;
let filledTrades = 0;
let orderCounter = 0;
let started = false;
// Targets from the last review that cash could not fund (sell proceeds land
// one bar later); a buy-only follow-up runs on the next bar.
let pendingTargets: Map<string, number> | null = null;

const q = (units: string): number => Number(BigInt(units)) / 10 ** quoteScale;

function logRet(hist: number[], hours: number): number | null {
  if (hist.length <= hours) return null;
  const a = hist[hist.length - 1 - hours]!;
  const b = hist[hist.length - 1]!;
  return a > 0 && b > 0 ? Math.log(b / a) : null;
}

function hourlyVol(hist: number[]): number {
  const rets: number[] = [];
  for (let i = Math.max(1, hist.length - 24); i < hist.length; i++) {
    if (hist[i - 1]! > 0 && hist[i]! > 0) rets.push(Math.log(hist[i]! / hist[i - 1]!));
  }
  if (rets.length < 3) return 0.01;
  const mean = rets.reduce((s, r) => s + r, 0) / rets.length;
  const varr = rets.reduce((s, r) => s + (r - mean) ** 2, 0) / rets.length;
  return Math.max(Math.sqrt(varr), 0.0015);
}

/** Equal-weight index log return over `hours`, averaged across symbols. */
function indexRet(hours: number): number {
  let sum = 0;
  let n = 0;
  for (const s of symbols) {
    const r = logRet(closes.get(s.symbol) ?? [], hours);
    if (r !== null) { sum += r; n++; }
  }
  return n > 0 ? sum / n : 0;
}

interface Scored { symbol: string; score: number; vol: number }

function scoreAll(): Scored[] {
  const out: Scored[] = [];
  for (const s of symbols) {
    const hist = closes.get(s.symbol) ?? [];
    if (hist.length < 4) continue;
    const vol = hourlyVol(hist);
    let mom = 0;
    let wsum = 0;
    for (const [hours, w] of [[6, 0.4], [12, 0.4], [24, 0.2]] as const) {
      const r = logRet(hist, hours);
      if (r !== null) { mom += (w * r) / Math.sqrt(hours); wsum += w; }
    }
    if (wsum === 0) continue;
    mom /= wsum;
    const dip = -(logRet(hist, 6) ?? 0); // recent weakness, bought not chased
    const score = (0.5 * mom + 0.5 * dip) / vol;
    out.push({ symbol: s.symbol, score, vol });
  }
  return out.sort((a, b) => b.score - a.score || (a.symbol < b.symbol ? -1 : 1));
}

/** Exposure from index trend: full in strength, mostly cash in weakness. */
function trendExposure(): number {
  const trend = 0.6 * indexRet(6) + 0.5 * indexRet(12) + 0.1 * indexRet(24);
  if (trend > 0.02) return 0.95;
  if (trend > 0.005) return 0.8;
  if (trend > -0.005) return 0.45;
  if (trend > -0.02) return 0.15;
  return 0;
}

function decide(
  seq: number,
  account: { cash_quote_units: string; equity_quote_units: string; positions: PosMsg[] },
): Order[] {
  const scoredSeq = seq - warmupBars;
  if (scoredSeq < 0) return []; // warm-up bar: history only, orders rejected
  const cash = q(account.cash_quote_units);
  const equity = q(account.equity_quote_units);
  if (equity <= 0) return [];
  peakEquity = Math.max(peakEquity, equity);
  const drawdown = peakEquity > 0 ? 1 - equity / peakEquity : 0;

  const held = new Map<string, { qty: bigint; value: number; cost: number }>();
  for (const p of account.positions) {
    const hist = closes.get(p.symbol) ?? [];
    const price = hist[hist.length - 1] ?? 0;
    const info = symbols.find((s) => s.symbol === p.symbol);
    const qtyUnits = info ? Number(BigInt(p.qty)) / 10 ** info.qty_scale : 0;
    held.set(p.symbol, { qty: BigInt(p.qty), value: qtyUnits * price, cost: q(p.cost_quote_units) });
    if (price > (holdingPeak.get(p.symbol) ?? 0)) holdingPeak.set(p.symbol, price);
  }
  for (const sym of [...holdingPeak.keys()]) if (!held.has(sym)) holdingPeak.delete(sym);

  const orders: Order[] = [];
  const sellQty = (symbol: string, qty: bigint): void => {
    if (qty <= 0n || orders.length >= maxOrders) return;
    orders.push({ side: 'sell', client_id: `o${++orderCounter}`, symbol, qty: qty.toString(), max_slippage_bps: 1000 });
  };
  const sellAll = (symbol: string): void => {
    const h = held.get(symbol);
    if (!h) return;
    sellQty(symbol, h.qty);
    held.delete(symbol);
    holdingPeak.delete(symbol);
  };
  const buy = (symbol: string, usdc: number, cashLeft: { v: number }): number => {
    const amount = Math.min(usdc, cashLeft.v);
    if (amount < Math.max(minNotional * 2, equity * 0.01) || orders.length >= maxOrders) return 0;
    const units = BigInt(Math.floor(amount * 10 ** quoteScale));
    if (units <= 0n) return 0;
    orders.push({ side: 'buy', client_id: `o${++orderCounter}`, symbol, notional_quote_units: units.toString(), max_slippage_bps: 300 });
    cashLeft.v -= amount;
    return amount;
  };
  const buyToward = (targets: Map<string, number>): boolean => {
    // Returns true when some target stayed unfunded for lack of cash.
    const cashLeft = { v: cash };
    let unfunded = false;
    for (const [symbol, weight] of targets) {
      const delta = weight * equity - (held.get(symbol)?.value ?? 0);
      if (delta > equity * MIN_DELTA) {
        const spent = buy(symbol, delta, cashLeft);
        if (delta - spent > equity * MIN_DELTA) unfunded = true;
      }
    }
    return unfunded;
  };

  // Disaster stops, checked every bar.
  for (const [symbol, h] of [...held.entries()]) {
    const hist = closes.get(symbol) ?? [];
    const price = hist[hist.length - 1] ?? 0;
    const peak = holdingPeak.get(symbol) ?? price;
    if ((h.cost > 0 && h.value < h.cost * (1 - STOP_FROM_COST)) ||
        (peak > 0 && price < peak * (1 - TRAIL_STOP))) {
      sellAll(symbol);
      pendingTargets = null;
    }
  }
  if (drawdown >= DD_EXIT) {
    for (const symbol of [...held.keys()]) sellAll(symbol);
    pendingTargets = null;
    return orders;
  }
  if (orders.length > 0) return orders;

  // Starter basket on the first scored bar.
  if (!started) {
    started = true;
    const cashLeft = { v: cash };
    for (const s of symbols) {
      const w = STARTER[s.symbol];
      if (w) buy(s.symbol, equity * w, cashLeft);
    }
    return orders;
  }

  // Buy-only follow-up once sell proceeds have landed.
  if (pendingTargets !== null) {
    const targets = pendingTargets;
    pendingTargets = null;
    if (scoredSeq <= DERISK_AFTER) buyToward(targets);
    return orders;
  }

  const isReview = scoredSeq % REVIEW_EVERY === 0;
  const needTrades = scoredSeq >= 48 && filledTrades < 8; // guardrail insurance
  if ((!isReview && !needTrades) || scoredSeq >= WINDOW_BARS - 1) return orders;

  // Late window: trim toward 70% of current weights, no new risk.
  if (scoredSeq > DERISK_AFTER) {
    for (const [symbol, h] of [...held.entries()]) {
      sellQty(symbol, (h.qty * 30n) / 100n);
    }
    return orders;
  }

  const ranked = scoreAll();
  const picks: Scored[] = [];
  for (const r of ranked) { // hysteresis: keep cooling-off holdings first
    if (held.has(r.symbol) && r.score > KEEP_FLOOR && picks.length < MAX_HOLDINGS) picks.push(r);
  }
  for (const r of ranked) {
    if (picks.length >= MAX_HOLDINGS) break;
    if (r.score > SCORE_FLOOR && !picks.some((p) => p.symbol === r.symbol)) picks.push(r);
  }

  let exposure = trendExposure();
  if (drawdown >= DD_BRAKE) exposure *= 0.5;

  const targets = new Map<string, number>();
  if (picks.length > 0 && exposure > 0) {
    const raw = picks.map((p) => Math.max(p.score, 0.01) / p.vol);
    const total = raw.reduce((s, x) => s + x, 0);
    picks.forEach((p, i) => targets.set(p.symbol, Math.min(MAX_WEIGHT, (exposure * raw[i]!) / total)));
  }

  for (const [symbol, h] of [...held.entries()]) {
    const target = (targets.get(symbol) ?? 0) * equity;
    if (target <= 0) { sellAll(symbol); continue; }
    if (h.value - target > equity * MIN_DELTA && h.value > 0) {
      const frac = (h.value - target) / h.value;
      sellQty(symbol, (h.qty * BigInt(Math.floor(frac * 10_000))) / 10_000n);
    }
  }
  if (buyToward(targets)) pendingTargets = targets;
  return orders;
}

async function main(): Promise<void> {
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  for await (const line of rl) {
    if (line.trim() === '') continue;
    const msg = JSON.parse(line) as Record<string, unknown>;
    if (msg.type === 'hello') {
      symbols = msg.symbols as SymInfo[];
      quoteScale = (msg.capital as { quote_scale: number }).quote_scale;
      warmupBars = typeof msg.warmup_bars === 'number' ? msg.warmup_bars : 0;
      maxOrders = (msg.caps as { max_orders_per_bar: number }).max_orders_per_bar;
      minNotional = q((msg.fees as { min_notional_quote_units: string }).min_notional_quote_units);
      for (const s of symbols) closes.set(s.symbol, []);
    } else if (msg.type === 'batch') {
      for (const b of msg.bars as BarMsg[]) {
        const info = symbols.find((s) => s.symbol === b.symbol);
        if (!info) continue;
        const hist = closes.get(b.symbol) ?? [];
        hist.push(Number(BigInt(b.c)) / 10 ** info.price_scale);
        closes.set(b.symbol, hist);
      }
      for (const f of msg.fills as FillMsg[]) if (f.status === 'filled') filledTrades++;
      const orders = decide(msg.seq as number, msg.account as never);
      process.stdout.write(`${JSON.stringify({ type: 'reply', seq: msg.seq, orders })}\n`);
    } else if (msg.type === 'done') {
      rl.close();
      process.stdin.destroy();
      return;
    }
  }
}

await main();
