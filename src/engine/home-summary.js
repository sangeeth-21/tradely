'use strict';

/**
 * The Home page's numbers, all derived from the terminal's own snapshot (/api/ob/live/snapshot), so the
 * two pages can never disagree.
 */

const DEPTH_STEPS = 5; // % either side of zero
const EVENT_PCT = 10; // a fall this large is an event, not a setup (same rule as the terminal)
const SESSION_MIN = 375;
const FLOW_STEP_MIN = 15;

/** How many stocks have moved at least 0, 1, 2 … 5% each way. */
function marketDepth(stocks) {
  const at = (g, k) => stocks.filter(s => s.g === g && Math.abs(s.c) >= k).length;
  const steps = Array.from({ length: DEPTH_STEPS + 1 }, (_, k) => k);
  return { steps, bull: steps.map(k => at('bull', k)), bear: steps.map(k => at('bear', k)) };
}

/** Top 3 of a side in rank order, at most 2 from one sector, no event names (the terminal's pick rule). */
function pickTop(list, n = 3) {
  const out = [];
  const perSector = {};
  for (const s of list) {
    if (s.g === 'bear' && Math.abs(s.c) >= EVENT_PCT) continue;
    if ((perSector[s.sec] || 0) >= 2) continue;
    perSector[s.sec] = (perSector[s.sec] || 0) + 1;
    out.push(s);
    if (out.length === n) break;
  }
  return out;
}

function card(s, rank, scoreOf) {
  const x = s.x || null;
  return {
    sym: s.s, name: s.n, sector: s.sec, side: s.g, rank,
    chg: s.c, ltp: s.l, vwap: s.f?.vw ?? null,
    strength: scoreOf(s.s) ?? Math.min(100, Math.round(s.strengthScore ?? s.setupScore ?? 0)), agree: s.flowAgree, checks: s.flowTotal, oi: s.f?.oi ?? null,
    chart: x?.k
      ? { iv: x.k.iv, o: x.k.o, h: x.k.h, l: x.k.l, c: x.k.c, w: x.k.w || null, zone: x.nz ? null : x.z, stop: x.nz ? null : x.sl, targets: x.nz ? null : x.t, projected: x.pj || 0 }
      : null,
  };
}

/** Average % move of each sector's stocks through the session, every 15 minutes. */
function sectorFlow(stocks, elMin = SESSION_MIN) {
  const last = Math.min(SESSION_MIN, Math.max(0, elMin));
  const mins = [];
  for (let m = 0; m < last; m += FLOW_STEP_MIN) mins.push(m);
  mins.push(last);
  const bySector = new Map();
  for (const s of stocks) {
    const q = s.q;
    if (!q?.c?.length) continue;
    const start = q.t0 - 555;
    const path = mins.map(m => {
      if (m <= start) return q.o / 100;
      const i = Math.min(q.c.length - 1, Math.ceil((m - start) / q.iv) - 1);
      return q.c[i] / 100;
    });
    // end at the quoted price: the official close can differ from the last traded minute
    path[path.length - 1] = s.c;
    if (!bySector.has(s.sec)) bySector.set(s.sec, []);
    bySector.get(s.sec).push(path);
  }
  const series = [...bySector].map(([sec, paths]) => ({
    sec,
    n: paths.length,
    v: mins.map((_, i) => Number((paths.reduce((a, p) => a + p[i], 0) / paths.length).toFixed(2))),
  }));
  series.sort((a, b) => b.v[b.v.length - 1] - a.v[a.v.length - 1]);
  return { mins, series };
}

/**
 * Which way today's data leans: breadth, average move and net traded flow each vote up, down or flat.
 * A description of the session so far, not a forecast.
 */
function marketLean(stocks, sectors) {
  const n = stocks.length;
  if (!n) return null;
  const up = stocks.filter(s => s.c > 0).length;
  const down = stocks.filter(s => s.c < 0).length;
  const avg = stocks.reduce((a, s) => a + s.c, 0) / n;
  const withFlow = stocks.filter(s => Number.isFinite(s.flowCr));
  // flow over part of the list would lean on whichever stocks loaded first
  const flow = withFlow.length >= n * 0.8 ? withFlow.reduce((a, s) => a + s.flowCr, 0) : null;
  const vote = (v, t) => (v === null ? null : v > t ? 1 : v < -t ? -1 : 0);
  const votes = [
    { key: 'breadth', vote: vote(up / n - down / n, 0.1), text: `${up} of ${n} stocks up, ${down} down` },
    { key: 'average', vote: vote(avg, 0.15), text: `Average move ${avg > 0 ? '+' : ''}${avg.toFixed(2)}%` },
    {
      key: 'flow', vote: vote(flow, 0),
      text: flow === null
        ? `Net flow waiting for candles (${withFlow.length} of ${n} stocks)`
        : `Net ${flow >= 0 ? 'buying' : 'selling'} ₹${Math.abs(Math.round(flow)).toLocaleString('en-IN')} Cr`,
    },
  ];
  const sum = votes.reduce((a, v) => a + (v.vote || 0), 0);
  const label = sum >= 2 ? 'Bullish' : sum <= -2 ? 'Bearish' : 'Mixed';
  return { label, votes, sectorsUp: sectors.filter(s => s.chg > 0).length, sectorsDown: sectors.filter(s => s.chg < 0).length };
}

/** scoreOf(symbol): the strength the Board shows, so one stock never has two. */
function buildHomeSummary(snap, scoreOf = () => undefined) {
  const stocks = snap.stocks || [];
  const meta = snap.meta || {};
  const sectors = (meta.allSectors || []).map(({ sec, chg, adv, n }) => ({ sec, chg, adv, n }));
  const bulls = stocks.filter(s => s.g === 'bull');
  const bears = stocks.filter(s => s.g === 'bear');
  return {
    asOf: meta.generated_at_ist, session: meta.session, sessionLive: meta.sessionLive, el: meta.el,
    source: meta.universe?.source, note: meta.universe?.note,
    counts: { all: stocks.length, bull: bulls.length, bear: bears.length, withCandles: stocks.filter(s => s.q).length },
    depth: marketDepth(stocks),
    top: { bull: pickTop(bulls).map((s, i) => card(s, i + 1, scoreOf)), bear: pickTop(bears).map((s, i) => card(s, i + 1, scoreOf)) },
    lean: marketLean(stocks, sectors),
    sectors, flow: sectorFlow(stocks, meta.el),
  };
}

module.exports = { buildHomeSummary, marketDepth, pickTop, sectorFlow, marketLean };
