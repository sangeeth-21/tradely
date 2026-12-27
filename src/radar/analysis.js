'use strict';

/**
 * BlockRadar's price-action analysis: swings, order blocks, resting liquidity, liquidity traps,
 * support / resistance and a 0-100 strength score, from several days of 5-minute candles.
 * Ported from BlockRadar's engine.py (MIT, see LICENSE-BlockRadar.txt); test/radar-engine.test.js
 * compares it with the original's output.
 *
 * Order blocks here are a model built from candles, not anything read from an institutional order book.
 * Candle: { t (seconds), o, h, l, c, v }, oldest first.
 */
const { dayNo, aggregate, openMinute } = require('./sessions');

const SWING = 3;
const MIN_DISPLACEMENT_ATR = 1.2; // how strong the move away from a block must be
const OB_SEARCH_BACK = 6; // bars to look back for the last opposite candle
const EQUAL_LEVEL_ATR = 0.15; // tolerance for "equal highs / equal lows"
const TRAP_LOOKBACK = 6; // bars in which a liquidity sweep counts as recent
const WORK_SESSIONS = 6; // 5-minute sessions used for structure
const HTF = { '15m': [15, 3], '1h': [60, 2] }; // minutes per bar, swing size

const clamp = (x, lo, hi) => Math.max(lo, Math.min(hi, x));
const round = (x, d = 2) => {
  const k = 10 ** d;
  return Math.round((x + Number.EPSILON) * k) / k;
};
const maxOf = (list, f) => list.reduce((a, x) => Math.max(a, f(x)), -Infinity);
const minOf = (list, f) => list.reduce((a, x) => Math.min(a, f(x)), Infinity);
const sumOf = (list, f) => list.reduce((a, x) => a + f(x), 0);

function atr(candles, n = 14) {
  if (candles.length < 2) return Math.max(candles.length ? candles[0].h - candles[0].l : 0, 1e-9);
  const from = Math.max(1, candles.length - n);
  let sum = 0;
  for (let i = from; i < candles.length; i++) {
    const c = candles[i];
    const p = candles[i - 1];
    sum += Math.max(c.h - c.l, Math.abs(c.h - p.c), Math.abs(c.l - p.c));
  }
  return Math.max(sum / (candles.length - from), 1e-9);
}

/** Fractal swing points as [index, price] lists. */
function findSwings(candles, k = SWING) {
  const highs = [];
  const lows = [];
  for (let i = k; i < candles.length - k; i++) {
    const { h, l } = candles[i];
    let top = true;
    let topStrict = false;
    let low = true;
    let lowStrict = false;
    for (let j = i - k; j <= i + k; j++) {
      if (j === i) continue;
      if (candles[j].h > h) top = false;
      else if (candles[j].h < h) topStrict = true;
      if (candles[j].l < l) low = false;
      else if (candles[j].l > l) lowStrict = true;
    }
    if (top && topStrict) highs.push([i, h]);
    if (low && lowStrict) lows.push([i, l]);
  }
  return { highs, lows };
}

