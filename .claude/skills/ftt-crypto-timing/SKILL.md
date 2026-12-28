---
name: ftt-crypto-timing
description: When a BTC or ETH up/down guess starts and ends, and how delay, payout and a platform's own price change the result. Use when judging the timing of a prediction on the /FTT page.
---

# Start and end

- A signal is worked out from finished 1-minute candles only, at the start of a minute. It starts there and ends exactly 5 minutes later.
- There is nothing to sell. The trade ends by itself, and only the price at that moment counts.
- A signal can be followed for about 20 seconds. After that, wait for the next one.
- One guess at a time per coin. Several at once are the same bet repeated.

# What the test does not show

- Buying a full minute late cut the 5-minute result by about one point, which is most of a normal signal's lead over break-even.
- At an 80% payout the needed rate is 55.6%. Normal BTC signals do not reach it.
- Other platforms use their own price, not Binance's. The result there is unknown.
- BTC and ETH trade day and night and usually move together, so a guess on both is close to one guess.
- A sudden news move can keep RSI under 30 or over 70 for a long time. The signal then loses several times in a row.
