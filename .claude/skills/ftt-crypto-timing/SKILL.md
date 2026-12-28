---
name: ftt-crypto-timing
description: When a Bitcoin up/down guess starts and ends, and how delay, payout and a platform's own price change the result. Use when judging the timing of a prediction on the /FTT page.
---

# Start and end

- A signal is worked out from finished 1-minute candles only, at the start of a minute. It starts there and ends exactly 5 minutes later.
- There is nothing to sell. The trade ends by itself, and only the price at that moment counts.
- A signal can be followed for about 20 seconds. After that, wait for the next one.
- One guess at a time. Several at once are the same bet repeated.

# What the test does not show

- Buying a full minute late cut the 5-minute result by about one point, which is most of the signal's lead over break-even.
- At an 80% payout the needed rate is 55.6%. The signal, at 55.3%, just misses it.
- Other platforms use their own price, not Binance's. The result there is unknown.
- Bitcoin trades day and night, so a signal can come at any hour.
- A sudden news move can keep RSI under 20 or over 80 for a long time. The signal then loses several times in a row.
