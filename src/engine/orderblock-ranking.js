'use strict';

const { findSetups, activeAt, setupLevels } = require('./zone-setups');

const IST_OFFSET_MS = 5.5 * 3600 * 1000;

function round2(n) {
  return Math.round(Number(n) * 100) / 100;
}

function istBarDate(bar) {
  if (!bar) return '';
  if (typeof bar.iso === 'string' && /^\d{4}-\d{2}-\d{2}/.test(bar.iso)) {
    return bar.iso.slice(0, 10);
  }
  const ts = Number(bar.ts);
  if (Number.isFinite(ts) && ts > 0) {
    return new Date(ts + IST_OFFSET_MS).toISOString().slice(0, 10);
  }
  return '';
}

function barStartMs(bar) {
  const ts = Number(bar?.ts);
  return Number.isFinite(ts) && ts > 0 ? ts : Date.parse(bar?.iso || '');
}

/**
 * The chart, zone and levels of one stock, from its session's 5-minute candles (see zone-setups.js for
 * the rules). When no block is intact the candles are still returned, with `nz: 1`: the levels then only
 * size the chart, and the page must not show them.
 */
function buildOrderBlockRealData(rawBars, { isBull, ltp, prevClose, quoteDate, nowMs = Date.now() } = {}) {
  if (!Array.isArray(rawBars) || rawBars.length < 2) return null;
  const lastRaw = rawBars[rawBars.length - 1];
  const lastBarDate = istBarDate(lastRaw);
  if (quoteDate && lastBarDate && lastBarDate < quoteDate) {
    return null;
  }

  const bars = rawBars.slice(-75).map(b => ({
    o: Number(b.o),
    h: Number(b.h),
    l: Number(b.l),
    c: Number(b.c),
    v: Number(b.v || 0),
  }));
  const n = bars.length;
  const lastClose = bars[n - 1].c;
  const live = Number(ltp || lastClose);
  const prev = Number(prevClose || 0);
  if (
    prev > 0 &&
    n >= 60 &&
    Math.abs(lastClose - prev) <= Math.max(0.05, prev * 0.0025) &&
    Math.abs(live - lastClose) > Math.max(0.5, lastClose * 0.008)
  ) {
    return null;
  }

  // zones read finished candles only; the last one may still be forming (and takes the live price below)
  const forming = barStartMs(lastRaw) + 5 * 60000 > nowMs;
  const done = bars.slice(0, forming ? n - 1 : n).map(b => ({ ...b }));

  bars[n - 1].c = live;
  bars[n - 1].h = Math.max(bars[n - 1].h, live);
  bars[n - 1].l = Math.min(bars[n - 1].l, live);

  const o = [];
  const h = [];
  const l = [];
  const c = [];
  const v = [];
  const w = [];
  const trs = [];
  let dayH = -Infinity;
  let dayL = Infinity;
  let cumPV = 0;
  let cumV = 0;

  for (let i = 0; i < n; i++) {
    const bar = bars[i];
    o.push(round2(bar.o));
    h.push(round2(bar.h));
    l.push(round2(bar.l));
    c.push(round2(bar.c));
    v.push(Math.round(bar.v));
    dayH = Math.max(dayH, bar.h);
    dayL = Math.min(dayL, bar.l);
    const vol = bar.v > 0 ? bar.v : 1;
    const tp = (bar.h + bar.l + bar.c) / 3;
    cumPV += tp * vol;
    cumV += vol;
    w.push(round2(cumPV / cumV));
    const tr =
      i === 0
        ? bar.h - bar.l
        : Math.max(bar.h - bar.l, Math.abs(bar.h - bars[i - 1].c), Math.abs(bar.l - bars[i - 1].c));
    trs.push(tr);
  }

  const atrSlice = trs.slice(-14);
  const rawAtr = atrSlice.reduce((s, x) => s + x, 0) / Math.max(1, atrSlice.length);
  const rangeFallback = Math.max((dayH - dayL) / 10, live * 0.003);
  const atr = Math.max(0.05, round2(rawAtr > 0 ? rawAtr : rangeFallback));

  const setups = findSetups(done, isBull);
  const cur = activeAt(setups, done.length - 1);
  const vwapEnd = w[n - 1] || round2(live);
  const chart = { iv: 5, o, h, l, c, v, w };
  const base = {
    a: atr,
    hl: [round2(Math.max(dayH, prevClose || dayH)), round2(Math.min(dayL, prevClose || dayL))],
    vw: vwapEnd,
  };

  if (!cur) {
    const lo = round2(dayL);
    const hi = round2(dayH);
    const [sl, t2] = isBull ? [lo, hi] : [hi, lo];
    return {
      ...base,
      nz: 1,
      z: [lo, hi],
      e: [lo, hi, round2(live)],
      sl,
      t: [t2, t2],
      op: [t2, t2],
      k: { ...chart, b: -1, g: -1, u: -1, f: [0, 0, -1, n - 1] },
    };
  }

  const opposite = findSetups(done, !isBull);
  // a setup's levels as they stood after candle `at`
  const levelsAt = (setup, at, price, dayExtreme) =>
    setupLevels(done.slice(0, at + 1), setup, isBull, { price, dayExtreme, opposing: activeAt(opposite, at) });
  const extremeAt = at => {
    const seen = done.slice(0, at + 1);
    return isBull ? Math.max(...seen.map(x => x.h)) : Math.min(...seen.map(x => x.l));
  };
  const histEntry = (setup, s, lv, end) => ({
    s,
    b: setup.base,
    zl: round2(setup.bot),
    zh: round2(setup.top),
    el: round2(setup.bot),
    eh: round2(setup.top),
    E: round2(lv.zone),
    SL: round2(lv.wrong),
    T1: round2(lv.next[0]),
    T2: round2(lv.next[1]),
    end,
  });

  // every stretch of the session a setup was the current one, each at the levels it last had
  const runs = [];
  for (let i = 0; i < done.length; i++) {
    const act = activeAt(setups, i);
    const last = runs[runs.length - 1];
    if (last && last.setup === act) last.to = i;
    else runs.push({ setup: act, from: i, to: i });
  }
  const k = runs.pop();
  const hist = runs
    .filter(r => r.setup)
    .map(r => histEntry(r.setup, Math.min(r.from + 1, n - 1), levelsAt(r.setup, r.to, done[r.to].c, extremeAt(r.to)), Math.min(r.to + 2, n)));
  const lv = levelsAt(cur, done.length - 1, live, isBull ? dayH : dayL);
  hist.push(histEntry(cur, Math.min(k.from + 1, n - 1), lv, n));

  // the fair-value gap the break left, if any, open until price first came back to the block
  const kB = cur.base;
  let f = [0, 0, -1, n - 1];
  for (let i = kB + 1; i < cur.breakIdx; i++) {
    const lo = isBull ? done[i - 1].h : done[i + 1].h;
    const hi = isBull ? done[i + 1].l : done[i - 1].l;
    if (hi <= lo) continue;
    let fill = n - 1;
    for (let j = i + 2; j < n; j++) {
      if (isBull ? bars[j].l <= lo : bars[j].h >= hi) {
        fill = j;
        break;
      }
    }
    f = [round2(lo), round2(hi), i, fill];
    break;
  }

  const eLo = round2(cur.bot);
  const eHi = round2(cur.top);
  const [T1, T2] = lv.next.map(round2);
  const pad = round2(atr * 0.3);
  return {
    ...base,
    z: [eLo, eHi],
    e: [eLo, eHi, round2(lv.zone)],
    sl: round2(lv.wrong),
    t: [T1, T2],
    // how many of the two levels ahead are projected, because no untested high (low) is left there
    pj: lv.projected,
    // times price has come back to the block since it formed
    rt: cur.retests,
    op: [round2(T2 - pad), round2(T2 + pad)],
    k: { ...chart, b: kB, g: -1, u: cur.breakIdx, f, hist },
  };
}