function buildBlock(candles, swingIdx, breakIdx, atrVal, bullish) {
  let legStart = swingIdx;
  for (let j = swingIdx + 1; j <= breakIdx; j++) {
    if (bullish ? candles[j].l < candles[legStart].l : candles[j].h > candles[legStart].h) legStart = j;
  }
  let idx = legStart;
  for (let j = legStart; j >= Math.max(legStart - OB_SEARCH_BACK, 0); j--) {
    if (bullish ? candles[j].c < candles[j].o : candles[j].c > candles[j].o) {
      idx = j;
      break;
    }
  }
  const oc = candles[idx];
  let top = oc.h;
  let bottom = oc.l;
  // very tall candles: the body plus the wick on the far side only
  if (top - bottom > 1.5 * atrVal) {
    if (bullish) top = Math.max(oc.o, oc.c);
    else bottom = Math.min(oc.o, oc.c);
  }
  const leg = candles.slice(idx, breakIdx + 1);
  const displacement = (bullish ? maxOf(leg, x => x.h) - top : bottom - minOf(leg, x => x.l)) / atrVal;
  if (displacement < MIN_DISPLACEMENT_ATR) return null;

  let fvg = false;
  for (let m = idx + 1; m <= breakIdx && m + 1 < candles.length; m++) {
    if (bullish ? candles[m + 1].l > candles[m - 1].h : candles[m + 1].h < candles[m - 1].l) {
      fvg = true;
      break;
    }
  }
  const before = candles.slice(Math.max(0, breakIdx - 20), breakIdx);
  const avgV = before.length ? sumOf(before, x => x.v) / before.length || 1 : 1;
  const volRatio = sumOf(leg, x => x.v) / leg.length / avgV;
  return {
    kind: bullish ? 'bull' : 'bear',
    top: round(top),
    bottom: round(bottom),
    t: oc.t,
    idx,
    break_idx: breakIdx,
    break_t: candles[breakIdx].t,
    displacement_atr: round(displacement),
    fvg,
    strength: Math.round(clamp(displacement / 4, 0, 1) * 60 + (fvg ? 20 : 0) + clamp(volRatio - 1, 0, 1) * 20),
  };
}

/**
 * Bullish block: the last falling candle before a forceful move that closes beyond an earlier swing
 * high. Bearish is the mirror image. Each block says how often price came back and whether a later
 * candle closed through it.
 */
function findOrderBlocks(candles, atrVal, swing = SWING) {
  const { highs, lows } = findSwings(candles, swing);
  const obs = [];
  let structure = 0; // +1 the last break was up, -1 down
  let hi = 0;
  let lo = 0;
  let usedHigh = -1;
  let usedLow = -1;
  for (let i = 0; i < candles.length; i++) {
    // a swing is only known once `swing` more bars have closed
    while (hi < highs.length && highs[hi][0] + swing <= i) hi++;
    while (lo < lows.length && lows[lo][0] + swing <= i) lo++;
    const close = candles[i].c;
    if (hi) {
      const [k, level] = highs[hi - 1];
      if (k !== usedHigh && close > level) {
        usedHigh = k;
        const ob = buildBlock(candles, k, i, atrVal, true);
        if (ob) obs.push(ob);
        structure = 1;
      }
    }
    if (lo) {
      const [k, level] = lows[lo - 1];
      if (k !== usedLow && close < level) {
        usedLow = k;
        const ob = buildBlock(candles, k, i, atrVal, false);
        if (ob) obs.push(ob);
        structure = -1;
      }
    }
  }
  for (const ob of obs) {
    let touches = 0;
    let broken = false;
    let inside = false;
    for (let j = ob.break_idx + 1; j < candles.length; j++) {
      const c = candles[j];
      if (ob.kind === 'bull' ? c.c < ob.bottom : c.c > ob.top) {
        broken = true;
        ob.broken_t = c.t;
        break;
      }
      const now = ob.kind === 'bull' ? c.l <= ob.top : c.h >= ob.bottom;
      if (now && !inside) touches++;
      inside = now;
    }
    ob.touches = touches;
    ob.status = broken ? 'broken' : touches ? 'tested' : 'fresh';
  }
  return { obs, structure, highs, lows };
}

