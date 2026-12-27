'use strict';

/**
 * The agent's setups, found on finished 5-minute candles only. The live agent and the backtest call the same
 * function, so a tested rule is the rule that trades.
 *   breakout: the first close beyond the first 15 minutes' range, on more volume than the range had, with the
 *             radar reading the same side at strength 60 or more. Stop at the middle of the range (india-trader-skill's rule), target 2R.
 *   zone:     price is inside a strong order block with both higher timeframes agreeing. Stop beyond the
 *             block, target at the next liquidity.
 */
const { analyze, round } = require('../radar/analysis');
const { underlyingPlan } = require('../radar/plan');
const { dayNo, IST_SEC } = require('../radar/sessions');

const VERSION = 'v1';
const OPENING_BARS = 3;
const FIRST_ENTRY = 9 * 60 + 30;
const LAST_ENTRY = 14 * 60 + 45;
const minuteOf = t => Math.floor(((t + IST_SEC) % 86400) / 60);

function breakout(today) {
  const opening = today.slice(0, OPENING_BARS);
  if (today.length <= OPENING_BARS || minuteOf(opening[0].t) !== 555) return null;
  const top = Math.max(...opening.map(b => b.h));
  const bottom = Math.min(...opening.map(b => b.l));
  const last = today[today.length - 1];
  const beyond = b => (b.c > top ? 1 : b.c < bottom ? -1 : 0);
  const dir = beyond(last);
  if (!dir || today.slice(OPENING_BARS, -1).some(b => beyond(b))) return null; // only the first break counts
  const usual = opening.reduce((a, b) => a + b.v, 0) / OPENING_BARS;
  if (usual > 0 && last.v < usual) return null;
  const stop = (top + bottom) / 2;
  return { dir, stop, target: last.c + (last.c - stop) * 2, why: `First close ${dir > 0 ? 'above' : 'below'} the opening range ${round(bottom)}–${round(top)}` };
}

/** sd: the radar's input (symbol, kind, candles, …) with finished candles only. Returns [] or the setups of the last candle. */
function findSignals(sd, { minScore = 60 } = {}) {
  const candles = sd.candles;
  const last = candles[candles.length - 1];
  if (!last) return [];
  const closeMinute = minuteOf(last.t) + 5;
  if (closeMinute < FIRST_ENTRY || closeMinute > LAST_ENTRY) return [];
  const today = candles.filter(b => dayNo(b.t) === dayNo(last.t));
  const b = breakout(today);
  const r = analyze({ ...sd, ltp: last.c });
  if (!r || r.bias === 'choppy') return [];
  const dir = r.bias === 'bullish' ? 1 : -1;
  const out = [];
  const add = (strategy, x) => {
    const stop = round(x.stop);
    const target = round(x.target);
    if (dir * (last.c - stop) <= 0 || dir * (target - last.c) <= 0) return;
    out.push({
      id: `${sd.symbol}-${strategy}-${last.t}`, symbol: sd.symbol, name: sd.name, sector: sd.sector, kind: sd.kind, strategy, version: VERSION, timeframe: '5m',
      dir, candle_t: last.t, reference: last.c, stop, target, score: r.score, bias: r.bias, change_pct: r.change_pct, rvol: r.rvol, atr: r.atr,
      m15: r.mtf['15m']?.align || 0, h1: r.mtf['1h']?.align || 0, oi: r.oi?.label || null, reasons: [x.why],
      invalidation: `A 5-minute price ${dir > 0 ? 'at or below' : 'at or above'} ${stop}`,
    });
  };
  if (r.score < minScore) return [];
  if (b && b.dir === dir) add('breakout', b);
  if (r.zone && r.in_zone && r.mtf['15m']?.align > 0 && r.mtf['1h']?.align > 0) {
    const p = underlyingPlan(r);
    add('zone', { stop: p.stop, target: p.target, why: `Price is inside the ${r.bias} order block ${r.zone.bottom}–${r.zone.top}` });
  }
  return out;
}

module.exports = { findSignals, minuteOf, VERSION, FIRST_ENTRY, LAST_ENTRY };
