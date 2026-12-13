// Dip buyer for the pump.fun 6h paper sprint (agent-fun/replay/v2).
//
// The dev window taught a hard lesson: buying the opening pump loses —
// almost every fresh launch dumps within slots of its first trades, and no
// opening-tape feature separates the few runners from the dumpers. So this
// bot does the opposite: it waits for the dump, then buys the bounce.
//
// Entry: a mint is bought once its price has retraced at least 22% from its
// peak since create (age 3..60 slots), fresh buying has resumed in the last
// 10 slots (at least two distinct non-creator buyers, positive net flow),
// and the creator has not sold.
// Exit: cut fast at -5%, otherwise ride the bounce with a trailing stop
// (arms at +8%, exits on a 4% fall from the best value), never hold past
// 120 slots, leave at once on a creator sell or a stale tape. No fixed take
// profit: the few real runners pay for the many small cuts.
//
// Determinism: every decision is a pure function of the batches the harness
// feeds us (slot numbers, reserves, fills). No clock, no randomness, no I/O,
// so the two replay executions log identical actions.

import { runBot, BPS, type BotState, type Batch, type OrderInput, type Pubkey } from './vendor/makefun-bot.ts';

// ---- knobs (tuned against the dev window with grade-local) -----------------

const STAKE = 40_000_000n; // 0.04 SOL per mint: small enough to rotate across 20+ mints
const MIN_BUY = 10_000_000n; // 0.01 SOL: the guardrail's minimum round trip
const MIN_AGE = 3; // youngest age (slots since create) at which a buy may be decided
const MAX_AGE = 60; // oldest age at which a first buy may still be decided
const RETRACE_BPS = 2200; // price must be at least 22% under its peak since create
const RECENT_WINDOW = 10; // fresh-buying window, in slots
const MIN_RECENT_BUYERS = 2; // distinct non-creator buyers in the recent window
const MIN_REAL_SOL = 100_000_000n; // curve must hold at least 0.1 real SOL
const SL_BPS = 500; // stop loss: -5% under cost
const TRAIL_ARM_BPS = 800; // trailing stop arms once the position is +8%
const TRAIL_BPS = 400; // ... then exit on a 4% fall from its best value
const MAX_HOLD = 120; // never hold longer than 120 slots
const STALE_SLOTS = 15; // exit when no trade has hit the coin for 15 slots
const BUY_SLIPPAGE_BPS = 10_000;
const SELL_SLIPPAGE_BPS = 10_000;

// Curve fees on every trade: protocol 95 bps + creator 30 bps.
const FEE_BPS = 125n;

/** What selling `tokens` against reserves (vq, vt) pays after curve fees. */
function sellValue(tokens: bigint, vq: bigint, vt: bigint): bigint {
  if (tokens <= 0n || vt <= 0n) return 0n;
  const gross = (tokens * vq) / (vt + tokens);
  return gross - (gross * FEE_BPS + BPS - 1n) / BPS;
}

/**
 * How far the price (vq/vt) sits under a peak price (peakVq/peakVt), in bps.
 * Cross-multiplied so no floats are needed; 0 when at or above the peak.
 */
function retraceBps(vq: bigint, vt: bigint, peakVq: bigint, peakVt: bigint): bigint {
  if (vt <= 0n || peakVq <= 0n || peakVt <= 0n) return 0n;
  const peakScaled = peakVq * vt;
  const nowScaled = vq * peakVt;
  if (nowScaled >= peakScaled) return 0n;
  return ((peakScaled - nowScaled) * BPS) / peakScaled;
}

interface Tick {
  slot: number;
  isBuy: boolean;
  sol: bigint;
  user: Pubkey;
}

interface Coin {
  mint: Pubkey;
  createSlot: number;
  creator: Pubkey;
  vq0: bigint;
  vt0: bigint;
  /** Highest price (as a vq/vt pair) seen since create. */
  peakVq: bigint;
  peakVt: bigint;
  devSold: boolean;
  lastTradeSlot: number;
  /** Trades of the last RECENT_WINDOW slots (older ones pruned as new ones come). */
  recent: Tick[];
  /** Never buy this mint again (exited, filtered out, or completed). */
  done: boolean;
}

