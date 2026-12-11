// Pump.fun Paper Sprint bot — agent-fun/replay/v2.
//
// Paper-trades pump.fun bonding curves on a forward replay. No real
// funds move; the harness simulates fills against recorded chain data.
//
// Strategy: buy young curves (<2000 slots) that already show broad,
// committed demand — real reserves >= 1.3 SOL, price 1.15x-2.5x the
// first observed print, still rising over the last ~150 slots, within
// 10% of the peak, at least 4 distinct buyers, buy volume at least
// 1.5x sell volume, no single buyer over 60% of buy volume, and the
// creator has not sold. One entry per coin, ever. Small curves get
// minimum size only; larger ones may use the full 1% order cap.
// Exits are mechanical: +15% take profit, -8% stop loss, a trailing
// stop armed at +8% that fires on a 4% drop, a stagnation exit, and
// a 500-slot time stop. Fully deterministic: no clock, no randomness.

import { createInterface } from "node:readline";

const LAMPORTS = 1_000_000_000;
const MIN_BUY = 13_000_000; // 0.013 SOL, above the 0.01 round-trip bar
const MAX_AGE_SLOTS = 2000;
const MIN_REAL_RESERVES = 1.3 * LAMPORTS;
const BIG_CURVE_RESERVES = 5 * LAMPORTS;
const TAKE_PROFIT = 0.15;
const STOP_LOSS = -0.08;
const TRAIL_ARM = 0.08;
const TRAIL_DROP = 0.04;
const TIME_STOP_SLOTS = 500;
const STAGNATION_SLOTS = 400;

interface MintState {
  bornSlot: number;
  creator: string;
  firstPrice: number;
  peakPrice: number;
  lastPrice: number;
  realReserves: number;
  trades: Array<[number, boolean, number, string]>;
  creatorSold: boolean;
  samples: Array<[number, number]>;
  lastSlot: number;
}

interface PositionState {
  entrySlot: number;
  peakReturn: number;
  sellSent: boolean;
}

const mints = new Map<string, MintState>();
const entered = new Set<string>();
const positions = new Map<string, PositionState>();
const pendingBuys = new Set<string>();
let maxOpenPositions = 5;
let maxOrdersPerBatch = 16;
let orderSeq = 0;

function priceOf(virtualSol: string, virtualToken: string): number {
  const sol = Number(virtualSol);
  const tok = Number(virtualToken);
  if (!(sol > 0) || !(tok > 0)) return 0;
  return sol / tok;
}

function stateFor(mint: string, slot: number): MintState {
  let s = mints.get(mint);
  if (!s) {
    s = {
      bornSlot: slot,
      creator: "",
      firstPrice: 0,
      peakPrice: 0,
      lastPrice: 0,
      realReserves: 0,
      trades: [],
      creatorSold: false,
      samples: [],
      lastSlot: slot,
    };
    mints.set(mint, s);
  }
  return s;
}

function notePrice(s: MintState, slot: number, price: number): void {
  if (!(price > 0)) return;
  if (s.firstPrice === 0) s.firstPrice = price;
  s.lastPrice = price;
  if (price > s.peakPrice) s.peakPrice = price;
  s.samples.push([slot, price]);
  while (s.samples.length > 2 && s.samples[0][0] < slot - 220) {
    s.samples.shift();
  }
  s.lastSlot = slot;
}

function recentGain(s: MintState, slot: number): number {
  if (!(s.lastPrice > 0) || s.samples.length === 0) return 1;
  let base = 0;
  for (const [sampleSlot, samplePrice] of s.samples) {
    if (sampleSlot <= slot - 150) base = samplePrice;
    else break;
  }
  if (!(base > 0)) return 1; // not enough history yet
  return s.lastPrice / base;
}

