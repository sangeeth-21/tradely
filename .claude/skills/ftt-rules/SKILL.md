---
name: ftt-rules
description: The up/down rules that public FTT projects on GitHub use, and how each did on a year of Bitcoin candles. Use when weighing the rule votes shown on the /FTT page.
---

# The rules and what they are worth

Tested on 1-minute Bitcoin candles from March to December 2026, each guess ending after 5 minutes. Break-even is 54.1% at an 85% payout.

| Rule | Right | Read it as |
|---|---|---|
| The page's bot | 56% | All strategies weighed together, about 23 trades a day. Its weights were learned on 2023 to mid-2025, so these months were new to it |
| RSI under 30 or over 70 | 54.3% | Just past break-even |
| Trend, strong trend, Ichimoku, average with RSI and MACD | 47 to 48% | Worse than a coin: short moves fell back more often than they went on |
| Band breakout (Bollinger) | 45.9% | The worst: a breakout is not a reason to follow it |
| All rules with one equal vote each | 47.7% | Most rules measure the same trend, so agreement adds nothing |

Adding volume, buying pressure, Ethereum's price or the time of day made no measurable difference. A bigger lead of the bot did not make it right more often, so no honest answer is above 57%.

# How to use them

- Several trend rules agreeing is one piece of evidence, not several, and it points slightly the wrong way.
- Below 100% of the way to a trade there is no tested reason to guess.