/**
 * Computes flow confluence and strength specifically in the requested direction (`isBull`).
 * Prevents counter-flow stocks (e.g., green price with BEAR flow) from earning opposing flow credit.
 */
function getDirectionalFlowMetrics(c, isBull) {
  const wantSide = isBull ? 'BULL' : 'BEAR';
  const aligned = !c.side || c.side === wantSide;
  const total = Number(c.checks?.length || c.totalChecks || 5);
  let agreeInDir;
  if (Array.isArray(c.checks) && c.checks.length > 0) {
    // Neutral checks count for neither side. Legacy check objects without `state`
    // fall back to the boolean `bull` flag.
    const want = isBull ? 'BULL' : 'BEAR';
    agreeInDir = c.checks.filter(ch =>
      ch.state ? ch.state === want : isBull ? ch.bull : !ch.bull
    ).length;
  } else if (c.side === wantSide) {
    agreeInDir = Number(c.agree || 0);
  } else if (c.side && c.side !== 'FLAT') {
    agreeInDir = Math.max(0, total - Number(c.agree || 0));
  } else {
    agreeInDir = Math.min(total, Number(c.agree || 0));
  }
  const strengthInDir = aligned ? Math.max(0, Math.min(100, Number(c.strengthScore || 0))) : 0;
  return { aligned, agreeInDir, strengthInDir, total };
}

