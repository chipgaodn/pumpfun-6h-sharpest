// Early-momentum sniper for the pump.fun 6h paper sprint (agent-fun/replay/v2).
//
// The plan is deliberately small: buy fresh launches only while their opening
// tape is hot, in a fixed small size, and get out fast. One idea, tested hard.
//
// Entry: a mint is bought in the first few slots after its CreateEvent when
//   - at least a few distinct non-creator wallets have bought in,
//   - net buy flow (buys minus sells by others) is clearly positive,
//   - the price has run up a little from create (momentum, not a moonshot),
//   - the creator has not sold, and no single big sell has hit the curve.
// Exit: take profit at +TP, cut at -SL, trail the best value once armed,
//   never hold past MAX_HOLD slots, leave at once on a creator sell or a
//   stale tape. Every exit sells the whole position in one order.
//
// Determinism: every decision is a pure function of the batches the harness
// feeds us (slot numbers, reserves, fills). No clock, no randomness, no I/O,
// so the two replay executions log identical actions.

import { runBot, BPS, type BotState, type Batch, type OrderInput, type Pubkey } from './vendor/makefun-bot.ts';

// ---- knobs (tuned against the dev window with grade-local) -----------------

const STAKE = 40_000_000n; // 0.04 SOL per mint: small enough to rotate across 20+ mints
const MIN_BUY = 10_000_000n; // 0.01 SOL: the guardrail's minimum round trip
const MIN_AGE = 1; // youngest age (slots since create) at which a buy may be decided
const MAX_AGE = 6; // oldest age at which a first buy may still be decided
const MIN_BUYERS = 2; // distinct non-creator buyers seen before entry
const MIN_NET_FLOW = 20_000_000n; // net buy flow (lamports) needed before entry
const MIN_RUNUP_BPS = 50; // price must be at least +0.5% over its create price
const MAX_RUNUP_BPS = 4000; // ... but no more than +40% (already mooned: skip)
const MIN_REAL_SOL = 100_000_000n; // curve must hold at least 0.1 real SOL
const MAX_BIG_SELL_BPS = 2000; // largest single non-creator sell, bps of reserve
const TP_BPS = 1000; // take profit: +10% over cost
const SL_BPS = 800; // stop loss: -8% under cost
const TRAIL_ARM_BPS = 600; // trailing stop arms once the position is +6%
const TRAIL_BPS = 400; // ... then exit on a 4% fall from its best value
const MAX_HOLD = 30; // never hold longer than 30 slots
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

interface Coin {
  mint: Pubkey;
  createSlot: number;
  creator: Pubkey;
  vq0: bigint;
  vt0: bigint;
  devSold: boolean;
  buyers: Set<Pubkey>;
  bought: bigint;
  soldByOthers: bigint;
  bigSellBps: bigint;
  lastTradeSlot: number;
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
      coins.set(e.mint, {
        mint: e.mint,
        createSlot: e.slot,
        creator: e.creator,
        vq0: BigInt(e.virtual_quote_reserves),
        vt0: BigInt(e.virtual_token_reserves),
        devSold: false,
        buyers: new Set(),
        bought: 0n,
        soldByOthers: 0n,
        bigSellBps: 0n,
        lastTradeSlot: e.slot,
        done: false,
      });
    } else if (e.event === 'TradeEvent') {
      const c = coins.get(e.mint);
      if (c === undefined) continue;
      const sol = BigInt(e.sol_amount);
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
    } else {
      // CompleteEvent: the curve migrated, the tradable life is over.
      const c = coins.get(e.mint);
      if (c !== undefined) c.done = true;
    }
  }
}

/** Does this mint's opening tape clear the entry bar right now? */
function entryOk(state: BotState, c: Coin): boolean {
  if (c.done) return false;
  const age = state.slot - c.createSlot;
  if (age < MIN_AGE || age > MAX_AGE) {
    if (age > MAX_AGE) c.done = true; // its launch window has passed for good
    return false;
  }
  if (c.devSold) {
    c.done = true;
    return false;
  }
  if (c.buyers.size < MIN_BUYERS) return false;
  if (c.bought - c.soldByOthers < MIN_NET_FLOW) return false;
  if (c.bigSellBps > BigInt(MAX_BIG_SELL_BPS)) return false;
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
  if (gainBps < BigInt(MIN_RUNUP_BPS) || gainBps > BigInt(MAX_RUNUP_BPS)) return false;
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

  // ---- exits first: take profit, stop loss, trailing stop, hold cap, dev sell, stale tape.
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
      if (value * BPS >= basis * (BPS + BigInt(TP_BPS))) exit = true;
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
