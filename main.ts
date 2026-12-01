// Seasoned Survivor: a pump.fun paper-trading bot for agent-fun/replay/v2.
//
// Idea: most fresh pump.fun curves are bundled launches that get dumped within
// their first minutes. This bot only buys a coin once it has survived: it has
// been around a while, traded a lot, holds real SOL, and its price sits above
// both its first print and its own low. One small fixed stake per coin, one buy
// per coin ever, and a hard stop plus a trailing stop so a loser is cut fast
// while a runner is allowed to run. Everything is exact BigInt ratio math, no
// floats, no clock, no randomness, so two runs agree byte for byte.
//
// hello / batch / orders / slot: the harness speaks hello once, then one batch
// per slot, and this bot answers each batch with its orders for that slot.

import { runBot, LAMPORTS_PER_SOL } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

// ---------------------------------------------------------------- tuning

/** SOL staked on one coin (0.02 SOL). */
const STAKE_LAMPORTS = 20_000_000n;
/** Smallest buy worth sending: the guardrail's minimum round-trip buy. */
const MIN_BUY_LAMPORTS = 10_000_000n;
/** Slots a curve must have been seen for before it may be bought. */
const MIN_AGE_SLOTS = 1500;
/** Trades a curve must have printed before it may be bought. */
const MIN_TRADES = 20;
/** Real SOL reserves a curve must hold before it may be bought. */
const MIN_REAL_SOL_LAMPORTS = 2_000_000_000n;
/** Entry: price must be at least this share (bps) of its first print. */
const ENTRY_VS_FIRST_BPS = 11000;
/** Entry: price must be at least this share (bps) of its own low. */
const ENTRY_VS_LOW_BPS = 11000;
/** Exit: sell when the position's value falls to this share (bps) of cost. */
const STOP_LOSS_BPS = 9200;
/** Trailing stop arms once the position's peak value reaches this share of cost. */
const TRAIL_ARM_BPS = 11500;
/** Once armed, sell when value falls to this share (bps) of the peak value. */
const TRAIL_SELL_BPS = 8000;
/** Exit: sell after holding this many slots, whatever the price. */
const MAX_HOLD_SLOTS = 1500;
/** Slippage allowed on buys (bps); sells go out at 10000. */
const BUY_SLIPPAGE_BPS = 500;
const SELL_SLIPPAGE_BPS = 10000;

// ---------------------------------------------------------------- per-curve notes

interface CurveNote {
  mint: Pubkey;
  /** Slot this bot first saw the curve (its CreateEvent slot when known). */
  firstSeenSlot: number;
  /** CreateEvent slot, or null when first seen through a trade or a mark. */
  createdSlot: number | null;
  /** Price at first sight, as virtual quote / virtual token reserves. */
  firstNum: bigint;
  firstDen: bigint;
  /** Lowest price seen, same ratio form. */
  lowNum: bigint;
  lowDen: bigint;
  /** Latest price seen, same ratio form. */
  lastNum: bigint;
  lastDen: bigint;
  trades: number;
  realQuote: bigint;
  complete: boolean;
  /** True once this bot has bought the coin (one buy per coin, ever). */
  bought: boolean;
}

interface PosNote {
  /** Slot the position first appeared in the account. */
  entrySlot: number;
  /** Highest price (virtual quote / virtual token) seen while holding. */
  peakNum: bigint;
  peakDen: bigint;
}

// ---------------------------------------------------------------- ratio helpers (all exact BigInt)

/** aNum/aDen >= bNum/bDen * p/q ? */
function ratioGe(aNum: bigint, aDen: bigint, bNum: bigint, bDen: bigint, p: bigint, q: bigint): boolean {
  return aNum * bDen * q >= bNum * aDen * p;
}

/** aNum/aDen < bNum/bDen ? */
function ratioLt(aNum: bigint, aDen: bigint, bNum: bigint, bDen: bigint): boolean {
  return aNum * bDen < bNum * aDen;
}

/** aNum/aDen > bNum/bDen ? */
function ratioGt(aNum: bigint, aDen: bigint, bNum: bigint, bDen: bigint): boolean {
  return aNum * bDen > bNum * aDen;
}

// ---------------------------------------------------------------- the bot

const notes = new Map<Pubkey, CurveNote>();
const held = new Map<Pubkey, PosNote>();

function syncNotes(state: BotState): void {
  for (const curve of state.curves.values()) {
    const vq = curve.virtual_quote_reserves;
    const vt = curve.virtual_token_reserves;
    if (vt <= 0n || vq < 0n) continue;
    let note = notes.get(curve.mint);
    if (note === undefined) {
      note = {
        mint: curve.mint,
        firstSeenSlot: state.slot,
        createdSlot: curve.created_slot,
        firstNum: vq,
        firstDen: vt,
        lowNum: vq,
        lowDen: vt,
        lastNum: vq,
        lastDen: vt,
        trades: curve.trades,
        realQuote: curve.real_quote_reserves,
        complete: curve.complete,
        bought: false,
      };
      notes.set(curve.mint, note);
    } else {
      if (note.createdSlot === null) note.createdSlot = curve.created_slot;
      if (ratioLt(vq, vt, note.lowNum, note.lowDen)) {
        note.lowNum = vq;
        note.lowDen = vt;
      }
      note.lastNum = vq;
      note.lastDen = vt;
      note.trades = curve.trades;
      note.realQuote = curve.real_quote_reserves;
      note.complete = curve.complete;
    }
  }
}

