---
name: nse-confidence-check
description: Scores confidence honestly for an intraday setup and favours no trade when the evidence is mixed. Use as the last step before choosing a setup.
---

# How sure are you, really?

Count the checks that clearly agree with the setup: 15-minute trend, 1-hour trend, volume above usual, index direction, sector direction, futures positions. A missing number counts as not agreeing.

- 6 agree: confidence 75 to 85.
- 5 agree: 60 to 75.
- 4 agree: 45 to 60.
- 3 or fewer: pass.

Then lower it by 10 for each of these: reward for the risk below 1.8 after charges, already one loss today, or a move today above 5% for a stock.

Never go above 85. Do not raise confidence because there have been no trades today. No trade is a good result on most candles.
