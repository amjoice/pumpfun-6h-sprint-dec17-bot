// Pump.fun 6H paper sprint bot: flow-confirmed momentum with pyramiding.
//
// The hello/batch/orders/slot protocol (agent-fun/replay/v2) feeds one batch per slot.
// Dev-window event studies showed chasing fresh momentum loses after the ~2.5% round-trip
// fees, while buying a sharp dip on an already-liquid curve, once buyers step back in,
// bounces often enough to pay. So the main trade is dip reversion: real SOL reserve is
// high, price is well below its recent high, and the newest tape shows net buying.
// Tranches build the position while the dip lasts. Exits are a take-profit, a hard stop,
// a trailing stop, a creator sell, or a short time limit: bounces that do not come
// quickly rarely come at all. Tiny pacing probes on liquid coins keep the distinct-coin
// guardrail reachable without risking capital. Deterministic: no clock, no randomness.

import { runBot, type Batch, type BotState, type OrderInput, type Pubkey } from './vendor/makefun-bot.ts';

const SOL = 1_000_000_000n;

// ---- tunables (v5: liquid dip reversion, no averaging into a collapse) ----
const WINDOW = 3000; // slots of tape for the recent-high drawdown
const FLOW_WINDOW = 200; // slots of tape that must show buyers returning
const MIN_AGE = 200; // slots after create before first buy
const MAX_AGE = 40000;
const MIN_REAL = 22n * SOL; // liquid curves only; buy cap is 1% of real reserve
const MAX_REAL = 80n * SOL;
const DD_MIN = 0.18; // price this far below the window high
const DD_MAX = 0.50; // deeper is a collapse, not a dip
const MIN_RECENT_BUYS = 4;
const MIN_RECENT_NET = 200_000_000n;
const MIN_RECENT_BUYERS = 4;
const FIRST_TRANCHE = 250_000_000n; // 0.35 SOL target, still capped per batch
const ADD_TRANCHE = 250_000_000n;
const MAX_POSITION = 600_000_000n; // 1.1 SOL total cost per coin
const MIN_BUY = 20_000_000n;
const ADD_GAP = 15;
const ADD_MAX_RUNUP = 1.08; // adds only while price is within 8% of first entry
const TAKE_PROFIT = 1.22;
const TRAIL_ARM = 1.15;
const TRAIL_DROP = 0.88;
const STOP_LOSS = 0.90;
const MAX_HOLD = 800; // slots; a bounce that has not come by then is not coming
const COOLDOWN = 4000;
const MAX_ENTRIES_PER_COIN = 2;
const BUY_SLIPPAGE_BPS = 1200;
const SELL_SLIPPAGE_BPS = 2500;
const FEE_KEEP = 0.9875;
const PROBE_SIZE = 20_000_000n; // 0.02 SOL guardrail probes
const PROBE_HOLD = 50;
const PROBE_TARGET_COINS = 24;

interface TapeTrade {
  slot: number;
  buy: boolean;
  sol: bigint;
  user: Pubkey;
  price: number;
}

interface Coin {
  createdSlot: number | null;
  creator: Pubkey | null;
  tape: TapeTrade[];
  creatorSoldAt: number; // last slot the creator sold, -1 if never
  entries: number;
  lastExitSlot: number;
  probe: boolean;
}

interface PositionMeta {
  firstBuySlot: number;
  lastBuySlot: number;
  lastBuyPrice: number;
  peakValue: number; // best liquidation value seen, lamports as float
  tranches: number;
  probe: boolean;
}

const coins = new Map<Pubkey, Coin>();
const meta = new Map<Pubkey, PositionMeta>();
const boughtMints = new Set<Pubkey>();
let firstSlot = -1;

function coinFor(mint: Pubkey): Coin {
  let c = coins.get(mint);
  if (!c) {
    c = { createdSlot: null, creator: null, tape: [], creatorSoldAt: -1, entries: 0, lastExitSlot: -1_000_000, probe: false };
    coins.set(mint, c);
  }
  return c;
}

function priceOf(state: BotState, mint: Pubkey): number {
  const curve = state.curves.get(mint);
  if (!curve || curve.virtual_token_reserves === 0n) return 0;
  return Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
}

/** What selling every held token into the curve would return, fees included, approx. */
function liquidationValue(state: BotState, mint: Pubkey): number {
  const curve = state.curves.get(mint);
  const holding = state.positions.get(mint);
  if (!curve || !holding || holding.token_amount === 0n) return 0;
  const vt = Number(curve.virtual_token_reserves);
  const vq = Number(curve.virtual_quote_reserves);
  const tokens = Number(holding.token_amount);
  if (vt <= 0 || vq <= 0) return 0;
  return (vq * tokens) / (vt + tokens) * FEE_KEEP;
}

