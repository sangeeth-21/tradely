'use strict';

/**
 * Ideas for guessing whether a price is higher or lower a few minutes later, written anew from what the public
 * fixed-time-trade projects on GitHub describe (none of their code is used). Practice only: nothing here can place an order.
 */
const model = require('./model.json');

const PAYOUT = 0.85; // won per ₹1 on a right guess; a wrong one loses the ₹1
const BREAK_EVEN = Math.round(1000 / (1 + PAYOUT)) / 10; // percent of guesses that must be right
const WARM_UP = 120; // candles before the first guess

const RULES = {
  trend: { name: 'Trend', from: 'binary_options_bot', how: 'The 9-candle average is above the 21-candle one and the price is above both, or the reverse.' },
  adx: { name: 'Strong trend', from: 'binary_options_bot', how: 'ADX over 25 says there is a trend; the stronger side gives the direction.' },
  bollinger: { name: 'Band breakout', from: 'binary_options_bot', how: 'The price closed outside its Bollinger band and may keep going.' },
  ichimoku: { name: 'Ichimoku lines', from: 'binary_options_bot', how: 'The fast line is above the base line and the price is above both, or the reverse.' },
  combo: { name: 'Average, RSI and MACD', from: 'binary_options_bot', how: 'All three point the same way.' },
  rsi: { name: 'RSI turn', from: 'binary_options_bot', how: 'RSI under 30 may bounce up, over 70 may fall back.' },
  rsi_ema: { name: 'RSI with average', from: 'chfjpy_bot', how: 'RSI under 30 while the price is above its average, or the reverse. It almost never happens.' },
};
const KEYS = Object.keys(RULES);

/**
 * The bots. Each gives a pull at candle i: 1 or more is an Up trade, -1 or less a Down trade, anything between is how close it is.
 * f: the readings of features(), push: the weighed sum of all strategies for that coin.
 */
const BOTS = {
  all: { name: 'All-in-one', how: 'Weighs every strategy together and trades only on a clear lead.', pull: (x, i, f, push) => push },
  rsi: { name: 'RSI turn', how: 'Up when RSI falls under 30, Down when it rises over 70.', pull: (x, i) => (50 - x.rsi[i]) / 20 },
  far: { name: 'Stretched price', how: 'Trades against a price that is 4 usual candles away from its 21-minute average.', pull: (x, i) => (x.e21[i] - x.c[i]) / (x.atr[i] || 1e9) / 4 },
  band: { name: 'Band turn', how: 'Trades against a price far outside its Bollinger band.', pull: (x, i, f) => -f[9] / 2.5 },
  rush: { name: 'Fast move', how: 'Trades against a very fast 3-minute rise or fall.', pull: (x, i, f) => -f[2] / 2 },
  tired: { name: 'Tired trend', how: 'Trades against a trend that is already very strong (ADX over 35).', pull: (x, i) => (-x.adx[i] / 35) * Math.sign(x.plus[i] - x.minus[i]) },
  trend: { name: 'Trend follower', how: 'Goes with the trend: the short average, the long average and the price all agree.', pull: (x, i) => votes(x, i).trend },
};
const BOT_KEYS = Object.keys(BOTS);
const pulls = (x, i, coin, m = model[coin]) => {
  const f = features(x, i);
  const push = lean(x, i, m.weights, f) / m.limit;
  return Object.fromEntries(BOT_KEYS.map(k => [k, BOTS[k].pull(x, i, f, push)]));
};
const side = v => (Math.abs(v) >= 1 ? Math.sign(v) : 0);
/** The bot to follow: the best tested one of the leaders that has a trade, else the leader closest to one. */
const leader = (p, coin, leads = model[coin].leads) => leads.find(k => side(p[k])) || leads.reduce((a, k) => (Math.abs(p[k]) > Math.abs(p[a]) ? k : a));

const ema = (x, n) => {
  const out = new Float64Array(x.length);
  const k = 2 / (n + 1);
  x.forEach((v, i) => { out[i] = i ? out[i - 1] + k * (v - out[i - 1]) : v; });
  return out;
};
/** Wilder's average, as RSI, ATR and ADX use it. */
const wilder = (x, n) => {
  const out = new Float64Array(x.length);
  x.forEach((v, i) => { out[i] = i ? out[i - 1] + (v - out[i - 1]) / n : v; });
  return out;
};

/** Every indicator for every candle. Candle i is worked out from candles up to i only. */
function indicators(candles) {
  const c = candles.map(b => b.c);
  const n = c.length;
  const move = c.map((v, i) => (i ? v - c[i - 1] : 0));
  const up = wilder(move.map(v => Math.max(v, 0)), 14);
  const down = wilder(move.map(v => Math.max(-v, 0)), 14);
  const rsi = up.map((v, i) => (v + down[i] ? (100 * v) / (v + down[i]) : 50));
  const tr = candles.map((b, i) => (i ? Math.max(b.h - b.l, Math.abs(b.h - c[i - 1]), Math.abs(b.l - c[i - 1])) : b.h - b.l));
  const atr = wilder(tr, 14);
  const dm = side => wilder(candles.map((b, i) => {
    if (!i) return 0;
    const u = b.h - candles[i - 1].h;
    const d = candles[i - 1].l - b.l;
    return side > 0 ? (u > d && u > 0 ? u : 0) : d > u && d > 0 ? d : 0;
  }), 14);
  const [plus, minus] = [dm(1), dm(-1)];
  const adx = wilder(Array.from(plus, (p, i) => (p + minus[i] ? (100 * Math.abs(p - minus[i])) / (p + minus[i]) : 0)), 14);
  const slow = ema(c, 26);
  const macd = ema(c, 12).map((v, i) => v - slow[i]);
  const signal = ema(Array.from(macd), 9);
  const [sma, sd] = [new Float64Array(n), new Float64Array(n)];
  const mid = (i, k) => {
    let [h, l] = [-Infinity, Infinity];
    for (let j = Math.max(0, i - k + 1); j <= i; j++) { h = Math.max(h, candles[j].h); l = Math.min(l, candles[j].l); }
    return (h + l) / 2;
  };
  const [fast, base] = [new Float64Array(n), new Float64Array(n)];
  for (let i = 0; i < n; i++) {
    const from = Math.max(0, i - 19);
    let s = 0;
    for (let j = from; j <= i; j++) s += c[j];
    sma[i] = s / (i - from + 1);
    let v = 0;
    for (let j = from; j <= i; j++) v += (c[j] - sma[i]) ** 2;
    sd[i] = Math.sqrt(v / (i - from + 1));
    fast[i] = mid(i, 9);
    base[i] = mid(i, 26);
  }
  return { bars: candles, c, rsi, atr, usual: ema(Array.from(atr), 60), plus, minus, adx, macd, signal, sma, sd, fast, base, e9: ema(c, 9), e14: ema(c, 14), e21: ema(c, 21) };
}

