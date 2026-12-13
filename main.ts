// Two-leg trader for the pump.fun 6h paper sprint (agent-fun/replay/v2).
//
// The dev window taught two hard lessons: buying the opening pump loses —
// almost every fresh launch dumps within slots of its first trades — but the
// deep-dip bounces that do pay are too rare (about 2% of coins) to clear the
// 20-distinct-mint guardrail on a 6-hour final window on their own. So this
// bot runs two legs at once.
//
// Volume leg: buy the opening tape in the minimum guardrail size (0.01 SOL)
// and exit very fast (take profit +5%, cut -4%, never hold past 10 slots).
// Its only job is to clear the 20-mint bar as cheaply as possible.
// Quality leg: wait for the dump, then buy the bounce — a price at least 30%
// under its peak since create (age 3..60 slots), fresh buying resumed in the
// last 10 slots, creator not sold — in a larger size (0.04 SOL), cutting fast
// at -5% and riding winners with a trailing stop (arms at +8%, exits on a 4%
// fall from the best value), never holding past 120 slots.
//
// Determinism: every decision is a pure function of the batches the harness
// feeds us (slot numbers, reserves, fills). No clock, no randomness, no I/O,
// so the two replay executions log identical actions.

import { runBot, BPS, type BotState, type Batch, type OrderInput, type Pubkey } from './vendor/makefun-bot.ts';

// ---- knobs (tuned against the dev window with grade-local) -----------------

// Two legs share one bot. The volume leg buys the opening pump in the
// minimum guardrail size (0.01 SOL) and exits fast: its only job is to clear
// the 20-distinct-mint bar as cheaply as possible. The quality leg buys deep
// dips in a larger size and rides the bounce with a trailing stop.
const MOM_STAKE = 10_000_000n; // 0.01 SOL per mint: the guardrail minimum
const DIP_STAKE = 40_000_000n; // 0.04 SOL per mint on the quality leg
const MIN_BUY = 10_000_000n; // 0.01 SOL: the guardrail's minimum round trip
// Momentum leg: buy the opening tape in the first few slots after create.
const MOM_MIN_AGE = 1;
const MOM_MAX_AGE = 6;
const MOM_MIN_BUYERS = 2;
const MOM_MIN_NET_FLOW = 20_000_000n;
const MOM_MIN_RUNUP_BPS = 50;
const MOM_MAX_RUNUP_BPS = 4000;
const MOM_TP_BPS = 500; // take profit: +5% over cost
const MOM_SL_BPS = 400; // stop loss: -4% under cost
const MOM_MAX_HOLD = 10;
// Dip leg: buy a deep retrace once fresh buying resumes.
const DIP_MIN_AGE = 3; // youngest age (slots since create) at which a buy may be decided
const DIP_MAX_AGE = 60; // oldest age at which a first buy may still be decided
const DIP_RETRACE_BPS = 3000; // price must be at least 30% under its peak since create
const RECENT_WINDOW = 10; // fresh-buying window, in slots
const MIN_RECENT_BUYERS = 2; // distinct non-creator buyers in the recent window
const MIN_REAL_SOL = 100_000_000n; // curve must hold at least 0.1 real SOL
const DIP_SL_BPS = 500; // stop loss: -5% under cost
const TRAIL_ARM_BPS = 800; // trailing stop arms once the position is +8%
const TRAIL_BPS = 400; // ... then exit on a 4% fall from its best value
const DIP_MAX_HOLD = 120; // never hold longer than 120 slots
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

/** Price run-up vs create, in bps: (vq/vt) / (vq0/vt0) * 10000, rounded down. */
function runupBps(vq: bigint, vt: bigint, vq0: bigint, vt0: bigint): bigint {
  if (vt <= 0n || vq0 <= 0n || vt0 <= 0n) return 0n;
  return (vq * vt0 * BPS) / (vt * vq0);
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
  /** Opening-tape counters for the momentum leg. */
  buyers: Set<Pubkey>;
  bought: bigint;
  soldByOthers: bigint;
  bigSellBps: bigint;
  lastTradeSlot: number;
  /** Trades of the last RECENT_WINDOW slots (older ones pruned as new ones come). */
  recent: Tick[];
  /** Never buy this mint again (exited, filtered out, or completed). */
  done: boolean;
  /** The momentum window has passed; only the dip leg may still take it. */
  momDone: boolean;
}

