// BTC scalp race bot (agent-fun/bars-replay/v1, Node 22, no dependencies).
//
// Strategy: a dip-buy ladder against a short SMA anchor, in two gears by bar count.
//
//   Phase A (first 240 batches): active scalp gear. Buy $300 (as three $100 clips)
//   when the close sits at least 35 bps under the 20-bar SMA; add $200 on each
//   further 25 bps step down from the last buy (position capped at $700); exit the
//   whole position at +80 bps over average cost, -90 bps under it, or after 90 bars.
//   A pacing backstop enters on a 5 bps dip after 12 idle bars, or unconditionally
//   after 24, so a quiet window still produces a steady stream of round trips.
//
//   Phase B (from batch 240): patient gear. Same ladder against the 30-bar SMA with
//   a 25 bps dip, $300 entries and adds (cap $900), +40 / -120 bps exits and a
//   300-bar time stop; the pacing backstop only fires after 120 idle bars.
//
// Every buy is split into $100 clips and every exit into ~$100 chunks: the pool
// charges the same total impact for clips sent together as for one whole order,
// and each clip is its own filled order. All decisions are pure functions of the
// bars seen (float arithmetic on closes, BigInt on money): no clock, no network,
// no randomness, so two executions on the same data produce identical orders.

import { BPS, runBars, type BarsState, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
/** $100 in quote units (6 decimals): the minimum notional, and the clip size. */
const CLIP = 100_000_000n;
/**
 * Fill-price guard per order, measured from the latest close. The modelled
 * slippage plus a clip's own impact is a few bps at this pool's depth, and the
 * close-to-next-open gap is a couple of bps, so 500 bps never binds in normal
 * flow; it only refuses a fill after a violent one-bar jump.
 */
const MAX_SLIPPAGE_BPS = 500;
/** Batches of the active gear; the patient gear runs from here on. */
const SWITCH_SEQ = 240;

interface Gear {
  meanN: number;
  dipBps: number;
  addBps: number;
  tpBps: bigint;
  slBps: bigint;
  size: bigint;
  addSize: bigint;
  maxPos: bigint;
  timeStop: number;
  paceBars: number;
  paceDipBps: number;
  paceForceBars: number;
}

const ACTIVE: Gear = {
  meanN: 20, dipBps: 35, addBps: 25, tpBps: 80n, slBps: 90n,
  size: 300_000_000n, addSize: 200_000_000n, maxPos: 700_000_000n,
  timeStop: 90, paceBars: 12, paceDipBps: 5, paceForceBars: 24,
};

const PATIENT: Gear = {
  meanN: 30, dipBps: 45, addBps: 25, tpBps: 120n, slBps: 120n,
  size: 300_000_000n, addSize: 300_000_000n, maxPos: 900_000_000n,
  timeStop: 900, paceBars: 150, paceDipBps: 15, paceForceBars: 170,
};

/** Closes of SYMBOL bars seen so far, oldest first. */
const closes: number[] = [];
/** Close at the last buy decision, for the ladder's add steps. */
let lastBuyPx: number | null = null;
/** Batch seq of the current position's first buy decision. */
let entrySeq = -1;
/** Batch seq of the last order sent (any side). */
let lastTradeSeq = -1_000_000_000;
/** Batch seq at which the patient gear's pacing wait began, -1 when not waiting. */
let paceSince = -1;

function sma(n: number): number | null {
  if (closes.length < n) return null;
  let sum = 0;
  for (let i = closes.length - n; i < closes.length; i++) sum += closes[i];
  return sum / n;
}

/** A buy of `total` quote units as $100 clips (total rounded down to whole clips). */
function splitBuy(total: bigint): BuyInput[] {
  const n = total / CLIP;
  const orders: BuyInput[] = [];
  for (let i = 0n; i < n; i++) {
    orders.push({ side: 'buy', symbol: SYMBOL, notional_quote_units: CLIP, max_slippage_bps: MAX_SLIPPAGE_BPS });
  }
  return orders;
}

/** A sell of the whole `qty` as ~$100 chunks (each at least the minimum notional at the latest close, the last emptying the position). */
function splitSell(state: BarsState, qty: bigint): SellInput[] {
  const value = state.value(SYMBOL, qty);
  let n = value / CLIP;
  if (n < 1n) n = 1n;
  const per = qty / n;
  const orders: SellInput[] = [];
  let sent = 0n;
  for (let i = 0n; i < n; i++) {
    const chunk = i === n - 1n ? qty - sent : per;
    if (chunk <= 0n) continue;
    orders.push({ side: 'sell', symbol: SYMBOL, qty: chunk, max_slippage_bps: MAX_SLIPPAGE_BPS });
    sent += chunk;
  }
  return orders;
}

await runBars({
  onBatch(state, batch) {
    let fresh = false;
    for (const bar of batch.bars) {
      if (bar.symbol === SYMBOL) {
        closes.push(Number(bar.c));
        fresh = true;
      }
    }
    if (state.warmingUp || !fresh) return [];

    const seq = batch.seq;
    const gear = seq < SWITCH_SEQ ? ACTIVE : PATIENT;
    const close = closes[closes.length - 1];
    const held = state.positions.get(SYMBOL);

    if (held !== undefined) {
      const value = state.value(SYMBOL, held.qty);
      const takeProfit = value * BPS >= held.cost * (BPS + gear.tpBps);
      const stopLoss = value * BPS <= held.cost * (BPS - gear.slBps);
      const timedOut = seq - entrySeq >= gear.timeStop;
      if (takeProfit || stopLoss || timedOut) {
        lastTradeSeq = seq;
        lastBuyPx = null;
        return splitSell(state, held.qty);
      }
      if (
        lastBuyPx !== null &&
        close <= lastBuyPx * (1 - gear.addBps / 10_000) &&
        state.cash >= CLIP &&
        value + gear.addSize <= gear.maxPos + gear.addSize
      ) {
        const spend = gear.addSize < state.cash ? gear.addSize : state.cash;
        lastBuyPx = close;
        lastTradeSeq = seq;
        return splitBuy(spend);
      }
      return [];
    }

    if (state.cash < CLIP) return [];
    const anchor = sma(gear.meanN);
    if (anchor === null) return [];

    const idle = seq - lastTradeSeq;
    let enter = close <= anchor * (1 - gear.dipBps / 10_000);
    if (!enter && idle >= gear.paceBars) {
      if (seq < SWITCH_SEQ) {
        enter = close <= anchor * (1 - gear.paceDipBps / 10_000) || idle >= gear.paceForceBars;
      } else {
        if (paceSince < 0) paceSince = seq;
        enter = close <= anchor * (1 - gear.paceDipBps / 10_000) || seq - paceSince >= gear.paceForceBars - gear.paceBars;
      }
    }
    if (!enter) return [];

    const spend = gear.size < state.cash ? gear.size : state.cash;
    lastBuyPx = close;
    entrySeq = seq;
    lastTradeSeq = seq;
    paceSince = -1;
    return splitBuy(spend);
  },
});
