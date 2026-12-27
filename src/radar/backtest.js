'use strict';

/**
 * How the radar score did on past sessions. At fixed times of each day the analysis runs on the candles
 * finished by then (no later ones), and the result is compared with what price did next.
 */
const { analyze } = require('./analysis');
const { underlyingPlan } = require('./plan');
const { dayNo, dayStr, IST_SEC } = require('./sessions');

const TIMES = [615, 675, 735, 795, 840]; // 10:15, 11:15, 12:15, 13:15, 14:00 IST
const HISTORY = 10; // sessions the analysis sees, today included
const EXIT_MIN = 15 * 60 + 15;
const COST_PCT = 0.06; // round trip, % of price: charges and slippage
const BUCKETS = [[1, 25], [25, 40], [40, 60], [60, 101]];

const minuteOf = t => Math.floor((((t + IST_SEC) % 86400) + 86400) % 86400 / 60);

/** Every directional reading of one stock, with what happened after it. */
function samplesFor(symbol, candles, times = TIMES) {
  const days = [];
  for (const c of candles) {
    const d = dayNo(c.t);
    if (!days.length || days[days.length - 1].d !== d) days.push({ d, bars: [] });
    days[days.length - 1].bars.push(c);
  }
  const out = [];
  for (let i = HISTORY - 1; i < days.length; i++) {
    const bars = days[i].bars;
    const past = days.slice(i - HISTORY + 1, i).flatMap(x => x.bars);
    for (const at of times) {
      const seen = bars.filter(c => minuteOf(c.t) + 5 <= at);
      const next = bars.filter(c => minuteOf(c.t) >= at && minuteOf(c.t) < EXIT_MIN);
      if (seen.length < 6 || next.length < 12) continue;
      const r = analyze({ symbol, kind: 'stock', candles: [...past, ...seen] });
      if (!r || r.bias === 'choppy') continue;
      const dir = r.bias === 'bullish' ? 1 : -1;
      const entry = next[0].o;
      const ret = c => ((c.c - entry) / entry) * 100 * dir;
      out.push({
        day: dayStr(bars[0].t), at, symbol, dir, score: r.score, in_zone: r.in_zone, zone: Boolean(r.zone),
        htf: Object.values(r.mtf).reduce((a, v) => a + (v?.align || 0), 0), trap: r.trap ? r.trap.dir * dir : 0,
        hour: ret(next[11]), close: ret(next[next.length - 1]), plan: planResult(r, next, dir),
      });
    }
  }
  return out;
}

/** The zone plan as a limit order: filled only if price comes back; a bar that touches both stop and target counts as the stop. */
function planResult(r, next, dir) {
  if (!r.zone) return null;
  const p = underlyingPlan(r);
  const risk = Math.abs(p.entry - p.stop);
  if (!(risk > 0) || p.rr < 1) return null;
  const cost = (p.entry * COST_PCT) / 100 / risk;
  let filled = false;
  for (const c of next) {
    if (!filled) {
      if (dir > 0 ? c.l > p.entry : c.h < p.entry) continue;
      filled = true;
    }
    if (dir > 0 ? c.l <= p.stop : c.h >= p.stop) return -1 - cost;
    if (dir > 0 ? c.h >= p.target : c.l <= p.target) return p.rr - cost;
  }
  return filled ? ((next[next.length - 1].c - p.entry) * dir) / risk - cost : null;
}

/** Averages with the error of the mean taken over days, since stocks on one day move together. */
function summarise(samples) {
  const byDay = new Map();
  for (const s of samples) {
    if (!byDay.has(s.day)) byDay.set(s.day, []);
    byDay.get(s.day).push(s);
  }
  const mean = l => (l.length ? l.reduce((a, x) => a + x, 0) / l.length : null);
  const n2 = (v, d = 2) => (v === null ? null : Number(v.toFixed(d)));
  const stat = key => {
    const avg = mean(samples.map(s => s[key]));
    if (avg === null) return { right: null, avg: null, err: null };
    let v = 0;
    for (const list of byDay.values()) v += list.reduce((a, s) => a + s[key] - avg, 0) ** 2;
    return { right: n2((samples.filter(s => s[key] > 0).length / samples.length) * 100, 1), avg: n2(avg, 3), err: n2(Math.sqrt(v) / samples.length, 3) };
  };
  const plans = samples.map(s => s.plan).filter(x => x !== null);
  return {
    n: samples.length, days: byDay.size, hour: stat('hour'), close: stat('close'),
    plan: { n: plans.length, win: plans.length ? n2((plans.filter(x => x > 0).length / plans.length) * 100, 1) : null, avgR: n2(mean(plans)) },
  };
}

function report(samples) {
  const days = [...new Set(samples.map(s => s.day))].sort();
  return {
    from: days[0] || null, to: days[days.length - 1] || null, sessions: days.length, cost_pct: COST_PCT,
    all: summarise(samples),
    buckets: BUCKETS.map(([lo, hi]) => ({ from: lo, to: Math.min(hi - 1, 100), ...summarise(samples.filter(s => s.score >= lo && s.score < hi)) })),
  };
}

module.exports = { samplesFor, planResult, summarise, report, TIMES };