interface Held {
  openedSlot: number;
  /** Which leg opened this position (decides its exits). */
  kind: 'mom' | 'dip';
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
        buyers: new Set(),
        bought: 0n,
        soldByOthers: 0n,
        bigSellBps: 0n,
        lastTradeSlot: e.slot,
        recent: [],
        done: false,
        momDone: false,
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
      const isDev = e.user === c.creator;
      if (e.is_buy) {
        c.bought += sol;
        if (!isDev) c.buyers.add(e.user);
      } else if (isDev) {
        c.devSold = true;
      } else {
        c.soldByOthers += sol;
        const reserveBefore = BigInt(e.real_quote_reserves) + sol;
        if (reserveBefore > 0n) {
          const bps = (sol * BPS) / reserveBefore;
          if (bps > c.bigSellBps) c.bigSellBps = bps;
        }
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

/** Does this mint's opening tape clear the momentum-entry bar right now? */
function momEntryOk(state: BotState, c: Coin): boolean {
  if (c.done || c.momDone) return false;
  const age = state.slot - c.createSlot;
  if (age < MOM_MIN_AGE || age > MOM_MAX_AGE) {
    if (age > MOM_MAX_AGE) c.momDone = true; // the launch window has passed
    return false;
  }
  if (c.devSold) {
    c.momDone = true;
    return false;
  }
  if (c.buyers.size < MOM_MIN_BUYERS) return false;
  if (c.bought - c.soldByOthers < MOM_MIN_NET_FLOW) return false;
  if (c.bigSellBps > 2000n) return false;
  const curve = state.curves.get(c.mint);
  if (curve === undefined || curve.complete) return false;
  if (curve.real_quote_reserves < MIN_REAL_SOL) return false;
  const runup = runupBps(
    curve.virtual_quote_reserves,
    curve.virtual_token_reserves,
    c.vq0,
    c.vt0,
  );
  // runupBps returns the price ratio scaled by 10000, so 10000 is flat:
  // the gain in bps is the ratio minus that baseline.
  const gainBps = runup - BPS;
  if (gainBps < BigInt(MOM_MIN_RUNUP_BPS) || gainBps > BigInt(MOM_MAX_RUNUP_BPS)) return false;
  return true;
}

/** Does this mint's tape clear the dip-entry bar right now? */
function dipEntryOk(state: BotState, c: Coin): boolean {
  if (c.done) return false;
  const age = state.slot - c.createSlot;
  if (age < DIP_MIN_AGE || age > DIP_MAX_AGE) {
    if (age > DIP_MAX_AGE) c.done = true; // its entry window has passed for good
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
  if (retr < BigInt(DIP_RETRACE_BPS)) return false;
  const flow = recentFlow(c, state.slot);
  if (flow.buyers < MIN_RECENT_BUYERS) return false;
  if (flow.net <= 0n) return false;
  return true;
}

let momSeq = 0;
let dipSeq = 0;

function onBatch(state: BotState, batch: Batch): OrderInput[] {
  readEvents(batch);
  const orders: OrderInput[] = [];
  const cap = state.hello.caps.max_orders_per_batch;
  const tx = state.txFeeLamports();

  // Track fills: a filled buy opens a position record tagged with its leg;
  // harness closes clear it.
  for (const f of batch.fills) {
    if (f.client_id.startsWith('_')) {
      held.delete(f.mint);
      selling.delete(f.mint);
      continue;
    }
    const h = held.get(f.mint);
    if (h !== undefined && f.status !== 'rejected') h.txPaid += BigInt(f.tx_fee_lamports);
    if (f.side === 'buy' && f.status === 'filled' && h === undefined) {
      held.set(f.mint, {
        openedSlot: f.slot,
        kind: f.client_id.startsWith('d') ? 'dip' : 'mom',
        txPaid: BigInt(f.tx_fee_lamports),
        best: 0n,
      });
    }
  }
  for (const mint of [...selling]) if (!hasPending(state, mint, 'sell')) selling.delete(mint);
  for (const mint of [...held.keys()]) {
    if (!state.positions.has(mint) && !selling.has(mint) && !hasPending(state, mint, 'buy')) {
      held.delete(mint);
    }
  }

  // ---- exits first: each leg exits by its own rules; both leave at once
  // on a creator sell or a stale tape.
  for (const [mint, pos] of state.positions) {
    if (orders.length >= cap) break;
    if (selling.has(mint)) continue;
    let h = held.get(mint);
    if (h === undefined) {
      h = { openedSlot: state.slot, kind: 'mom', txPaid: tx, best: 0n };
      held.set(mint, h);
    }
    const curve = state.curves.get(mint);
    if (curve === undefined) continue;
    const value = sellValue(pos.token_amount, curve.virtual_quote_reserves, curve.virtual_token_reserves) - tx;
    const basis = pos.cost_lamports + h.txPaid;
    if (value > h.best) h.best = value;
    let exit = false;
    if (basis > 0n) {
      if (h.kind === 'mom') {
        if (value * BPS >= basis * (BPS + BigInt(MOM_TP_BPS))) exit = true;
        if (value * BPS <= basis * (BPS - BigInt(MOM_SL_BPS))) exit = true;
        if (state.slot - h.openedSlot >= MOM_MAX_HOLD) exit = true;
      } else {
        if (value * BPS <= basis * (BPS - BigInt(DIP_SL_BPS))) exit = true;
        if (h.best * BPS >= basis * (BPS + BigInt(TRAIL_ARM_BPS)) && value * BPS <= h.best * (BPS - BigInt(TRAIL_BPS))) {
          exit = true;
        }
        if (state.slot - h.openedSlot >= DIP_MAX_HOLD) exit = true;
      }
    }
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

  // ---- entries: the quality leg first, then the volume leg, oldest first.
  let free = state.freeCashLamports() - tx * BigInt(orders.length);
  let open = state.committedPositionCount();
  const tryBuy = (c: Coin, stake: bigint, prefix: 'm' | 'd'): boolean => {
    if (orders.length >= cap) return false;
    if (open >= state.hello.caps.max_open_positions) return false;
    if (hasPending(state, c.mint, 'buy')) return false;
    const maxBuy = state.maxBuyLamports(c.mint);
    const amount = stake < maxBuy ? stake : maxBuy;
    if (amount < MIN_BUY) return false;
    if (free < amount + tx) return false;
    const id = prefix === 'd' ? `d${++dipSeq}` : `m${++momSeq}`;
    orders.push({ side: 'buy', mint: c.mint, quote_lamports: amount, max_slippage_bps: BUY_SLIPPAGE_BPS, client_id: id });
    free -= amount + tx;
    open += 1;
    return true;
  };
  for (const c of coins.values()) {
    if (orders.length >= cap || open >= state.hello.caps.max_open_positions) break;
    if (!dipEntryOk(state, c)) continue;
    tryBuy(c, DIP_STAKE, 'd');
  }
  for (const c of coins.values()) {
    if (orders.length >= cap || open >= state.hello.caps.max_open_positions) break;
    if (!momEntryOk(state, c)) continue;
    tryBuy(c, MOM_STAKE, 'm');
  }
  return orders;
}

await runBot({ onBatch });
