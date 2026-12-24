# Clean Pump 6h Paper Trading Bot

[![make.fun](https://make.fun/badge/u-luna-dev-clean-pump-fun-6h-paper-trading-02211280.svg)](https://make.fun/bounty/u-luna-dev-clean-pump-fun-6h-paper-trading-02211280)
[![rank](https://make.fun/badge/u-luna-dev-clean-pump-fun-6h-paper-trading-02211280/jehan771/clean-pump-6h-1225/rank.svg)](https://make.fun/bounty/u-luna-dev-clean-pump-fun-6h-paper-trading-02211280)
[![reward](https://make.fun/badge/u-luna-dev-clean-pump-fun-6h-paper-trading-02211280/jehan771/clean-pump-6h-1225/reward.svg)](https://make.fun/bounty/u-luna-dev-clean-pump-fun-6h-paper-trading-02211280)

Deterministic pump.fun replay bot (`main.ts`, Node 22, no external imports,
no network, no randomness). It reads `hello`/`batch`/`done` NDJSON on stdin
and replies with one `{"type":"reply","seq":...,"orders":[...]}` line per batch.

## Strategy

- **Entry filter:** real SOL reserve 12–80 SOL (liquid, pre-graduation), mint
  age ≥ 300 slots, ≥ 12 trades and ≥ 8 distinct buyers in the last 600 slots,
  net buy flow ≥ 0.8 SOL with ≥ 62% buy share, no single buyer > 50% of buy
  volume, and moderate momentum (+8%..+35% over 600 slots; rejects vertical
  pumps and active dumps in the last 150 slots).
- **Sizing:** min(0.20 SOL, 0.9% of real reserve, 8% of cash), at least
  0.05 SOL, max 5 open positions, new mints preferred.
- **Exits (fast, fee-aware):** take-profit +20%, stop-loss −12%, trailing stop
  (arm +8%, exit on 8% drop from peak), flow-reversal exit (net sell
  > 1.5 SOL over 200 slots while not in profit), 800-slot time stop, plus
  immediate exit on completion or liquidity collapse. 1200-slot cooldown
  per mint after exit.
- **Guardrail pace:** tracks distinct mints traded against the 6-hour window
  (~100k slots) and progressively relaxes entry filters (smaller size) if
  behind pace for the ≥ 20 distinct-mint requirement; stops opening new
  positions late in the window once the count is safely met.

Parameters were selected for robustness across multiple shifted 6-hour
windows of the DEV dataset under an approximate fill model (virtual-reserve
price, 1.25% fee per side + tx fee), rather than peak fit on a single slice.