/** Everything the strategies look at, as numbers in units of the coin's own usual move. */
function features(x, i) {
  const { c, bars } = x;
  const a = x.atr[i] || 1e-9;
  const b = bars[i];
  const ago = k => (c[i] - c[i - k]) / a / Math.sqrt(k);
  const place = k => { // where the close is between the lowest and highest price of k candles, -1 to 1
    let [h, l] = [-Infinity, Infinity];
    for (let j = i - k + 1; j <= i; j++) { if (bars[j].h > h) h = bars[j].h; if (bars[j].l < l) l = bars[j].l; }
    return h > l ? (2 * (c[i] - l)) / (h - l) - 1 : 0;
  };
  const di = x.plus[i] + x.minus[i];
  return [
    ago(1), ago(2), ago(3), ago(5), ago(10), ago(15), ago(30), ago(60), (x.rsi[i] - 50) / 12, (c[i] - x.sma[i]) / (x.sd[i] || a), (c[i] - x.e9[i]) / a, (x.e9[i] - x.e21[i]) / a,
    (x.macd[i] - x.signal[i]) / a, (c[i] - x.fast[i]) / a, (c[i] - x.base[i]) / a / 2, di ? (3 * (x.plus[i] - x.minus[i])) / di : 0, b.h > b.l ? (1.5 * (b.c - b.o)) / (b.h - b.l) : 0, 1.5 * place(1), 1.5 * place(5), 1.5 * place(30), 1.5 * place(60),
  ];
}
/** Each reading four ways, so that an extreme one can count differently from a mild one. */
function spread(f) {
  const out = [];
  for (const raw of f) {
    const v = Math.max(-4, Math.min(4, raw));
    out.push(v, v ** 3 / 16, Math.max(v - 1.5, 0), Math.min(v + 1.5, 0));
  }
  out.push(1);
  return out;
}
/** All strategies weighed together: above 0 leans up, below 0 leans down. The weights were learned from older prices. */
const lean = (x, i, w, f = features(x, i)) => { const z = spread(f); let s = 0; for (let j = 0; j < z.length; j++) s += z[j] * w[j]; return s; };

/** Each rule's guess at candle i: 1 up, -1 down, 0 pass. */
function votes(x, i) {
  const { c, rsi, e9, e14, e21, sma, sd, adx, plus, minus, macd, signal, fast, base } = x;
  const p = c[i];
  const both = (a, b) => (a && b > 0 ? 1 : 0);
  return {
    trend: both(p > e9[i], e9[i] - e21[i]) - both(p < e9[i], e21[i] - e9[i]),
    adx: adx[i] > 25 ? Math.sign(plus[i] - minus[i]) : 0,
    bollinger: p > sma[i] + 2 * sd[i] ? 1 : p < sma[i] - 2 * sd[i] ? -1 : 0,
    ichimoku: p > fast[i] && fast[i] > base[i] ? 1 : p < fast[i] && fast[i] < base[i] ? -1 : 0,
    combo: p > sma[i] && rsi[i] > 50 && macd[i] > signal[i] ? 1 : p < sma[i] && rsi[i] < 50 && macd[i] < signal[i] ? -1 : 0,
    rsi: rsi[i] < 30 ? 1 : rsi[i] > 70 ? -1 : 0,
    rsi_ema: rsi[i] < 30 && p > e14[i] ? 1 : rsi[i] > 70 && p < e14[i] ? -1 : 0,
  };
}

/** All rules together: a guess only when one side leads by at least two votes. */
function combine(v) {
  const sum = KEYS.reduce((s, k) => s + v[k], 0);
  return Math.abs(sum) >= 2 ? Math.sign(sum) : 0;
}

/** What every bot says at the last of these candles and which one leads, or null when there are too few. */
function guess(candles, coin) {
  if (candles.length < WARM_UP) return null;
  const x = indicators(candles.slice(-400));
  const i = x.c.length - 1;
  const p = pulls(x, i, coin);
  const lead = leader(p, coin);
  return { lead, dir: side(p[lead]), pulls: Object.fromEntries(Object.entries(p).map(([k, v]) => [k, side(v) ? v : Math.trunc(v * 100) / 100])), votes: votes(x, i), price: x.c[i], t: candles[candles.length - 1].t, rsi: Math.round(x.rsi[i] * 10) / 10, adx: Math.round(x.adx[i]), atr: x.atr[i] };
}

module.exports = { RULES, KEYS, BOTS, BOT_KEYS, pulls, side, leader, PAYOUT, BREAK_EVEN, WARM_UP, indicators, features, spread, lean, votes, combine, guess };