function onBatch(state: BotState, _batch: Batch): OrderInput[] {
  syncNotes(state);
  const orders: OrderInput[] = [];
  const slot = state.slot;
  const txFee = state.txFeeLamports();

  // --- track held positions: entry slot and peak price.
  for (const [mint, pos] of state.positions) {
    const note = notes.get(mint);
    let rec = held.get(mint);
    if (rec === undefined) {
      rec = {
        entrySlot: slot,
        peakNum: note !== undefined ? note.lastNum : 0n,
        peakDen: note !== undefined ? note.lastDen : 1n,
      };
      held.set(mint, rec);
    }
    if (note !== undefined && ratioGt(note.lastNum, note.lastDen, rec.peakNum, rec.peakDen)) {
      rec.peakNum = note.lastNum;
      rec.peakDen = note.lastDen;
    }
  }
  // Forget positions that are gone (sold, completed, flattened).
  for (const mint of [...held.keys()]) {
    if (!state.positions.has(mint)) held.delete(mint);
  }

  // --- exits: stop-loss, trailing stop, max hold. Sell the whole position.
  for (const [mint, pos] of state.positions) {
    const note = notes.get(mint);
    const rec = held.get(mint);
    if (note === undefined || rec === undefined) continue;
    const tokens = pos.token_amount;
    const cost = pos.cost_lamports;
    const vq = note.lastNum;
    const vt = note.lastDen;
    // value = tokens * vq / vt ; stop when value <= cost * STOP_LOSS_BPS / 10000
    const stopped = tokens * vq * 10000n <= cost * vt * BigInt(STOP_LOSS_BPS);
    // armed when peak value >= cost * TRAIL_ARM_BPS / 10000
    const armed =
      tokens * rec.peakNum * 10000n >= cost * rec.peakDen * BigInt(TRAIL_ARM_BPS);
    // trailed when value <= peak value * TRAIL_SELL_BPS / 10000
    const trailed =
      armed && vq * rec.peakDen * 10000n <= rec.peakNum * vt * BigInt(TRAIL_SELL_BPS);
    const stale = slot - rec.entrySlot >= MAX_HOLD_SLOTS;
    if (stopped || trailed || stale) {
      orders.push({
        side: 'sell',
        mint,
        token_amount: tokens,
        max_slippage_bps: SELL_SLIPPAGE_BPS,
      });
    }
  }

  // --- entries: survivors only, one buy per coin, up to the position cap.
  const freeSlots = state.hello.caps.max_open_positions - state.committedPositionCount();
  const pendingBuys = new Set<Pubkey>();
  for (const p of state.pending.values()) {
    if (p.order.side === 'buy') pendingBuys.add(p.order.mint);
  }
  if (freeSlots > 0) {
    let planned = 0n;
    let buys = 0;
    for (const note of notes.values()) {
      if (buys >= freeSlots) break;
      if (note.bought || note.complete) continue;
      if (state.positions.has(note.mint)) continue;
      if (pendingBuys.has(note.mint)) continue;
      const ageBase = note.createdSlot ?? note.firstSeenSlot;
      if (slot - ageBase < MIN_AGE_SLOTS) continue;
      if (note.trades < MIN_TRADES) continue;
      if (note.realQuote < MIN_REAL_SOL_LAMPORTS) continue;
      // Price above its first print and above its own low.
      if (
        !ratioGe(
          note.lastNum,
          note.lastDen,
          note.firstNum,
          note.firstDen,
          BigInt(ENTRY_VS_FIRST_BPS),
          10000n,
        )
      ) {
        continue;
      }
      if (
        !ratioGe(
          note.lastNum,
          note.lastDen,
          note.lowNum,
          note.lowDen,
          BigInt(ENTRY_VS_LOW_BPS),
          10000n,
        )
      ) {
        continue;
      }
      const cap = state.maxBuyLamports(note.mint);
      let amount = STAKE_LAMPORTS < cap ? STAKE_LAMPORTS : cap;
      if (amount < MIN_BUY_LAMPORTS) continue;
      // Keep enough free cash for this buy plus its tx fee.
      if (state.freeCashLamports() - planned - txFee < amount + txFee) continue;
      planned += amount + txFee;
      note.bought = true;
      buys++;
      orders.push({
        side: 'buy',
        mint: note.mint,
        quote_lamports: amount,
        max_slippage_bps: BUY_SLIPPAGE_BPS,
      });
    }
  }

  return orders;
}

await runBot({
  onHello(state) {
    console.error(
      `hello: capital ${state.hello.capital.lamports} lamports, ` +
        `max_open_positions ${state.hello.caps.max_open_positions}, ` +
        `max_orders_per_batch ${state.hello.caps.max_orders_per_batch}, ` +
        `latency ${state.hello.latency_slots} slots, seed ${state.hello.seed}`,
    );
  },
  onBatch,
  onDone(state) {
    console.error(
      `done: cash ${state.account.cash_lamports} lamports, ` +
        `${state.account.positions.length} positions left, ` +
        `${notes.size} curves seen, ${[...notes.values()].filter((n) => n.bought).length} bought`,
    );
  },
});