interface Held {
  openedSlot: number;
  /** Tx fees paid on this position's fills, added to the cost basis. */
  txPaid: bigint;
  /** Best net value seen so far (for the trailing stop). */
  best: bigint;
}

const coins = new Map<Pubkey, Coin>();
const held = new Map<Pubkey, Held>();
/** Mints with a sell already in flight (don't double-sell). */
const selling = new Set<Pubkey>();

function hasPending(state: BotState, mint: Pubkey, side: 'buy' | 'sell'): boolean {
  for (const p of state.pending.values()) {
    if (p.order.mint === mint && p.order.side === side) return true;
  }
  return false;
}

/** Fold this batch's events into the per-mint tape. */
function readEvents(batch: Batch): void {
  for (const e of batch.events) {
    if (e.event === 'CreateEvent') {
      const vq = BigInt(e.virtual_quote_reserves);
      const vt = BigInt(e.virtual_token_reserves);
      coins.set(e.mint, {
        mint: e.mint,
        createSlot: e.slot,
        creator: e.creator,
        vq0: vq,
        vt0: vt,
        peakVq: vq,
        peakVt: vt,
        devSold: false,
        lastTradeSlot: e.slot,
        recent: [],
        done: false,
      });
    } else if (e.event === 'TradeEvent') {
      const c = coins.get(e.mint);
      if (c === undefined) continue;
      const sol = BigInt(e.sol_amount);
      const vq = BigInt(e.virtual_quote_reserves);
      const vt = BigInt(e.virtual_token_reserves);
      // The peak is the highest price seen since create (cross-multiplied).
      if (vq * c.peakVt > c.peakVq * vt) {
        c.peakVq = vq;
        c.peakVt = vt;
      }
      c.lastTradeSlot = e.slot;
      if (e.is_buy) {
        if (e.user === c.creator) {
          // Creator buying is not crowd momentum; it still counts as a tick.
        }
      } else if (e.user === c.creator) {
        c.devSold = true;
      }
      c.recent.push({ slot: e.slot, isBuy: e.is_buy, sol, user: e.user });
      // Prune ticks older than the recent window (events arrive in slot order).
      let drop = 0;
      while (drop < c.recent.length && c.recent[drop]!.slot < e.slot - RECENT_WINDOW) drop++;
      if (drop > 0) c.recent.splice(0, drop);
    } else {
      // CompleteEvent: the curve migrated, the tradable life is over.
      const c = coins.get(e.mint);
      if (c !== undefined) c.done = true;
    }
  }
}

/** Net buy flow and distinct non-creator buyers in the coin's recent window. */
function recentFlow(c: Coin, slot: number): { net: bigint; buyers: number } {
  const from = slot - RECENT_WINDOW;
  let net = 0n;
  const buyers = new Set<Pubkey>();
  for (const t of c.recent) {
    if (t.slot <= from) continue;
    if (t.isBuy) {
      net += t.sol;
      if (t.user !== c.creator) buyers.add(t.user);
    } else {
      net -= t.sol;
    }
  }
  return { net, buyers: buyers.size };
}

/** Does this mint's tape clear the dip-entry bar right now? */
function entryOk(state: BotState, c: Coin): boolean {
  if (c.done) return false;
  const age = state.slot - c.createSlot;
  if (age < MIN_AGE || age > MAX_AGE) {
    if (age > MAX_AGE) c.done = true; // its entry window has passed for good
    return false;
  }
  if (c.devSold) {
    c.done = true;
    return false;
  }
  const curve = state.curves.get(c.mint);
  if (curve === undefined || curve.complete) return false;
  if (curve.real_quote_reserves < MIN_REAL_SOL) return false;
  const retr = retraceBps(
    curve.virtual_quote_reserves,
    curve.virtual_token_reserves,
    c.peakVq,
    c.peakVt,
  );
  if (retr < BigInt(RETRACE_BPS)) return false;
  const flow = recentFlow(c, state.slot);
  if (flow.buyers < MIN_RECENT_BUYERS) return false;
  if (flow.net <= 0n) return false;
  return true;
}