/**
 * Computes a 0–100 Setup Score combining aligned flow strength (60%),
 * directional % momentum (20%), and aligned Order Block proximity/status (20%).
 */
function computeSetupScore(c, isBull) {
  const { strengthInDir } = getDirectionalFlowMetrics(c, isBull);
  const flowPts = strengthInDir * 0.6;
  const absChg = Math.abs(Number(c.chgPct || 0));
  const momPts = Math.min(1, absChg / 5) * 20;

  const alignedOB = isBull
    ? (c.bestBullOB || (c.primaryOB?.bull ? c.primaryOB : null))
    : (c.bestBearOB || (c.primaryOB && !c.primaryOB.bull ? c.primaryOB : null));

  let obPts = 0;
  if (alignedOB && !alignedOB.invalidated && alignedOB.status !== 'MITIGATED') {
    const dist = alignedOB.distPct;
    if (alignedOB.status === 'IN_ZONE' || dist === 0) obPts = 20;
    else if (alignedOB.status === 'RETESTED_HELD') {
      if (dist !== null && dist <= 0.5) obPts = 17;
      else if (dist !== null && dist <= 1.5) obPts = 9;
      else obPts = 4;
    } else if (dist !== null && dist <= 0.5) obPts = 15;
    else if (dist !== null && dist <= 1.5) obPts = 10;
    else obPts = 5;
    // block quality (freshness, impulse size, zone width, VWAP side, time of day) scales the points
    if (Number.isFinite(alignedOB.quality)) obPts *= alignedOB.quality / 100;
  }

  return Math.round((flowPts + momPts + obPts) * 10) / 10;
}

function compareOrderBlockCandidates(a, b, isBull, sort = 'MAX_GAINS') {
  const dir = isBull ? 1 : -1;
  const absChgA = Math.abs(Number(a.chgPct || 0));
  const absChgB = Math.abs(Number(b.chgPct || 0));
  const flowA = Number(a.rupeeFlowCr || 0) * dir;
  const flowB = Number(b.rupeeFlowCr || 0) * dir;
  const dirA = getDirectionalFlowMetrics(a, isBull);
  const dirB = getDirectionalFlowMetrics(b, isBull);

  if (sort === 'SETUP_SCORE') {
    return (
      Number(dirB.aligned) - Number(dirA.aligned) ||
      computeSetupScore(b, isBull) - computeSetupScore(a, isBull) ||
      dirB.agreeInDir - dirA.agreeInDir ||
      dirB.strengthInDir - dirA.strengthInDir ||
      flowB - flowA ||
      absChgB - absChgA
    );
  }

  if (sort === 'FLOW_SCORE') {
    return (
      Number(dirB.aligned) - Number(dirA.aligned) ||
      dirB.agreeInDir - dirA.agreeInDir ||
      dirB.strengthInDir - dirA.strengthInDir ||
      flowB - flowA ||
      absChgB - absChgA
    );
  }

  // MAX_GAINS — rank strictly by % move first, then aligned strength and directional flow
  return (
    absChgB - absChgA ||
    Number(dirB.aligned) - Number(dirA.aligned) ||
    dirB.strengthInDir - dirA.strengthInDir ||
    flowB - flowA
  );
}

module.exports = {
  buildOrderBlockRealData,
  getDirectionalFlowMetrics,
  computeSetupScore,
  compareOrderBlockCandidates,
};
