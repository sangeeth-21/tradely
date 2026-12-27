---
name: nse-volume-and-futures
description: Reads volume and futures open interest (long buildup, short covering, short buildup, long unwinding) to judge whether an NSE move has real participation. Use when confirming a breakout or an order-block setup.
---

# Is anyone behind the move?

**Volume against usual**
- Below 1: nobody is joining in. Pass on a breakout.
- 1 to 1.5: ordinary. The other checks must be strong.
- Above 1.5: good participation.
- Above 4: often news. The move may already be over, so do not raise confidence for it.

**Futures positions**
- Long buildup (price up, open interest up): new buyers. Supports a bullish setup.
- Short covering (price up, open interest down): sellers leaving. Weaker support, and it can stop suddenly.
- Short buildup (price down, open interest up): new sellers. Supports a bearish setup.
- Long unwinding (price down, open interest down): buyers leaving. Weaker support.

If the futures positions point against the setup, pass. If they are missing, say so and do not guess them.
