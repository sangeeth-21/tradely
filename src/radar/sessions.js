'use strict';

/**
 * Exchange hours and candle grouping for the radar pages (NSE stocks and indices, MCX commodities).
 * Ported from BlockRadar (MIT, see LICENSE-BlockRadar.txt).
 */
const { getMarketStatus, getISTParts } = require('../market/hours');

const IST_SEC = 19800;
const BAR_SEC = 300;

/** Whole IST days since 1970: candles of one session share this number. */
const dayNo = t => Math.floor((t + IST_SEC) / 86400);
const dayStr = t => new Date((t + IST_SEC) * 1000).toISOString().slice(0, 10);
/** Session start in minutes after midnight IST, used to line up 15-minute and 1-hour candles. */
const openMinute = kind => (kind === 'commodity' ? 540 : 555);

function nthSunday(year, month, n) {
  const first = new Date(Date.UTC(year, month - 1, 1)).getUTCDay();
  return new Date(Date.UTC(year, month - 1, 1 + ((7 - first) % 7) + (n - 1) * 7)).toISOString().slice(0, 10);
}

/** MCX metals and energy close at 23:55 while the US is on summer time, else 23:30. */
function mcxCloseMinute(day) {
  const y = Number(day.slice(0, 4));
  return day >= nthSunday(y, 3, 2) && day < nthSunday(y, 11, 1) ? 23 * 60 + 55 : 23 * 60 + 30;
}

function mcxOpen(date = new Date()) {
  const p = getISTParts(date);
  if (p.weekday === 'Sat' || p.weekday === 'Sun') return false;
  return p.minutesOfDay >= 540 && p.minutesOfDay < mcxCloseMinute(p.dateStr);
}

const isOpen = (kind, date = new Date()) => (kind === 'commodity' ? mcxOpen(date) : getMarketStatus(date).open);

const hhmm = m => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;

/** Minute of the day when open paper trades are squared off: 15:20 for NSE, 10 minutes before the MCX close. */
const squareOffMinute = (kind, day) => (kind === 'commodity' ? mcxCloseMinute(day) - 10 : 15 * 60 + 20);

/** Groups 5-minute candles into `minutes` candles that start at the session open. */
function aggregate(candles, minutes, openMin = 555) {
  if (minutes <= 5) return candles;
  const out = [];
  let key = null;
  for (const c of candles) {
    const d = dayNo(c.t);
    const start = d * 86400 - IST_SEC + openMin * 60;
    const bucket = Math.floor((c.t - start) / (minutes * 60));
    const k = `${d}:${bucket}`;
    if (k !== key) {
      out.push({ ...c, t: start + bucket * minutes * 60 });
      key = k;
    } else {
      const b = out[out.length - 1];
      b.h = Math.max(b.h, c.h);
      b.l = Math.min(b.l, c.l);
      b.c = c.c;
      b.v += c.v;
      b.oi = c.oi;
    }
  }
  return out;
}

module.exports = { IST_SEC, BAR_SEC, dayNo, dayStr, openMinute, mcxCloseMinute, mcxOpen, isOpen, hhmm, squareOffMinute, aggregate };
