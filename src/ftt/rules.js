'use strict';

/**
 * Ideas for guessing whether a price is higher or lower a few minutes later, written anew from what the public
 * fixed-time-trade projects on GitHub describe (none of their code is used). Practice only: nothing here can place an order.
 */
const model = require('./model.json');

const MINUTES = [5]; // counted on 1-minute candles
const PAYOUT = 0.85; // won per ₹1 on a right guess; a wrong one loses the ₹1
const BREAK_EVEN = Math.round(1000 / (1 + PAYOUT)) / 10; // percent of guesses that must be right
const WARM_UP = 60; // candles before the first guess
const DEAD_BAND = 0.02; // the model passes when it is this close to 50:50

const RULES = {
  trend: { name: 'Trend', from: 'binary_options_bot', how: 'The 9-candle average is above the 21-candle one and the price is above both, or the reverse.' },
  adx: { name: 'Strong trend', from: 'binary_options_bot', how: 'ADX over 25 says there is a trend; the stronger side gives the direction.' },
  bollinger: { name: 'Band breakout', from: 'binary_options_bot', how: 'The price closed outside its Bollinger band and may keep going.' },
  ichimoku: { name: 'Ichimoku lines', from: 'binary_options_bot', how: 'The fast line is above the base line and the price is above both, or the reverse.' },
  combo: { name: 'Average, RSI and MACD', from: 'binary_options_bot', how: 'All three point the same way.' },
  rsi: { name: 'RSI turn', from: 'binary_options_bot', how: 'RSI under 30 may bounce up, over 70 may fall back.' },
  rsi_ema: { name: 'RSI with average', from: 'chfjpy_bot', how: 'RSI under 30 while the price is above its average, or the reverse. It almost never happens.' },
  model: { name: 'Learned model', from: 'RNN-stocks-prediction', how: 'A small model trained on older BTC and ETH candles. It passes when it is close to 50:50.' },
};
const KEYS = Object.keys(RULES);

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
  const rsi5 = new Float64Array(n).fill(50); // the same RSI on finished 5-minute candles
  let [u5, d5, last5] = [0, 0, null];
  for (let i = 0; i < n; i++) {
    const from = Math.max(0, i - 19);
    let s = 0;
    for (let j = from; j <= i; j++) s += c[j];
    sma[i] = s / (i - from + 1);
    let v = 0;
    for (let j = from; j <= i; j++) v += (c[j] - sma[i]) ** 2;
    sd[i] = Math.sqrt(v / (i - from + 1));
    rsi5[i] = i ? rsi5[i - 1] : 50;
    if ((candles[i].t + 60) % 300 === 0) {
      const by = last5 === null ? 0 : c[i] - last5;
      u5 += (Math.max(by, 0) - u5) / 14;
      d5 += (Math.max(-by, 0) - d5) / 14;
      last5 = c[i];
      if (u5 + d5) rsi5[i] = (100 * u5) / (u5 + d5);
    }
    fast[i] = mid(i, 9);
    base[i] = mid(i, 26);
  }
  return { c, up, down, rsi, rsi5, atr, plus, minus, adx, macd, signal, sma, sd, fast, base, e9: ema(c, 9), e14: ema(c, 14), e21: ema(c, 21) };
}

/** What the model looks at, each in units of the coin's own usual move. */
function features(x, i) {
  const a = x.atr[i] || 1e-9;
  const cap = v => Math.max(-4, Math.min(4, v));
  return [
    (x.c[i] - x.c[i - 1]) / a, (x.c[i] - x.c[i - 3]) / a / 2, (x.c[i] - x.c[i - 6]) / a / 3, (x.c[i] - x.c[i - 12]) / a / 4, (x.rsi[i] - 50) / 20,
    (x.c[i] - x.e9[i]) / a, (x.e9[i] - x.e21[i]) / a, (x.c[i] - x.sma[i]) / (2 * x.sd[i] || a), (x.macd[i] - x.signal[i]) / a, x.plus[i] + x.minus[i] ? (x.plus[i] - x.minus[i]) / (x.plus[i] + x.minus[i]) : 0,
  ].map(cap);
}
const sigmoid = z => 1 / (1 + Math.exp(-z));
/** The model's chance of a higher price. weights: one per feature, then the constant. */
const chance = (f, w) => sigmoid(f.reduce((s, v, j) => s + v * w[j], w[f.length]));

