---
name: ftt-rules
description: The up/down rules that public FTT projects on GitHub use, and how each did on a year of BTC and ETH candles. Use when weighing the rule votes shown on the /FTT page.
---

# The rules and what they are worth

Tested on 1-minute BTC and ETH candles from 29 June to 27 December 2026, each guess ending after 5 minutes. Break-even is 54.1% at an 85% payout.

| Rule | Right | Read it as |
|---|---|---|
| Strong signal | 60.4% | The best one found, about two a day. An RSI turn after a move far outside the usual on 1-minute and 5-minute candles |
| Normal signal, ETH | 56% | A little past break-even. RSI under 30 says up, over 70 says down |
| Normal signal, BTC | 53.5% | Just short of break-even |
| Learned model | 52.9% | Better than a coin, short of break-even |
| Trend, strong trend, Ichimoku, average with RSI and MACD | 47 to 48% | Worse than a coin: short moves fell back more often than they went on |
| Band breakout (Bollinger) | 45.7% | The worst: a breakout is not a reason to follow it |
| All rules voting together | 47.4% | Most rules measure the same trend, so agreement adds nothing |

768 stricter versions of the signal were tried. None was right 70% of the time in both halves of the year, so no honest answer is above 61%.

# How to use them

- Several trend rules agreeing is one piece of evidence, not several, and it points slightly the wrong way.
- Without a signal there is no tested reason to guess.