/** Where stops are likely to rest: equal highs / lows, the previous day's extremes, unswept swings. */
function liquidityLevels(candles, highs, lows, atrVal, prevDay) {
  const tol = EQUAL_LEVEL_ATR * atrVal;
  const levels = [];
  const sweptAfter = (idx, price, side) => {
    for (let j = idx + 1; j < candles.length; j++) {
      if (side === 'BSL' ? candles[j].h > price : candles[j].l < price) return j;
    }
    return null;
  };
  const addSide = (points, side, eqLabel, label) => {
    const pts = points.slice(-25);
    const used = new Set();
    for (let a = 0; a < pts.length; a++) {
      if (used.has(a)) continue;
      const group = [pts[a]];
      for (let b = a + 1; b < pts.length; b++) {
        if (!used.has(b) && Math.abs(pts[b][1] - pts[a][1]) <= tol) {
          group.push(pts[b]);
          used.add(b);
        }
      }
      const price = side === 'BSL' ? maxOf(group, p => p[1]) : minOf(group, p => p[1]);
      const last = maxOf(group, p => p[0]);
      levels.push({
        price: round(price), side, label: group.length > 1 ? eqLabel : label, weight: group.length,
        idx: last, t: candles[last].t, swept_idx: sweptAfter(last, price, side),
      });
    }
  };
  addSide(highs, 'BSL', 'Equal highs', 'Swing high');
  addSide(lows, 'SSL', 'Equal lows', 'Swing low');
  if (prevDay) {
    const { high, low, first } = prevDay;
    for (const [price, side, label] of [[high, 'BSL', 'Prev day high'], [low, 'SSL', 'Prev day low']]) {
      levels.push({ price: round(price), side, label, weight: 2, idx: first, t: candles[first]?.t || 0, swept_idx: sweptAfter(first - 1, price, side) });
    }
  }
  return levels;
}

/** A recent candle ran the stops beyond a level, and price has closed back on the other side since. */
function detectTrap(candles, levels, lookback = TRAP_LOOKBACK) {
  let best = null;
  for (const lv of levels) {
    const sw = lv.swept_idx;
    if (sw === null || sw < candles.length - lookback || (best && sw <= best.at)) continue;
    const up = lv.side === 'SSL';
    if (!candles.slice(sw).every(x => (up ? x.c > lv.price : x.c < lv.price))) continue;
    best = {
      at: sw,
      trap: {
        dir: up ? 1 : -1, level: lv.price, label: lv.label, t: candles[sw].t,
        text: up ? `Sell-side liquidity swept at ${lv.price} and reclaimed` : `Buy-side liquidity swept at ${lv.price} and rejected`,
      },
    };
  }
  return best ? best.trap : null;
}

/** How straight the path was: 1 = a clean trend, near 0 = zig-zag. */
function efficiencyRatio(closes) {
  if (closes.length < 3) return 0;
  let path = 0;
  for (let i = 1; i < closes.length; i++) path += Math.abs(closes[i] - closes[i - 1]);
  return path ? Math.abs(closes[closes.length - 1] - closes[0]) / path : 0;
}

function vwap(day) {
  const v = sumOf(day, c => c.v);
  return v ? sumOf(day, c => ((c.h + c.l + c.c) / 3) * c.v) / v : day.length ? day[day.length - 1].c : 0;
}

function oiRead(priceChg, oi, base) {
  if (!oi || !base) return { info: null, comp: 0 };
  const chg = ((oi - base) / base) * 100;
  const out = (label, comp) => ({ info: { label, oi_chg: round(chg) }, comp });
  if (Math.abs(chg) < 0.5) return out('OI flat', 0);
  if (priceChg >= 0) return chg > 0 ? out('Long buildup', 1) : out('Short covering', 0.5);
  return chg > 0 ? out('Short buildup', -1) : out('Long unwinding', -0.5);
}

function htfView(candles, ltp, minutes, swing, openMin) {
  const bars = aggregate(candles, minutes, openMin);
  if (bars.length < 4 * swing + 6) return null;
  const { obs, structure } = findOrderBlocks(bars, atr(bars), swing);
  const active = obs.filter(o => o.status !== 'broken');
  const bulls = active.filter(o => o.kind === 'bull' && o.bottom <= ltp);
  const bears = active.filter(o => o.kind === 'bear' && o.top >= ltp);
  return {
    structure,
    in_bull_ob: bulls.length > 0 && maxOf(bulls, o => o.top) >= ltp,
    in_bear_ob: bears.length > 0 && minOf(bears, o => o.bottom) <= ltp,
    obs: obs.slice(-10),
  };
}

/** +1 the higher timeframe agrees with the bias, -1 it disagrees, 0 neutral or unknown. */
function alignment(bias, view) {
  if (!view || bias === 'choppy') return 0;
  const want = bias === 'bullish' ? 1 : -1;
  const support = want === 1 ? view.in_bull_ob : view.in_bear_ob;
  const against = want === 1 ? view.in_bear_ob : view.in_bull_ob;
  if (view.structure === want || support) return against && view.structure !== want ? -1 : 1;
  return view.structure === -want || against ? -1 : 0;
}

