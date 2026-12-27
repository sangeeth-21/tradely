'use strict';

/**
 * Time Machine: replays the rest of a trading day 10,000 times from a stock's own past 5-minute candles, and runs
 * the same opening-range rule on every past session. A simulation, not a prediction.
 * Ported from day-trader-skill by Jake Schincariol (MIT, see LICENSE-day-trader-skill.txt), for NSE hours.
 */
const { dayNo, dayStr, IST_SEC, hhmm } = require('../radar/sessions');

const OPEN = 555; // 09:15
const SLOTS = 72; // 5-minute candles from 09:15 to 15:15, when day trades are closed
const RANGE = 3; // the opening range: 09:15 to 09:30
const MIN_SESSIONS = 20;
const COST_PCT = 0.06; // round trip, % of price: charges and slippage
const BAND_Q = [0.05, 0.25, 0.5, 0.75, 0.95];
const BAND_PATHS = 2000;

const slotOf = t => ((((t + IST_SEC) % 86400) / 60) - OPEN) / 5;
const closeTime = slot => hhmm(OPEN + 5 * (slot + 1));
const cents = v => Math.round(v * 100) / 100;
const mean = l => l.reduce((a, b) => a + b, 0) / l.length;

/** Whole sessions only: every candle from 09:15 to 15:15. Holiday sessions and days with gaps are left out. */
function fullSessions(bars) {
  const days = new Map();
  for (const b of bars) {
    const slot = slotOf(b.t);
    if (!Number.isInteger(slot) || slot < 0 || slot >= SLOTS) continue;
    const d = dayNo(b.t);
    if (!days.has(d)) days.set(d, []);
    days.get(d)[slot] = b;
  }
  return [...days].filter(([, l]) => l.length === SLOTS && !l.includes(undefined)).sort((a, b) => a[0] - b[0])
    .map(([, l]) => ({ day: dayStr(l[0].t), bars: l }));
}

/** pool[i]: candle i of every session as [high, low, close] over the close before it. */
function buildPool(sessions) {
  const pool = Array.from({ length: SLOTS }, () => []);
  for (const { bars } of sessions) {
    for (let i = 1; i < SLOTS; i++) {
      const pc = bars[i - 1].c;
      pool[i].push([bars[i].h / pc, bars[i].l / pc, bars[i].c / pc]);
    }
  }
  return pool;
}

/** A small seeded generator, so the same plan on the same candles always gives the same numbers. */
function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Replays the candles after slot `k`. A candle that touches both the stop and the target counts as the stop. */
function simulate(pool, { side, entry, stop, target }, k, { replays = 10000, seed = 19, window = 2 } = {}) {
  const dir = side === 'buy' ? 1 : -1;
  const risk = dir * (entry - stop);
  const rTarget = (dir * (target - entry)) / risk;
  const last = SLOTS - 1;
  const draw = (rand, i) => {
    const slot = Math.min(last, Math.max(1, i + Math.floor(rand() * (2 * window + 1)) - window));
    return pool[slot][Math.floor(rand() * pool[slot].length)];
  };
  let rand = rng(seed);
  const n = { target: 0, stop: 0, close: 0 };
  let green = 0;
  let sumR = 0;
  const closes = new Float64Array(replays);
  for (let r = 0; r < replays; r++) {
    let p = entry;
    let outcome = null;
    for (let i = k + 1; i <= last; i++) {
      const [h, l, c] = draw(rand, i);
      if (!outcome) {
        if (dir > 0 ? p * l <= stop : p * h >= stop) outcome = 'stop';
        else if (dir > 0 ? p * h >= target : p * l <= target) outcome = 'target';
      }
      p *= c;
    }
    closes[r] = p;
    n[outcome || 'close']++;
    if (outcome === 'target' || (!outcome && dir * (p - entry) > 0)) green++;
    sumR += outcome === 'target' ? rTarget : outcome === 'stop' ? -1 : (dir * (p - entry)) / risk;
  }
  closes.sort();
  const at = (l, q) => cents(l[Math.min(l.length - 1, Math.floor(q * l.length))]);
  rand = rng(seed);
  const columns = Array.from({ length: last - k + 1 }, () => new Float64Array(BAND_PATHS));
  for (let r = 0; r < BAND_PATHS; r++) {
    let p = entry;
    columns[0][r] = p;
    for (let i = k + 1; i <= last; i++) columns[i - k][r] = p *= draw(rand, i)[2];
  }
  return {
    replays, seed, p_target: n.target / replays, p_stop: n.stop / replays, p_neither: n.close / replays, p_green: green / replays,
    median: at(closes, 0.5), low: at(closes, 0.05), high: at(closes, 0.95),
    avg_r: sumR / replays, avg_net: sumR / replays - (entry * COST_PCT) / 100 / risk, r_target: rTarget,
    bands: columns.map(c => {
      c.sort();
      return BAND_Q.map(q => at(c, q));
    }),
  };
}