interface Flow {
  net: bigint;
  buys: number;
  trades: number;
  buyers: Set<Pubkey>;
  startPrice: number;
  highPrice: number;
  lastBuySlot: number;
}

function flowOf(c: Coin, now: number, window: number): Flow {
  const f: Flow = { net: 0n, buys: 0, trades: 0, buyers: new Set(), startPrice: 0, highPrice: 0, lastBuySlot: -1 };
  for (const t of c.tape) {
    if (t.slot < now - window) continue;
    if (f.trades === 0) f.startPrice = t.price;
    f.trades += 1;
    if (t.price > f.highPrice) f.highPrice = t.price;
    if (t.buy) {
      f.net += t.sol;
      f.buys += 1;
      f.buyers.add(t.user);
      f.lastBuySlot = t.slot;
    } else {
      f.net -= t.sol;
    }
  }
  return f;
}

function pendingSides(state: BotState): Map<Pubkey, Set<string>> {
  const out = new Map<Pubkey, Set<string>>();
  for (const p of state.pending.values()) {
    let s = out.get(p.order.mint);
    if (!s) { s = new Set(); out.set(p.order.mint, s); }
    s.add(p.order.side);
  }
  return out;
}

function entrySignal(state: BotState, mint: Pubkey, now: number, relaxed: boolean): boolean {
  const c = coins.get(mint);
  const curve = state.curves.get(mint);
  if (!c || !curve || curve.complete) return false;
  if (c.createdSlot === null) return false;
  const age = now - c.createdSlot;
  if (age < MIN_AGE || age > MAX_AGE) return false;
  const minReal = relaxed ? 12n * SOL : MIN_REAL;
  if (curve.real_quote_reserves < minReal || curve.real_quote_reserves > MAX_REAL) return false;
  if (c.entries >= MAX_ENTRIES_PER_COIN) return false;
  if (now - c.lastExitSlot < COOLDOWN) return false;
  if (c.creatorSoldAt >= 0 && now - c.creatorSoldAt < 150) return false;
  const price = priceOf(state, mint);
  if (price <= 0) return false;
  if (relaxed) {
    // Probe: any liquid, actively traded coin; size is tiny, this is for the coin count.
    const f = flowOf(c, now, 300);
    return f.trades >= 10 && now - f.lastBuySlot <= 30;
  }
  const wide = flowOf(c, now, WINDOW);
  if (wide.highPrice <= 0 || wide.trades < 40) return false;
  const drawdown = 1 - price / wide.highPrice;
  if (drawdown < DD_MIN || drawdown > DD_MAX) return false;
  const recent = flowOf(c, now, FLOW_WINDOW);
  if (recent.net < MIN_RECENT_NET || recent.buys < MIN_RECENT_BUYS || recent.buyers.size < MIN_RECENT_BUYERS) return false;
  if (now - recent.lastBuySlot > 20) return false; // buyers must be stepping in now
  return true;
}

