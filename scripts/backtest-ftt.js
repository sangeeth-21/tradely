'use strict';

/**
 * Tests the /FTT page's rules on a year of 1-minute BTC and ETH candles from Binance's public data and trains its small
 * model (npm run backtest:ftt). Writes src/ftt/model.json and src/ftt/results.json. The model learns from the first half
 * of the year only; every rule is compared on the last half. One guess runs at a time per coin and rule; a strong signal
 * may start while a normal one runs, as on the page.
 */
const fs = require('node:fs');
const path = require('node:path');
const { KEYS, MINUTES, PAYOUT, BREAK_EVEN, WARM_UP, indicators, features, votes, combine, strong } = require('../src/ftt/rules');
const { COINS } = require('../src/ftt/feed');

const CACHE = path.join(process.cwd(), 'data', 'backtest-cache', 'crypto-1m');
const OUT = path.join(__dirname, '..', 'src', 'ftt');
const DAY = 86400000;
const DAYS = 365;
const PAGE = 1000 * 60000;
const ALL = [...KEYS, 'together', 'coin'];
const iso = t => new Date(t * 1000).toISOString();

async function load(coin, end) {
  const file = path.join(CACHE, `${coin}.json`);
  let rows = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : [];
  const from = end - DAYS * DAY;
  if (rows.length && rows[0][0] * 1000 > from) rows = [];
  const starts = [];
  for (let t = rows.length ? (rows.at(-1)[0] + 60) * 1000 : from; t < end; t += PAGE) starts.push(t);
  const pages = new Array(starts.length);
  let next = 0;
  await Promise.all(Array.from({ length: 8 }, async () => {
    while (next < starts.length) {
      const i = next++;
      const res = await fetch(`https://data-api.binance.vision/api/v3/klines?symbol=${COINS[coin].pair}&interval=1m&limit=1000&startTime=${starts[i]}&endTime=${Math.min(end, starts[i] + PAGE) - 1}`);
      if (!res.ok) throw new Error(`Binance answered HTTP ${res.status}`);
      pages[i] = (await res.json()).map(b => [b[0] / 1000, +b[1], +b[2], +b[3], +b[4]]);
    }
  }));
  rows = [...rows, ...pages.flat()].filter(b => b[0] * 1000 >= from);
  fs.mkdirSync(CACHE, { recursive: true });
  fs.writeFileSync(file, JSON.stringify(rows));
  return rows.map(([t, o, h, l, c]) => ({ t, o, h, l, c }));
}

/** Logistic regression by gradient descent, with a little pull towards zero. */
function train(rows, size) {
  const w = new Array(size + 1).fill(0);
  const n = rows.length / (size + 1);
  for (let step = 0; step < 150; step++) {
    const g = new Array(size + 1).fill(0);
    for (let r = 0; r < n; r++) {
      const at = r * (size + 1);
      let z = w[size];
      for (let j = 0; j < size; j++) z += w[j] * rows[at + j];
      const err = 1 / (1 + Math.exp(-z)) - rows[at + size];
      for (let j = 0; j < size; j++) g[j] += err * rows[at + j];
      g[size] += err;
    }
    for (let j = 0; j <= size; j++) w[j] -= 0.5 * (g[j] / n + 0.001 * w[j]);
  }
  return w.map(v => Math.round(v * 1e5) / 1e5);
}

const share = ([w, l]) => ({ guesses: w + l, right: w + l ? Math.round((1000 * w) / (w + l)) / 10 : null, per100: w + l ? Math.round(((w * PAYOUT - l) / (w + l)) * 1000) / 10 : null });

async function main() {
  const end = Math.floor(Date.now() / DAY) * DAY;
  const data = await Promise.all(Object.keys(COINS).map(async coin => {
    const bars = await load(coin, end);
    return { coin, bars, x: indicators(bars) };
  }));
  const half = (end - Math.floor(DAYS / 2) * DAY) / 1000;
  const weights = {};
  for (const m of MINUTES) {
    const rows = [];
    for (const { bars, x } of data) {
      for (let i = WARM_UP; i + m < bars.length && bars[i + m].t < half; i += 2) {
        const move = bars[i + m].c - bars[i].c;
        if (move) rows.push(...features(x, i), move > 0 ? 1 : 0);
      }
    }
    weights[m] = train(Float32Array.from(rows), 10);
  }
  const late = {}; // rule|minutes, last half
  const tiers = {}; // the signal: tier|coin, first and last half
  let seed = 7919;
  for (const { coin, bars, x } of data) {
    const free = {};
    const busy = { strong: 0, normal: 0 };
    for (let i = WARM_UP; i < bars.length - 1; i++) {
      for (const m of MINUTES) {
        if (i + m >= bars.length || bars[i + m].t - bars[i].t !== m * 60) continue;
        const move = Math.sign(bars[i + m].c - bars[i].c);
        const v = votes(x, i, m, weights);
        v.together = combine(v);
        v.coin = (seed = (seed * 48271) % 2147483647) & 1 ? 1 : -1;
        for (const k of ALL) {
          if (!v[k] || (free[`${k}|${m}`] || 0) > i) continue;
          free[`${k}|${m}`] = i + m;
          if (!move) continue; // the same price: the stake comes back
          const lost = v[k] === move ? 0 : 1;
          if (bars[i].t >= half) (late[`${k}|${m}`] ||= [0, 0])[lost]++;
        }
        if (v.rsi) {
          const tier = strong(x, i) ? 'strong' : 'normal';
          if (busy.strong > i || (tier === 'normal' && busy.normal > i)) continue;
          busy[tier] = i + m;
          if (move) ((tiers[tier] ||= {})[coin] ||= { first: [0, 0], later: [0, 0] })[bars[i].t < half ? 'first' : 'later'][v.rsi === move ? 0 : 1]++;
        }
      }
    }
  }
  const rows = ALL.flatMap(rule => MINUTES.map(minutes => ({ rule, minutes, ...share(late[`${rule}|${minutes}`] || [0, 0]) })));
  const add = (list, half) => list.reduce((s, x) => [s[0] + x[half][0], s[1] + x[half][1]], [0, 0]);
  const line = (tier, coin, list) => ({ tier, coin, first: share(add(list, 'first')).right, ...share(add(list, 'later')) }); // right, guesses and per100: the last half
  const signal = [line('strong', 'both', Object.values(tiers.strong)), ...Object.keys(COINS).map(c => line('normal', c, [tiers.normal[c]]))];
  fs.writeFileSync(path.join(OUT, 'model.json'), `${JSON.stringify({ trained_before: iso(half).slice(0, 10), weights })}\n`);
  fs.writeFileSync(path.join(OUT, 'results.json'), `${JSON.stringify({ from: iso(data[0].bars[0].t).slice(0, 10), half: iso(half).slice(0, 10), to: iso(data[0].bars.at(-1).t).slice(0, 10), payout: PAYOUT, break_even: BREAK_EVEN, signal, rows }, null, 1)}\n`);
  console.table(signal);
  console.table(rows);
}

main();