const range = bars => ({ high: Math.max(...bars.slice(0, RANGE).map(b => b.h)), low: Math.min(...bars.slice(0, RANGE).map(b => b.l)) });

/** Stop at the middle of the opening range, or at its far end; target at `r` times the risk. Null when there is no risk to measure. */
function planFor(side, entry, { high, low }, { stop = 'mid', r = 2 } = {}) {
  const dir = side === 'buy' ? 1 : -1;
  const raw = stop === 'mid' ? (high + low) / 2 : dir > 0 ? low : high;
  const c = Math.round(raw * 1e6) / 1e4;
  const at = (dir > 0 ? Math.floor(c) : Math.ceil(c)) / 100; // rounded away from the entry
  const risk = dir * (entry - at);
  return risk > 0 ? { side, entry, stop: at, target: cents(entry + dir * r * risk), risk: cents(risk), r } : null;
}

/** How a trade opened at the close of slot `k` goes on these candles; 'open' when neither level was hit yet. */
function follow(plan, bars, k) {
  const dir = plan.side === 'buy' ? 1 : -1;
  for (const b of bars.slice(k + 1)) {
    if (dir > 0 ? b.l <= plan.stop : b.h >= plan.stop) return { outcome: 'stop', r: -1 };
    if (dir > 0 ? b.h >= plan.target : b.l <= plan.target) return { outcome: 'target', r: (dir * (plan.target - plan.entry)) / plan.risk };
  }
  return { outcome: 'open', r: (dir * (bars[bars.length - 1].c - plan.entry)) / plan.risk };
}

/** The same rule on past sessions: in at the first close beyond the opening range, up to slot `lastEntry`. */
function historyReplay(sessions, side, opts, lastEntry = SLOTS - 1) {
  const trades = [];
  for (const { day, bars } of sessions) {
    const o = range(bars);
    const k = bars.findIndex((b, i) => i >= RANGE && i <= lastEntry && (side === 'buy' ? b.c > o.high : b.c < o.low));
    const plan = k < 0 ? null : planFor(side, cents(bars[k].c), o, opts);
    if (!plan) continue;
    const { outcome, r } = follow(plan, bars, k);
    trades.push({ day, time: closeTime(k), outcome, r, net: r - (plan.entry * COST_PCT) / 100 / plan.risk });
  }
  return summarise(trades, sessions.length);
}

function summarise(trades, sessions) {
  const count = x => trades.filter(t => t.outcome === x).length;
  return {
    sessions, n: trades.length, target: count('target'), stop: count('stop'), close: count('open'), green: trades.filter(t => t.net > 0).length,
    avg_r: trades.length ? mean(trades.map(t => t.r)) : null, avg_net: trades.length ? mean(trades.map(t => t.net)) : null,
  };
}

/** One plain line from the odds. A bigger target needs to win less often: break-even is 1 in (1 + R). */
function verdict({ p_target: pt, p_stop: ps, p_neither: pn, r_target: r, avg_r: avg }) {
  const pc = v => `${(100 * v).toFixed(0)}%`;
  if (pt + ps <= 0) return { lean: 0, text: 'No replay reached the stop or the target by 15:15.', notes: [] };
  const share = pt / (pt + ps);
  const even = 1 / (1 + r);
  const d = share - even;
  const lean = Math.abs(d) < 0.05 ? 0 : Math.sign(d);
  const head = !lean ? (Math.abs(r - 1) < 0.005 ? 'Close to a coin flip' : 'Close to break-even') : `${Math.abs(d) < 0.15 ? 'Leans' : 'Strongly'} toward the ${lean > 0 ? 'target' : 'stop'}`;
  const notes = [];
  if (pn > 0.4) notes.push(`${pc(pn)} of the replays hit neither by 15:15, so the price then decides those.`);
  if (lean && avg && Math.sign(avg) !== lean) notes.push('The average result points the other way, because of the replays that hit neither.');
  return { lean, text: `${head}. The target has to come first in ${pc(even)} of the replays that hit a side; it did in ${pc(share)}.`, notes };
}

module.exports = { SLOTS, RANGE, MIN_SESSIONS, COST_PCT, slotOf, closeTime, cents, fullSessions, buildPool, simulate, range, planFor, follow, historyReplay, verdict };