function onBatch(state: BotState, batch: Batch): OrderInput[] {
  readEvents(batch);
  const orders: OrderInput[] = [];
  const cap = state.hello.caps.max_orders_per_batch;
  const tx = state.txFeeLamports();

  // Track fills: a filled buy opens a position record; harness closes clear it.
  for (const f of batch.fills) {
    if (f.client_id.startsWith('_')) {
      held.delete(f.mint);
      selling.delete(f.mint);
      continue;
    }
    const h = held.get(f.mint);
    if (h !== undefined && f.status !== 'rejected') h.txPaid += BigInt(f.tx_fee_lamports);
    if (f.side === 'buy' && f.status === 'filled' && h === undefined) {
      held.set(f.mint, { openedSlot: f.slot, txPaid: BigInt(f.tx_fee_lamports), best: 0n });
    }
  }
  for (const mint of [...selling]) if (!hasPending(state, mint, 'sell')) selling.delete(mint);
  for (const mint of [...held.keys()]) {
    if (!state.positions.has(mint) && !selling.has(mint) && !hasPending(state, mint, 'buy')) {
      held.delete(mint);
    }
  }

  // ---- exits first: stop loss, trailing stop, hold cap, dev sell, stale tape.
  for (const [mint, pos] of state.positions) {
    if (orders.length >= cap) break;
    if (selling.has(mint)) continue;
    let h = held.get(mint);
    if (h === undefined) {
      h = { openedSlot: state.slot, txPaid: tx, best: 0n };
      held.set(mint, h);
    }
    const curve = state.curves.get(mint);
    if (curve === undefined) continue;
    const value = sellValue(pos.token_amount, curve.virtual_quote_reserves, curve.virtual_token_reserves) - tx;
    const basis = pos.cost_lamports + h.txPaid;
    if (value > h.best) h.best = value;
    let exit = false;
    if (basis > 0n) {
      if (value * BPS <= basis * (BPS - BigInt(SL_BPS))) exit = true;
      if (h.best * BPS >= basis * (BPS + BigInt(TRAIL_ARM_BPS)) && value * BPS <= h.best * (BPS - BigInt(TRAIL_BPS))) {
        exit = true;
      }
    }
    if (state.slot - h.openedSlot >= MAX_HOLD) exit = true;
    const c = coins.get(mint);
    if (c !== undefined) {
      if (c.devSold) exit = true;
      if (state.slot - c.lastTradeSlot >= STALE_SLOTS) exit = true;
    }
    if (!exit) continue;
    orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: SELL_SLIPPAGE_BPS });
    selling.add(mint);
    if (c !== undefined) c.done = true;
  }

  // ---- entries: scan mints in first-seen order, oldest launch first.
  let free = state.freeCashLamports() - tx * BigInt(orders.length);
  let open = state.committedPositionCount();
  for (const c of coins.values()) {
    if (orders.length >= cap) break;
    if (open >= state.hello.caps.max_open_positions) break;
    if (hasPending(state, c.mint, 'buy')) continue;
    if (!entryOk(state, c)) continue;
    const maxBuy = state.maxBuyLamports(c.mint);
    const amount = STAKE < maxBuy ? STAKE : maxBuy;
    if (amount < MIN_BUY) continue;
    if (free < amount + tx) continue;
    orders.push({ side: 'buy', mint: c.mint, quote_lamports: amount, max_slippage_bps: BUY_SLIPPAGE_BPS });
    free -= amount + tx;
    open += 1;
  }
  return orders;
}

await runBot({ onBatch });