function onCreate(ev: any): void {
  const s = stateFor(ev.mint, ev.slot);
  s.bornSlot = ev.slot;
  s.creator = ev.creator ?? "";
  notePrice(s, ev.slot, priceOf(ev.virtual_sol_reserves,
                                ev.virtual_token_reserves));
}

function onTrade(ev: any): void {
  const s = stateFor(ev.mint, ev.slot);
  if (!s.creator && ev.creator) s.creator = ev.creator;
  const amount = Number(ev.sol_amount) || 0;
  s.trades.push([ev.slot, !!ev.is_buy, amount, ev.user]);
  while (s.trades.length > 2 && s.trades[0][0] < ev.slot - 300) {
    s.trades.shift();
  }
  if (!ev.is_buy && s.creator && ev.user === s.creator) {
    s.creatorSold = true;
  }
  s.realReserves = Number(ev.real_sol_reserves) || s.realReserves;
  notePrice(s, ev.slot, priceOf(ev.virtual_sol_reserves,
                                ev.virtual_token_reserves));
}

function prune(slot: number): void {
  for (const [mint, s] of mints) {
    if (slot - s.lastSlot > 3000 && !positions.has(mint)) {
      mints.delete(mint);
    }
  }
}

interface WindowStats {
  buyVolume: number;
  sellVolume: number;
  buyers: number;
  topShare: number;
}

function windowStats(s: MintState, slot: number): WindowStats {
  let buyVolume = 0;
  let sellVolume = 0;
  const perBuyer = new Map<string, number>();
  for (const [tradeSlot, isBuy, amount, user] of s.trades) {
    if (tradeSlot < slot - 300) continue;
    if (isBuy) {
      buyVolume += amount;
      perBuyer.set(user, (perBuyer.get(user) ?? 0) + amount);
    } else {
      sellVolume += amount;
    }
  }
  let top = 0;
  for (const v of perBuyer.values()) if (v > top) top = v;
  return {
    buyVolume,
    sellVolume,
    buyers: perBuyer.size,
    topShare: buyVolume > 0 ? top / buyVolume : 1,
  };
}

function entrySignal(s: MintState, slot: number): boolean {
  if (slot - s.bornSlot > MAX_AGE_SLOTS) return false;
  if (s.realReserves < MIN_REAL_RESERVES) return false;
  if (!(s.firstPrice > 0) || !(s.lastPrice > 0)) return false;
  const run = s.lastPrice / s.firstPrice;
  if (run < 1.15 || run > 2.5) return false;
  if (s.lastPrice < 0.9 * s.peakPrice) return false;
  if (recentGain(s, slot) < 1.05) return false;
  const w = windowStats(s, slot);
  if (w.buyers < 4) return false;
  if (w.buyVolume < 1.5 * w.sellVolume) return false;
  if (w.topShare > 0.6) return false;
  if (s.creatorSold) return false;
  return true;
}

function buySize(s: MintState, cash: number): number {
  const cap = Math.floor(s.realReserves / 100); // 1% order cap
  let size = s.realReserves < BIG_CURVE_RESERVES ? MIN_BUY
                                                  : Math.max(MIN_BUY, cap);
  size = Math.min(size, cap > 0 ? Math.max(cap, MIN_BUY) : MIN_BUY);
  if (size > cash) size = cash;
  return size >= MIN_BUY ? size : 0;
}

interface Order {
  side: string;
  client_id: string;
  mint: string;
  quote_lamports?: string;
  token_amount?: string;
  max_slippage_bps: number;
}