/** Each rule's guess at candle i: 1 up, -1 down, 0 pass. */
function votes(x, i, minutes, weights = model.weights) {
  const { c, rsi, e9, e14, e21, sma, sd, adx, plus, minus, macd, signal, fast, base } = x;
  const p = c[i];
  const both = (a, b) => (a && b > 0 ? 1 : 0);
  const w = weights[minutes];
  const up = w ? chance(features(x, i), w) : 0.5;
  return {
    trend: both(p > e9[i], e9[i] - e21[i]) - both(p < e9[i], e21[i] - e9[i]),
    adx: adx[i] > 25 ? Math.sign(plus[i] - minus[i]) : 0,
    bollinger: p > sma[i] + 2 * sd[i] ? 1 : p < sma[i] - 2 * sd[i] ? -1 : 0,
    ichimoku: p > fast[i] && fast[i] > base[i] ? 1 : p < fast[i] && fast[i] < base[i] ? -1 : 0,
    combo: p > sma[i] && rsi[i] > 50 && macd[i] > signal[i] ? 1 : p < sma[i] && rsi[i] < 50 && macd[i] < signal[i] ? -1 : 0,
    rsi: rsi[i] < 30 ? 1 : rsi[i] > 70 ? -1 : 0,
    rsi_ema: rsi[i] < 30 && p > e14[i] ? 1 : rsi[i] > 70 && p < e14[i] ? -1 : 0,
    model: Math.abs(up - 0.5) > DEAD_BAND ? Math.sign(up - 0.5) : 0,
  };
}

/** All rules together: a guess only when one side leads by at least two votes. */
function combine(v) {
  const sum = KEYS.reduce((s, k) => s + v[k], 0);
  return Math.abs(sum) >= 2 ? Math.sign(sum) : 0;
}

/**
 * A strong signal: the RSI turn after a fall or rise that is far outside the usual, on 1-minute and 5-minute candles.
 * The limits were chosen on the first half of the test year only.
 */
function strong(x, i) {
  const d = x.rsi[i] < 25 ? 1 : x.rsi[i] > 75 ? -1 : 0;
  if (!d || i < 5) return false;
  const far = -d * (x.c[i] - x.sma[i]) >= 2.5 * x.sd[i];
  const fast = -d * (x.c[i] - x.c[i - 5]) >= 6 * x.atr[i];
  return far && fast && (d > 0 ? x.rsi5[i] < 35 : x.rsi5[i] > 65);
}

/** The prices the next 1-minute candle must close under (Up signal) or over (Down signal). */
function levels(x, i) {
  const [u, d] = [x.up[i] * 13, x.down[i] * 13];
  const at = ratio => { // where up / down equals the ratio: by a fall, or by a rise when it is already below
    const fall = u / ratio - d;
    return x.c[i] + (fall >= 0 ? -fall : d * ratio - u);
  };
  return { up: at(3 / 7), down: at(7 / 3) };
}

/** The reading at the last of these finished candles, or null when there are too few. dir is the signal: the RSI turn, the best rule in the past test. */
function guess(candles, minutes) {
  if (candles.length < WARM_UP) return null;
  const x = indicators(candles.slice(-400));
  const i = x.c.length - 1;
  const v = votes(x, i, minutes);
  const up = chance(features(x, i), model.weights[minutes]);
  return { dir: v.rsi, strong: strong(x, i), up: Math.round(up * 1000) / 10, together: combine(v), votes: v, price: x.c[i], t: candles[candles.length - 1].t, rsi: Math.round(x.rsi[i] * 10) / 10, adx: Math.round(x.adx[i]), atr: x.atr[i], levels: levels(x, i) };
}

module.exports = { RULES, KEYS, MINUTES, PAYOUT, BREAK_EVEN, WARM_UP, indicators, features, chance, votes, combine, strong, guess };