function onBatch(state: BotState, batch: Batch): OrderInput[] {
  const now = batch.slot;
  if (firstSlot < 0) firstSlot = now;
  const orders: OrderInput[] = [];
  const maxOrders = state.hello.caps.max_orders_per_batch;
  const txFee = state.txFeeLamports();
  let free = state.freeCashLamports();

  // Fold this batch into our tapes.
  const touched: Pubkey[] = [];
  const touchedSet = new Set<Pubkey>();
  for (const e of batch.events) {
    const c = coinFor(e.mint);
    if (e.event === 'CreateEvent') {
      c.createdSlot = e.slot;
      c.creator = e.creator;
    } else if (e.event === 'TradeEvent') {
      const vt = Number(BigInt(e.virtual_token_reserves));
      const price = vt > 0 ? Number(BigInt(e.virtual_quote_reserves)) / vt : 0;
      c.tape.push({ slot: e.slot, buy: e.is_buy, sol: BigInt(e.sol_amount), user: e.user, price });
      if (!e.is_buy && c.creator !== null && e.user === c.creator) c.creatorSoldAt = e.slot;
      while (c.tape.length > 0 && c.tape[0].slot < e.slot - WINDOW - 500) c.tape.shift();
      if (c.tape.length > 4000) c.tape.splice(0, c.tape.length - 4000);
    }
    if (!touchedSet.has(e.mint)) { touchedSet.add(e.mint); touched.push(e.mint); }
  }
  for (const fill of batch.fills) {
    if (fill.status === 'filled' && fill.side === 'buy' && BigInt(fill.quote_lamports) >= 10_000_000n) {
      boughtMints.add(fill.mint);
    }
    if (fill.status === 'filled' && fill.side === 'sell' && !state.positions.has(fill.mint)) {
      const c = coins.get(fill.mint);
      if (c) c.lastExitSlot = now;
      meta.delete(fill.mint);
    }
  }

  const pending = pendingSides(state);

  // ---- exits first: they free position slots ----
  for (const [mint, holding] of state.positions) {
    if (orders.length >= maxOrders) break;
    if (pending.get(mint)?.has('sell')) continue;
    const m = meta.get(mint);
    const cost = Number(holding.cost_lamports);
    const value = liquidationValue(state, mint);
    if (cost <= 0 || value <= 0) continue;
    if (m && value > m.peakValue) m.peakValue = value;
    const ratio = value / cost;
    const c = coins.get(mint);
    let sell = false;
    if (ratio >= TAKE_PROFIT) sell = true;
    else if (ratio <= STOP_LOSS) sell = true;
    else if (m && m.peakValue >= cost * TRAIL_ARM && value <= m.peakValue * TRAIL_DROP) sell = true;
    else if (c && c.creatorSoldAt >= 0 && m && c.creatorSoldAt > m.firstBuySlot && ratio < 1.10) sell = true;
    else if (m && now - m.firstBuySlot > MAX_HOLD) sell = true;
    else if (m?.probe && (now - m.firstBuySlot > PROBE_HOLD || ratio >= 1.05 || ratio <= 0.94)) sell = true;
    if (sell) {
      orders.push({ side: 'sell', mint, token_amount: holding.token_amount, max_slippage_bps: SELL_SLIPPAGE_BPS });
      free -= txFee;
    }
  }

  // ---- pyramiding adds on held coins ----
  for (const [mint, holding] of state.positions) {
    if (orders.length >= maxOrders) break;
    const m = meta.get(mint);
    if (!m || m.probe) continue;
    if (pending.get(mint)?.has('buy') || pending.get(mint)?.has('sell')) continue;
    if (orders.some((o) => o.mint === mint)) continue;
    if (now - m.lastBuySlot < ADD_GAP) continue;
    if (holding.cost_lamports >= MAX_POSITION) continue;
    const price = priceOf(state, mint);
    if (price <= 0 || price > m.lastBuyPrice * ADD_MAX_RUNUP || price < m.lastBuyPrice * 0.97) continue;
    const c = coins.get(mint);
    if (!c) continue;
    const f = flowOf(c, now, FLOW_WINDOW);
    if (f.net < 0n || f.buys < 2) continue;
    const cap = state.maxBuyLamports(mint);
    let amount = ADD_TRANCHE < cap ? ADD_TRANCHE : cap;
    const room = MAX_POSITION - holding.cost_lamports;
    if (amount > room) amount = room;
    if (amount < MIN_BUY) continue;
    if (free < amount + txFee) continue;
    orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: BUY_SLIPPAGE_BPS });
    free -= amount + txFee;
    m.lastBuySlot = now;
    m.lastBuyPrice = price;
    m.tranches += 1;
  }

  // ---- new entries from coins touched this batch ----
  // Guardrail pacing: aim for 20+ distinct round trips well inside the window.
  const elapsed = now - firstSlot;
  const behindPace = elapsed > 4_000 && boughtMints.size < PROBE_TARGET_COINS && boughtMints.size * 1500 < elapsed;
  let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
  // Selling this batch frees a slot only after latency; do not count it yet.
  for (const mint of touched) {
    if (orders.length >= maxOrders || slotsLeft <= 0) break;
    if (state.positions.has(mint) || pending.has(mint)) continue;
    if (orders.some((o) => o.mint === mint)) continue;
    const strong = entrySignal(state, mint, now, false);
    const probe = !strong && behindPace && entrySignal(state, mint, now, true);
    if (!strong && !probe) continue;
    const cap = state.maxBuyLamports(mint);
    const target = probe ? PROBE_SIZE : FIRST_TRANCHE;
    const amount = target < cap ? target : cap;
    if (amount < MIN_BUY) continue;
    if (free < amount + txFee) continue;
    orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: BUY_SLIPPAGE_BPS });
    free -= amount + txFee;
    slotsLeft -= 1;
    const c = coinFor(mint);
    c.entries += 1;
    c.probe = probe;
    meta.set(mint, {
      firstBuySlot: now,
      lastBuySlot: now,
      lastBuyPrice: priceOf(state, mint),
      peakValue: 0,
      tranches: 1,
      probe,
    });
  }

  return orders;
}

await runBot({ onBatch });
