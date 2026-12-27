'use strict';

/**
 * Simulated candles and option prices for the built-in sample (before the Zerodha login, and `npm run demo`),
 * so every radar page can be tried. The same seed always gives the same candles. Nothing here is market data.
 */
const { dayNo, IST_SEC, openMinute, mcxCloseMinute, dayStr } = require('./sessions');
const { sessionDay } = require('../engine/live-path');
const { bs, yearsToExpiry } = require('./options');
const { round } = require('./analysis');

const SESSIONS = 10;

function rng(seed) {
  let a = 2166136261;
  for (const ch of seed) a = Math.imul(a ^ ch.charCodeAt(0), 16777619);
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Ten sessions of 5-minute candles that end at `last` and closed the day before at `prev`. */
function sampleCandles(symbol, kind, last, prev, nowMs) {
  const rand = rng(symbol);
  const gauss = () => Math.sqrt(-2 * Math.log(rand() || 1e-9)) * Math.cos(2 * Math.PI * rand());
  const vol = kind === 'index' ? 0.0006 : 0.0014;
  const digits = last < 50 ? 2 : 1;
  const days = [];
  for (let d = dayNo(Date.parse(`${sessionDay(nowMs)}T12:00:00+05:30`) / 1000); days.length < SESSIONS; d--) {
    const wd = new Date(d * 86400000).getUTCDay();
    if (wd !== 0 && wd !== 6) days.unshift(d);
  }
  const out = [];
  let close = prev * (1 + gauss() * 0.02);
  days.forEach((d, i) => {
    const open = openMinute(kind);
    const start = d * 86400 - IST_SEC + open * 60;
    const n = Math.floor(((kind === 'commodity' ? mcxCloseMinute(dayStr(start)) : 930) - open) / 5);
    const from = close;
    const to = i === SESSIONS - 1 ? last : i === SESSIONS - 2 ? prev : from * (1 + gauss() * 0.011);
    // a random walk pulled onto a straight line from open to close, with pullbacks
    const walk = [0];
    let push = 0;
    for (let b = 0; b < n; b++) {
      if (b % 9 === 0) push = gauss() * vol * 0.7;
      walk.push(walk[b] + push + gauss() * vol);
    }
    const at = b => from + ((to - from) * b) / n + (walk[b] - (walk[n] * b) / n) * from;
    for (let b = 0; b < n; b++) {
      const o = at(b);
      const c = at(b + 1);
      const wick = () => Math.abs(gauss()) * vol * 0.5 * from;
      out.push({
        t: start + b * 300, o: round(o, digits), h: round(Math.max(o, c) + wick(), digits), l: round(Math.min(o, c) - wick(), digits), c: round(c, digits),
        v: kind === 'index' ? 0 : Math.round((8000 + rand() * 24000) * (1 + Math.abs(c - o) / (vol * from))), oi: 0,
      });
    }
    close = to;
  });
  out[out.length - 1].c = last;
  out[out.length - 1].h = Math.max(out[out.length - 1].h, last);
  out[out.length - 1].l = Math.min(out[out.length - 1].l, last);
  return out;
}

function sampleExpiries(nowMs) {
  const out = [];
  for (let t = nowMs + 4 * 86400000; out.length < 3; t += 86400000) {
    const d = new Date(t + 19800000);
    if (d.getUTCDay() === 2) out.push(d.toISOString().slice(0, 10));
  }
  return out;
}

const sampleStep = p => [[100, 1], [250, 2.5], [500, 5], [1000, 10], [2500, 20], [5000, 50], [30000, 100]].find(x => p < x[0])?.[1] || 250;

function sampleChain(symbol, spot, expiry, step, commodity, nowMs) {
  const rand = rng(symbol + expiry);
  const T = yearsToExpiry(expiry, nowMs, commodity);
  const atm = Math.round(spot / step) * step;
  const rows = [];
  for (let i = -10; i <= 10; i++) {
    const strike = round(atm + i * step);
    const side = cp => ({
      key: `SAMPLE:${symbol}|${expiry}|${strike}|${cp}`,
      ltp: round(bs(spot, strike, T, 0.2 + Math.abs(i) * 0.004, cp, commodity ? 0 : undefined).price),
      oi: Math.round((40000 + rand() * 90000) * Math.exp(-(((cp === 'CE' ? i - 3 : i + 3) / 5) ** 2))), volume: Math.round(rand() * 50000),
    });
    rows.push({ strike, CE: side('CE'), PE: side('PE') });
  }
  return { expiry, spot, rows };
}

module.exports = { sampleCandles, sampleExpiries, sampleChain, sampleStep };
