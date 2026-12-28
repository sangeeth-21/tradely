---
name: ftt-rules
description: The up/down rules that public FTT projects on GitHub use, and how each did on past NSE candles. Use when weighing the rule votes shown on the /FTT page.
---

# The rules and what they are worth

Tested on 220 NSE stocks from 11 November to 24 December 2026, at 5, 15 and 30 minutes. Break-even is 54.1%.

| Rule | Right | Read it as |
|---|---|---|
| Trend (9 and 21-candle averages) | 49 to 50% | No use alone |
| Strong trend (ADX over 25) | 49 to 50% | No use alone |
| Band breakout (Bollinger) | 47 to 48% | Slightly wrong: breakouts tended to fall back |
| Ichimoku lines | 49 to 50% | No use alone |
| Average, RSI and MACD | 49 to 50% | No use alone |
| RSI turn (under 30, over 70) | 50 to 51% | Barely better than a coin |
| RSI with average | never fired | Its two conditions exclude each other |
| Learned model | 53 to 54% | The only one better than a coin, still short of break-even |
| All rules voting together | 49 to 50% | Agreement adds nothing: most rules measure the same trend |

# How to use them

- Several trend rules agreeing is one piece of evidence, not several.
- A fast move that stretched the price far from its averages has fallen back slightly more often than it went on.
- The model's chance is close to 50% almost always. 52% and 57% are both small leans.
