'use strict';

/**
 * The order-block setups of one session, for the terminal's cards and popup charts.
 *
 * Built from finished 5-minute candles only, so a zone changes at most once every five minutes:
 *   - Break: a candle closes beyond an earlier swing high (low), or beyond the first 15 minutes' range.
 *   - Block: the last opposite candle before that break. The move away must be forceful: it leaves a
 *     gap, or travels at least 1.8 x the average candle range from the block's far edge.
 *   - Broken: a later candle CLOSES beyond the block's far edge (a wick through it is not a break).
 *     The newest block that is still intact is the current setup.
 *
 * Prices are handled as u = d x price (d = 1 bullish, -1 bearish), so one set of rules serves both sides.
 */
const RULES = {
  openingBars: 3, // first 15 minutes
  swing: 2, // candles on each side of a swing point
  maxBaseBars: 6, // how far back from the break the block may sit
  impulse: 1.8, // x trailing average range
  lookback: 14,
};

function avgRange(bars, end, lookback = RULES.lookback) {
  const from = Math.max(0, end - lookback);
  let sum = 0;
  for (let i = from; i < end; i++) sum += bars[i].h - bars[i].l;
  return end > from ? sum / (end - from) : 0;
}

/** Same bars seen from the setup's side: `hi` is the extreme in the direction of the move. */
function orient(bars, isBull) {
  return bars.map(b =>
    isBull ? { o: b.o, hi: b.h, lo: b.l, c: b.c } : { o: -b.o, hi: -b.l, lo: -b.h, c: -b.c }
  );
}

function isSwing(u, i) {
  const n = RULES.swing;
  if (i < n || i + n >= u.length) return false;
  for (let j = 1; j <= n; j++) if (!(u[i].hi > u[i - j].hi && u[i].hi >= u[i + j].hi)) return false;
  return true;
}

/**
 * Every setup the session marked, oldest first:
 * { base, breakIdx, bot, top, brokenAt (candle index, or -1 while intact), retests }.
 */
function findSetups(bars, isBull) {
  const u = orient(bars, isBull);
  const n = u.length;
  const out = [];
  const open = []; // levels no candle has closed beyond yet
  for (let i = 0; i < n; i++) {
    if (i === RULES.openingBars) open.push(Math.max(...u.slice(0, RULES.openingBars).map(b => b.hi)));
    // a swing is known only once the candles after it have finished
    const s = i - 1 - RULES.swing;
    if (s >= 0 && isSwing(u.slice(0, i), s)) open.push(u[s].hi);

    let broke = false;
    for (let k = open.length - 1; k >= 0; k--) {
      if (u[i].c > open[k]) {
        open.splice(k, 1);
        broke = true;
      }
    }
    if (!broke) continue;

    let base = -1;
    for (let j = i - 1; j >= Math.max(0, i - RULES.maxBaseBars); j--) {
      if (u[j].c < u[j].o) {
        base = j;
        break;
      }
    }
    if (base < 0 || u[i].c <= u[base].hi || out.some(x => x.base === base)) continue;
    // the block must still have held on the way to the break
    if (u.slice(base + 1, i + 1).some(b => b.c < u[base].lo)) continue;

    let gap = false;
    for (let k = base + 1; k < i; k++) if (u[k + 1].lo > u[k - 1].hi) gap = true;
    const avg = avgRange(bars, base);
    const forceful = avg > 0 && u[i].c - u[base].lo >= RULES.impulse * avg;
    if (!gap && !forceful) continue;

    let brokenAt = -1;
    let retests = 0;
    let away = false;
    for (let k = i; k < n; k++) {
      if (k > i && u[k].c < u[base].lo) {
        brokenAt = k;
        break;
      }
      if (u[k].lo > u[base].hi) away = true;
      else if (k > i && away) {
        retests++;
        away = false;
      }
    }
    out.push({ base, breakIdx: i, bot: bars[base].l, top: bars[base].h, brokenAt, retests });
  }
  return out;
}

/** The newest setup still intact after candle `at`. */
function activeAt(setups, at) {
  for (let k = setups.length - 1; k >= 0; k--) {
    const s = setups[k];
    if (s.breakIdx <= at && (s.brokenAt < 0 || s.brokenAt > at)) return s;
  }
  return null;
}

/**
 * Z, the level that proves the setup wrong, and the next two levels in the move's direction.
 *   zone: the block's near edge. wrong: beyond the far edge.
 *   next: swing points no candle has closed beyond, the day's extreme and the opposing block, nearest
 *   first. Where fewer than two exist (price is at the day's extreme) the rest are projected from the
 *   risk, and `projected` says how many.
 */
function setupLevels(bars, setup, isBull, { price, dayExtreme, opposing = null } = {}) {
  const d = isBull ? 1 : -1;
  const u = orient(bars, isBull);
  const atr = avgRange(bars, bars.length);
  const near = isBull ? setup.top : -setup.bot;
  const far = isBull ? setup.bot : -setup.top;
  const wrong = far - Math.max(atr * 0.4, (near - far) * 0.22, 0.05);
  const risk = near - wrong;
  const from = Math.max(near, d * price);
  const sep = Math.max(atr * 0.25, 0.05);

  const cand = [];
  for (let i = 0; i < u.length; i++) {
    if (isSwing(u, i) && !u.slice(i + 1).some(b => b.c > u[i].hi)) cand.push(u[i].hi);
  }
  if (Number.isFinite(dayExtreme)) cand.push(d * dayExtreme);
  if (opposing) cand.push(isBull ? opposing.bot : -opposing.top);

  const next = [];
  for (const v of cand.sort((a, b) => a - b)) {
    if (next.length < 2 && v - from >= sep && (!next.length || v - next[next.length - 1] >= sep)) next.push(v);
  }
  const projected = 2 - next.length;
  if (!next.length) next.push(from + Math.max(risk, sep));
  if (next.length < 2) next.push(next[0] + Math.max(risk, sep));
  return { zone: d * near, wrong: d * wrong, next: next.map(v => d * v), projected, atr };
}

module.exports = { RULES, findSetups, activeAt, setupLevels, avgRange };
