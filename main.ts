// Dip-ladder scalp bot for the cbBTC 1-minute bars race (agent-fun/bars-replay/v1).
//
// Idea: buy short dips below a moving-average anchor, average down in steps if
// the dip deepens, and take profit on the bounce. Two parameter sets ("gears")
// run back to back: an active gear for the first 240 batches that scalps small
// moves quickly, then a patient gear that waits for deeper dips and holds for
// bigger targets. A pacing backstop forces occasional entries during quiet
// stretches so the bot keeps producing round trips instead of sitting in cash.
//
// Orders are sent as $100 clips. A clip is the minimum notional, and clips sent
// in the same batch pay the same aggregate pool impact as one combined order,
// so splitting costs nothing extra and each clip counts as its own fill.
//
// Everything here is a pure function of the bars received so far: no clock, no
// network, no randomness, no file access. Replaying the same bars always
// produces the same orders.

import { BPS, runBars, type BarsState, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
// $100 expressed in quote units (USDC has 6 decimals): clip size = min notional.
const CLIP = 100_000_000n;
// Per-order fill guard vs the latest close. Modelled slippage plus a clip's own
// impact is only a few bps at this pool's depth, so 500 bps is a loose safety
// net that only trips after a violent one-bar jump.
const SLIP_GUARD_BPS = 500;
// Batch index where the patient gear takes over from the active gear.
const GEAR_SWITCH_SEQ = 240;

interface Gear {
  anchorBars: number; // SMA length used as the dip anchor
  dipBps: number; // enter when close is this far under the anchor
  addBps: number; // add when close falls this far under the previous buy
  takeProfitBps: bigint; // exit when position value is this far over cost
  stopLossBps: bigint; // exit when position value is this far under cost
  entrySize: bigint; // first buy, quote units
  addSize: bigint; // each ladder add, quote units
  maxPosition: bigint; // soft cap on position value for adds
  maxHoldBars: number; // time stop
  paceIdleBars: number; // idle batches before the pacing backstop arms
  paceDipBps: number; // smaller dip that satisfies the backstop
  paceForceBars: number; // idle batches after which the backstop forces entry
}

const ACTIVE_GEAR: Gear = {
  anchorBars: 20, dipBps: 35, addBps: 25, takeProfitBps: 80n, stopLossBps: 90n,
  entrySize: 300_000_000n, addSize: 200_000_000n, maxPosition: 700_000_000n,
  maxHoldBars: 90, paceIdleBars: 12, paceDipBps: 5, paceForceBars: 24,
};

const PATIENT_GEAR: Gear = {
  anchorBars: 30, dipBps: 45, addBps: 25, takeProfitBps: 120n, stopLossBps: 120n,
  entrySize: 300_000_000n, addSize: 300_000_000n, maxPosition: 900_000_000n,
  maxHoldBars: 900, paceIdleBars: 150, paceDipBps: 15, paceForceBars: 170,
};

// Every close seen for SYMBOL, oldest first.
const closes: number[] = [];
// Close price at the most recent buy decision (ladder reference), null when flat.
let lastBuyClose: number | null = null;
// Batch seq of the first buy of the open position (time-stop reference).
let positionStartSeq = -1;
// Batch seq of the last order of any kind (pacing reference).
let lastOrderSeq = -1_000_000_000;
// Patient gear: seq at which the current pacing wait began, -1 when not waiting.
let paceWaitStartSeq = -1;

function smaOfLast(n: number): number | null {
  if (closes.length < n) return null;
  let total = 0;
  for (let i = closes.length - n; i < closes.length; i++) total += closes[i];
  return total / n;
}

// Split a buy budget into whole $100 clips (remainder below one clip is dropped).
function buyClips(budget: bigint): BuyInput[] {
  const count = budget / CLIP;
  const orders: BuyInput[] = [];
  for (let i = 0n; i < count; i++) {
    orders.push({ side: 'buy', symbol: SYMBOL, notional_quote_units: CLIP, max_slippage_bps: SLIP_GUARD_BPS });
  }
  return orders;
}

// Split a full exit into roughly $100 chunks at the latest close; the final
// chunk takes whatever quantity remains so the position ends exactly flat.
function sellChunks(state: BarsState, qty: bigint): SellInput[] {
  const positionValue = state.value(SYMBOL, qty);
  let count = positionValue / CLIP;
  if (count < 1n) count = 1n;
  const perChunk = qty / count;
  const orders: SellInput[] = [];
  let sent = 0n;
  for (let i = 0n; i < count; i++) {
    const chunk = i === count - 1n ? qty - sent : perChunk;
    if (chunk <= 0n) continue;
    orders.push({ side: 'sell', symbol: SYMBOL, qty: chunk, max_slippage_bps: SLIP_GUARD_BPS });
    sent += chunk;
  }
  return orders;
}

await runBars({
  onBatch(state, batch) {
    let sawBar = false;
    for (const bar of batch.bars) {
      if (bar.symbol === SYMBOL) {
        closes.push(Number(bar.c));
        sawBar = true;
      }
    }
    if (state.warmingUp || !sawBar) return [];

    const seq = batch.seq;
    const gear = seq < GEAR_SWITCH_SEQ ? ACTIVE_GEAR : PATIENT_GEAR;
    const close = closes[closes.length - 1];
    const position = state.positions.get(SYMBOL);

    if (position !== undefined) {
      const value = state.value(SYMBOL, position.qty);
      const hitTarget = value * BPS >= position.cost * (BPS + gear.takeProfitBps);
      const hitStop = value * BPS <= position.cost * (BPS - gear.stopLossBps);
      const heldTooLong = seq - positionStartSeq >= gear.maxHoldBars;
      if (hitTarget || hitStop || heldTooLong) {
        lastOrderSeq = seq;
        lastBuyClose = null;
        return sellChunks(state, position.qty);
      }
      const ladderStepHit =
        lastBuyClose !== null &&
        close <= lastBuyClose * (1 - gear.addBps / 10_000) &&
        state.cash >= CLIP &&
        value + gear.addSize <= gear.maxPosition + gear.addSize;
      if (ladderStepHit) {
        const spend = gear.addSize < state.cash ? gear.addSize : state.cash;
        lastBuyClose = close;
        lastOrderSeq = seq;
        return buyClips(spend);
      }
      return [];
    }

    if (state.cash < CLIP) return [];
    const anchor = smaOfLast(gear.anchorBars);
    if (anchor === null) return [];

    const idleBatches = seq - lastOrderSeq;
    let shouldEnter = close <= anchor * (1 - gear.dipBps / 10_000);
    if (!shouldEnter && idleBatches >= gear.paceIdleBars) {
      if (seq < GEAR_SWITCH_SEQ) {
        shouldEnter =
          close <= anchor * (1 - gear.paceDipBps / 10_000) || idleBatches >= gear.paceForceBars;
      } else {
        if (paceWaitStartSeq < 0) paceWaitStartSeq = seq;
        shouldEnter =
          close <= anchor * (1 - gear.paceDipBps / 10_000) ||
          seq - paceWaitStartSeq >= gear.paceForceBars - gear.paceIdleBars;
      }
    }
    if (!shouldEnter) return [];

    const spend = gear.entrySize < state.cash ? gear.entrySize : state.cash;
    lastBuyClose = close;
    positionStartSeq = seq;
    lastOrderSeq = seq;
    paceWaitStartSeq = -1;
    return buyClips(spend);
  },
});