/**
 * sd: { symbol, name, sector, kind: stock | index | commodity, candles, ltp, prev_close, oi, oi_base, lot_size }
 * Returns null when there are fewer than 30 candles.
 */
function analyze(sd) {
  const all = sd.candles;
  if (!all || all.length < 30) return null;
  const days = [];
  for (const c of all) {
    const d = dayNo(c.t);
    if (!days.length || days[days.length - 1].d !== d) days.push({ d, bars: [] });
    days[days.length - 1].bars.push(c);
  }
  const today = days[days.length - 1].bars;
  const prior = days.slice(0, -1).map(x => x.bars);
  const candles = days.slice(-WORK_SESSIONS).flatMap(x => x.bars);

  const ltp = sd.ltp || candles[candles.length - 1].c;
  const lastPrior = prior[prior.length - 1];
  const prevClose = sd.prev_close || (lastPrior ? lastPrior[lastPrior.length - 1].c : today[0].o);
  const a = atr(candles);
  const cumToday = sumOf(today, c => c.v);
  const hasVolume = cumToday > 0;

  // the usual daily range in %, from earlier sessions
  const span = d => maxOf(d, c => c.h) - minOf(d, c => c.l);
  const ranges = prior.slice(-10).map(d => (span(d) / d[d.length - 1].c) * 100);
  const adr = Math.max(ranges.length ? sumOf(ranges, x => x) / ranges.length : Math.max((span(today) / ltp) * 100, 0.5), 0.3);
  const move = prevClose ? ((ltp - prevClose) / prevClose) * 100 : 0;
  const normMove = move / adr;

  const { obs, structure, highs, lows } = findOrderBlocks(candles, a);
  const prevDay = lastPrior
    ? { high: maxOf(lastPrior, c => c.h), low: minOf(lastPrior, c => c.l), first: candles.length - today.length }
    : null;
  const levels = liquidityLevels(candles, highs, lows, a, prevDay);
  const trap = detectTrap(candles, levels);
  const er = efficiencyRatio([today[0].o, ...today.map(c => c.c)]);
  const vw = vwap(today);

  // volume against the same point of earlier sessions
  const past = prior.slice(-5).filter(d => d.length >= today.length).map(d => sumOf(d.slice(0, today.length), c => c.v));
  const pastSum = sumOf(past, x => x);
  const rvol = pastSum ? cumToday / (pastSum / past.length) : 1;
  const { info: oi, comp: oiComp } = oiRead(move, sd.oi, sd.oi_base);

  const active = obs.filter(o => o.status !== 'broken');
  const nearest = (kind, dist) =>
    active.filter(o => o.kind === kind && (kind === 'bull' ? o.bottom <= ltp : o.top >= ltp)).sort((x, y) => dist(x) - dist(y))[0];
  const nearBull = nearest('bull', o => ltp - o.top);
  const nearBear = nearest('bear', o => o.bottom - ltp);
  let obComp = 0;
  if (nearBull && ltp - nearBull.top <= 2 * a) obComp += nearBull.status === 'fresh' ? 1 : 0.6;
  if (nearBear && nearBear.bottom - ltp <= 2 * a) obComp -= nearBear.status === 'fresh' ? 1 : 0.6;

  const comps = [
    [clamp(normMove, -1, 1), 30], // size of the move against a normal day
    [structure, 15], // last break of structure
    [obComp, 10], // block support / supply
    [trap ? trap.dir : 0, 10], // recent liquidity trap
  ];
  if (hasVolume) comps.push([ltp > vw * 1.001 ? 1 : ltp < vw * 0.999 ? -1 : 0, 10]); // indices have no volume
  if (oi) comps.push([oiComp, 15]); // futures build-up
  const raw = sumOf(comps, x => x[0] * x[1]) / sumOf(comps, x => x[1]);
  let bias = raw > 0.15 ? 'bullish' : raw < -0.15 ? 'bearish' : 'choppy';
  if (er < 0.18 && Math.abs(normMove) < 0.6) bias = 'choppy';

  const mtf = {};
  const views = {};
  let mult = 1;
  for (const [label, [mins, swing]] of Object.entries(HTF)) {
    const v = htfView(all, ltp, mins, swing, openMinute(sd.kind));
    const align = alignment(bias, v);
    views[label] = v;
    mtf[label] = v ? { structure: v.structure, in_bull_ob: v.in_bull_ob, in_bear_ob: v.in_bear_ob, align } : null;
    mult += align > 0 ? 0.08 : align < 0 ? -0.14 : 0;
  }
  const quality = clamp((er - 0.12) / 0.38, 0, 1); // clean trend against zig-zag
  const volMult = hasVolume ? clamp(0.75 + 0.25 * rvol, 0.75, 1.3) : 1;
  let score = bias === 'choppy' ? 0 : Math.round(clamp(Math.abs(raw) * 100 * (0.45 + 0.55 * quality) * volMult * clamp(mult, 0.7, 1.16), 0, 100));

  const gap = 0.3 * a; // ignore levels sitting right on price
  const above = highs.map(x => x[1]).filter(p => p > ltp + gap);
  const below = lows.map(x => x[1]).filter(p => p < ltp - gap);
  const resistance = above.length ? Math.min(...above) : maxOf(today, c => c.h);
  const support = below.length ? Math.max(...below) : minOf(today, c => c.l);

  // trade zone: the newest unbroken block in the bias direction, within about one normal day's range
  let zone = null;
  const confluence = [];
  if (bias !== 'choppy') {
    const kind = bias === 'bullish' ? 'bull' : 'bear';
    const edge = o => (kind === 'bull' ? o.top : o.bottom);
    const best = active
      .filter(o => o.kind === kind && (kind === 'bull' ? o.bottom <= ltp : o.top >= ltp) && (Math.abs(ltp - edge(o)) / ltp) * 100 <= adr)
      .reduce((m, o) => (!m || o.break_idx > m.break_idx ? o : m), null);
    if (best) {
      zone = { ...best, distance_pct: round((Math.abs(ltp - edge(best)) / ltp) * 100) };
      for (const [label, v] of Object.entries(views)) {
        if (v?.obs.some(o => o.kind === kind && o.status !== 'broken' && o.bottom <= best.top && o.top >= best.bottom)) confluence.push(label);
      }
      if (score) score = Math.min(100, score + 4 * confluence.length);
    }
  }
  const live = side => levels.filter(l => l.swept_idx === null && l.side === side).map(l => l.price);
  const up = live('BSL').filter(p => p > ltp);
  const down = live('SSL').filter(p => p < ltp);
  const nextUp = up.length ? Math.min(...up) : null;
  const nextDown = down.length ? Math.max(...down) : null;

  return {
    symbol: sd.symbol, name: sd.name, sector: sd.sector, kind: sd.kind, lot_size: sd.lot_size || 0,
    ltp: round(ltp), prev_close: round(prevClose), change_pct: round(move), norm_move: round(normMove), adr_pct: round(adr),
    bias, score, raw: round(raw, 3), efficiency: round(er), rvol: round(rvol), has_volume: hasVolume, vwap: round(vw), atr: round(a),
    structure, oi, trap, zone, in_zone: Boolean(zone && zone.bottom <= ltp && ltp <= zone.top), htf_confluence: confluence, mtf,
    mtf_obs: Object.fromEntries(Object.entries(views).map(([k, v]) => [k, v ? v.obs : []])),
    support: round(support), resistance: round(resistance),
    stop_liquidity: bias === 'bearish' ? nextUp : nextDown,
    target_liquidity: bias === 'bearish' ? nextDown : nextUp,
    order_blocks: obs.slice(-12), liquidity: levels,
  };
}

module.exports = { analyze, findOrderBlocks, liquidityLevels, detectTrap, oiRead, atr, round, clamp };