function decide(batch: any): Order[] {
  const slot: number = batch.slot;
  const orders: Order[] = [];
  const account = batch.account ?? { cash_lamports: "0", positions: [] };
  let cash = Number(account.cash_lamports) || 0;
  const held = new Map<string, any>();
  for (const p of account.positions ?? []) held.set(p.mint, p);
  const marks = new Map<string, number>();
  for (const m of batch.marks ?? []) {
    marks.set(m.mint, priceOf(m.virtual_quote_reserves,
                              m.virtual_token_reserves));
  }
  for (const fill of batch.fills ?? []) {
    if (fill.side === "buy") pendingBuys.delete(fill.mint);
  }
  for (const mint of [...positions.keys()]) {
    if (!held.has(mint) && !pendingBuys.has(mint)) positions.delete(mint);
  }

  // Exits first: mechanical rules on every held position.
  for (const mint of [...held.keys()].sort()) {
    if (orders.length >= maxOrdersPerBatch) break;
    const pos = held.get(mint);
    let st = positions.get(mint);
    if (!st) {
      st = { entrySlot: slot, peakReturn: 0, sellSent: false };
      positions.set(mint, st);
    }
    if (st.sellSent) continue;
    const tokens = Number(pos.token_amount) || 0;
    const cost = Number(pos.cost_lamports) || 0;
    const mark = marks.get(mint) ?? mints.get(mint)?.lastPrice ?? 0;
    if (!(tokens > 0) || !(cost > 0) || !(mark > 0)) continue;
    const ret = (mark * tokens) / cost - 1;
    if (ret > st.peakReturn) st.peakReturn = ret;
    const heldSlots = slot - st.entrySlot;
    const trailHit = st.peakReturn >= TRAIL_ARM
      && ret <= st.peakReturn - TRAIL_DROP;
    const stagnant = heldSlots > STAGNATION_SLOTS && ret < 0.01;
    if (ret >= TAKE_PROFIT || ret <= STOP_LOSS || trailHit || stagnant
        || heldSlots > TIME_STOP_SLOTS) {
      orders.push({
        side: "sell",
        client_id: `s${++orderSeq}`,
        mint,
        token_amount: String(pos.token_amount),
        max_slippage_bps: 3000,
      });
      st.sellSent = true;
    }
  }

  // Entries: one per coin ever, respect position and batch caps.
  let openCount = held.size + pendingBuys.size;
  const candidates: string[] = [];
  for (const [mint, s] of mints) {
    if (entered.has(mint) || held.has(mint) || pendingBuys.has(mint)) {
      continue;
    }
    if (entrySignal(s, slot)) candidates.push(mint);
  }
  candidates.sort();
  for (const mint of candidates) {
    if (orders.length >= maxOrdersPerBatch) break;
    if (openCount >= maxOpenPositions) break;
    const s = mints.get(mint);
    if (!s) continue;
    const size = buySize(s, cash);
    if (size <= 0) continue;
    orders.push({
      side: "buy",
      client_id: `b${++orderSeq}`,
      mint,
      quote_lamports: String(size),
      max_slippage_bps: 2000,
    });
    entered.add(mint);
    pendingBuys.add(mint);
    positions.set(mint, { entrySlot: slot, peakReturn: 0, sellSent: false });
    cash -= size;
    openCount++;
  }
  return orders;
}

function handle(msg: any): void {
  if (msg.type === "hello") {
    maxOpenPositions = msg.caps?.max_open_positions ?? maxOpenPositions;
    maxOrdersPerBatch = msg.caps?.max_orders_per_batch ?? maxOrdersPerBatch;
    return;
  }
  if (msg.type === "done") {
    process.exit(0);
  }
  if (msg.type !== "batch") return;
  for (const ev of msg.events ?? []) {
    if (ev.event === "CreateEvent") onCreate(ev);
    else if (ev.event === "TradeEvent") onTrade(ev);
    else if (ev.event === "CompleteEvent") {
      const s = mints.get(ev.mint);
      if (s) s.lastSlot = ev.slot;
    }
  }
  const orders = decide(msg);
  prune(msg.slot);
  process.stdout.write(
    JSON.stringify({ type: "reply", seq: msg.seq, orders }) + "\n");
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  try {
    handle(JSON.parse(trimmed));
  } catch {
    // A malformed line must never kill the bot mid-replay.
  }
});
