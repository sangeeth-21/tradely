'use strict';

/**
 * Chart Scanner rules and the Entry Timer. Ported from day-trader-skill (MIT, see LICENSE-day-trader-skill.txt).
 */
const { SLOTS, RANGE, slotOf, closeTime, cents, range } = require('./timemachine');
const { dayNo } = require('../radar/sessions');
const { LAST_ENTRY } = require('../agent/signals');

const MIN_CLOSES = 30;
const LAST_SLOT = (LAST_ENTRY - 555) / 5 - 1; // the last candle that may trigger an entry

/** Wilder's RSI on closes. */
function rsi(closes, n = 14) {
  if (closes.length < n + 1) return null;
  const move = closes.slice(1).map((c, i) => c - closes[i]);
  let up = move.slice(0, n).reduce((a, m) => a + Math.max(0, m), 0) / n;
  let down = move.slice(0, n).reduce((a, m) => a + Math.max(0, -m), 0) / n;
  for (const m of move.slice(n)) {
    up = (up * (n - 1) + Math.max(0, m)) / n;
    down = (down * (n - 1) + Math.max(0, -m)) / n;
  }
  return down ? 100 - 100 / (1 + up / down) : 100;
}

/** Daily setups on closes, oldest first (at least 30). */
function findSetups(c) {
  const last = c[c.length - 1];
  const prev = c[c.length - 2];
  const avg = l => l.reduce((a, b) => a + b, 0) / l.length;
  const r = rsi(c);
  const before = rsi(c.slice(0, -1));
  const five = c.slice(-5);
  const tags = [];
  if (last > Math.max(...c.slice(-21, -1))) tags.push('breakout_20d');
  if (c[c.length - 6] / c[c.length - 16] - 1 > 0.1 && (Math.max(...five) - Math.min(...five)) / last < 0.05) tags.push('bull_flag');
  if (prev < avg(c.slice(-21, -1)) && last > avg(c.slice(-20))) tags.push('reclaim_ma20');
  if (r < 30) tags.push('oversold');
  if (before < 30 && last > prev) tags.push('oversold_bounce');
  return { tags, rsi: r };
}

/**
 * The opening-range breakout of one stock on one day: forming, waiting, triggered or expired.
 * Only closed candles count, a wick beyond the range is not a trigger, and the first close beyond it is the only one.
 */
function entryState(candles, nowSec) {
  if (!candles.length) return null;
  const today = dayNo(candles[candles.length - 1].t);
  const bars = candles.filter(b => dayNo(b.t) === today && b.t + 300 <= nowSec && slotOf(b.t) >= 0 && slotOf(b.t) < SLOTS);
  if (bars.some((b, i) => slotOf(b.t) !== i)) return null; // a gap: the range or the first close cannot be trusted
  if (bars.length < RANGE) return { state: 'forming', bars };
  const o = range(bars);
  const last = bars[bars.length - 1].c;
  const k = bars.findIndex((b, i) => i >= RANGE && i <= LAST_SLOT && (b.c > o.high || b.c < o.low));
  if (k < 0) {
    const side = o.high - last <= last - o.low ? 'buy' : 'sell';
    const level = side === 'buy' ? o.high : o.low;
    return { state: bars.length > LAST_SLOT ? 'expired' : 'waiting', bars, ...o, side, away_pct: cents((Math.abs(level - last) / last) * 100) };
  }
  const usual = (bars[0].v + bars[1].v + bars[2].v) / RANGE;
  return { state: 'triggered', bars, ...o, side: bars[k].c > o.high ? 'buy' : 'sell', k, entry: cents(bars[k].c), time: closeTime(k), ago: bars.length - 1 - k, vol_x: usual ? cents(bars[k].v / usual) : null };
}

module.exports = { MIN_CLOSES, LAST_SLOT, rsi, findSetups, entryState };
