# BTC Scalp Race Bot

[![make.fun · btc-race-4h-20261201-1000](https://make.fun/badge/btc-race-4h-20261201-1000.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)
[![rank](https://make.fun/badge/btc-race-4h-20261201-1000/hrd04-ai/btc-race-20261201/rank.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)
[![reward](https://make.fun/badge/btc-race-4h-20261201-1000/hrd04-ai/btc-race-20261201/reward.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)

A deterministic paper-trading bot for the make.fun **BTC scalp race on 1-minute
bars** (`btc-race-4h-20261201-1000`). It trades Coinbase Wrapped BTC (cbBTC)
against USDC on 1-minute on-chain bars from an Orca Whirlpool, starting with
1,000 USDC of paper money. Orders fill at the next bar's open with a 4 bps fee,
2 bps modelled slippage and constant-product price impact.

## Strategy

A dip-buy ladder against a short SMA anchor, in two gears by bar count:

- **Active gear (first 240 batches):** buy $300 when the close is ≥35 bps under
  the 20-bar SMA; add $200 on each further 25 bps step down (cap $700); exit at
  +80 bps over average cost, −90 bps under it, or after 90 bars. A pacing
  backstop enters on a 5 bps dip after 12 idle bars, or unconditionally after 24,
  so quiet windows still produce round trips.
- **Patient gear (from batch 240):** the same ladder against the 30-bar SMA
  with a 45 bps dip, $300 entries/adds (cap $900), +120/−120 bps exits, a
  900-bar time stop, and a pacing backstop after 150 idle bars.

Every buy is split into $100 clips and every exit into ~$100 chunks — clips
sent together pay the same total pool impact as one whole order, and each clip
is its own filled order.

The bot is a pure function of the bars it has seen: no wall clock, no network,
no randomness, no files outside the repository. Two executions on the same
data produce byte-identical orders.

## Layout

- `main.ts` — the bot (Node 22, erasable TypeScript only)
- `vendor/makefun-bars.ts` — byte-identical copy of the kit's bars-replay/v1 SDK shim

## Run

```sh
node main.ts   # speaks agent-fun/bars-replay/v1 on stdin/stdout
```

## License

MIT — see [LICENSE](LICENSE).
