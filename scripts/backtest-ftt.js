'use strict';

/**
 * Learns and tests the /FTT page's prediction on 1-minute Bitcoin and Ethereum candles since 2023 from Binance's public data
 * (npm run backtest:ftt). Three separate periods: the weights are learned on the first, how sure it must be and which bots may lead are chosen on
 * the second, and the third is only used to measure. Writes src/ftt/model.json and src/ftt/results.json.
 */
const fs = require('node:fs');
const path = require('node:path');
const { KEYS, BOT_KEYS, PAYOUT, BREAK_EVEN, indicators, features, spread, votes, combine, pulls, side, leader } = require('../src/ftt/rules');
const { COINS } = require('../src/ftt/feed');

const DIR = path.join(process.cwd(), 'data', 'backtest-cache', 'crypto-1m');
const OUT = path.join(__dirname, '..', 'src', 'ftt');
const START = '2023-01-01';
const CHOOSE = '2025-07-01';
const TEST = '2026-03-01';
const M = 5; // minutes a trade runs
const LEAD = 400; // candles before a reading, as the page has
const LIMITS = [0.1, 0.11, 0.12, 0.13, 0.14, 0.15, 0.16, 0.17, 0.18, 0.2];
const LEAD_FROM = 55; // percent right a bot needs on the second period to lead: a point over break-even, about what buying a little late costs
const DAY = 86400000;
const sec = iso => Date.parse(`${iso}T00:00:00Z`) / 1000;
const iso = t => new Date(t * 1000).toISOString().slice(0, 10);

async function load(coin, end) {
  const FILE = path.join(DIR, `${coin}.f64`);
  const old = fs.existsSync(FILE) ? fs.readFileSync(FILE) : Buffer.alloc(0);
  const have = new Float64Array(old.buffer.slice(old.byteOffset, old.byteOffset + old.byteLength)); // time, open, high, low, close
  const from = have.length ? (have[have.length - 5] + 60) * 1000 : sec(START) * 1000;
  const starts = [];
  for (let t = from; t < end; t += 60000000) starts.push(t);
  const pages = new Array(starts.length);
  let next = 0;
  await Promise.all(Array.from({ length: 8 }, async () => {
    while (next < starts.length) {
      const i = next++;
      const res = await fetch(`https://data-api.binance.vision/api/v3/klines?symbol=${coin}USDT&interval=1m&limit=1000&startTime=${starts[i]}&endTime=${Math.min(end, starts[i] + 60000000) - 1}`);
      if (!res.ok) throw new Error(`Binance answered HTTP ${res.status}`);
      pages[i] = (await res.json()).flatMap(b => [b[0] / 1000, +b[1], +b[2], +b[3], +b[4]]);
    }
  }));
  const all = new Float64Array(have.length + pages.reduce((s, p) => s + p.length, 0));
  all.set(have);
  let at = have.length;
  for (const p of pages) { all.set(p, at); at += p.length; }
  fs.mkdirSync(path.dirname(FILE), { recursive: true });
  fs.writeFileSync(FILE, Buffer.from(all.buffer));
  return all;
}

/** Calls fn(x, i, move) for every candle from one time to another; move is where the price stood 5 minutes later. */
function each(all, from, to, fn) {
  const n = all.length / 5;
  let i0 = 0;
  while (i0 < n && all[i0 * 5] < from) i0++;
  for (let a = Math.max(LEAD, i0); a < n - M && all[a * 5] < to; a += 40000) {
    const bars = [];
    for (let j = a - LEAD; j < Math.min(n, a + 40000 + M); j++) bars.push({ t: all[j * 5], o: all[j * 5 + 1], h: all[j * 5 + 2], l: all[j * 5 + 3], c: all[j * 5 + 4] });
    const x = indicators(bars);
    for (let i = LEAD; i < bars.length - M && bars[i].t < to && i < LEAD + 40000; i++) if (bars[i + M].t - bars[i].t === M * 60) fn(x, i, Math.sign(bars[i + M].c - bars[i].c), bars[i].t);
  }
}

/** Least squares with a little pull towards zero. */
function learn(all) {
  const size = spread(features(...first(all))).length;
  const G = Array.from({ length: size }, () => new Float64Array(size));
  const g = new Float64Array(size);
  each(all, sec(START), sec(CHOOSE) - 600, (x, i, move) => {
    if (!move) return;
    const z = spread(features(x, i));
    for (let j = 0; j < size; j++) {
      g[j] += z[j] * move;
      for (let k = 0; k <= j; k++) G[j][k] += z[j] * z[k];
    }
  });
  for (let j = 0; j < size; j++) { G[j][j] += 3000; for (let k = 0; k < j; k++) G[k][j] = G[j][k]; }
  for (let j = 0; j < size; j++) {
    for (let r = j + 1; r < size; r++) {
      const f = G[r][j] / G[j][j];
      for (let k = j; k < size; k++) G[r][k] -= f * G[j][k];
      g[r] -= f * g[j];
    }
  }
  const w = new Array(size).fill(0);
  for (let j = size - 1; j >= 0; j--) { let v = g[j]; for (let k = j + 1; k < size; k++) v -= G[j][k] * w[k]; w[j] = v / G[j][j]; }
  return w.map(v => Number(v.toPrecision(6)));
}
const first = all => { let out; each(all.subarray(0, 5 * 1000), 0, Infinity, (x, i) => { out ||= [x, i]; }); return out; };

/** One trade at a time for each way of guessing. */
function score(all, from, to, coin, m, ways) {
  const free = {};
  const out = {};
  each(all, from, to, (x, i, move, t) => {
    const v = votes(x, i);
    const p = pulls(x, i, coin, m);
    for (const [name, how] of Object.entries(ways)) {
      const dir = how(v, p);
      if (!dir || free[name] > t) continue;
      free[name] = t + M * 60;
      if (move) (out[name] ||= [0, 0])[dir === move ? 0 : 1]++; // the same price: the stake comes back
    }
  });
  const days = (to - from) / 86400;
  return Object.fromEntries(Object.entries(out).map(([k, [w, l]]) => [k, { guesses: w + l, a_day: Math.round((10 * (w + l)) / days) / 10, right: Math.round((1000 * w) / (w + l)) / 10, per100: Math.round(((w * PAYOUT - l) / (w + l)) * 1000) / 10 }]));
}

function run(coin, all, end) {
  const weights = learn(all);
  const pick = score(all, sec(CHOOSE), sec(TEST), coin, { weights, limit: 1 }, Object.fromEntries(LIMITS.map(l => [l, (_, p) => (Math.abs(p.all) >= l ? Math.sign(p.all) : 0)])));
  const won = l => pick[l].per100 * pick[l].guesses;
  const limit = LIMITS.reduce((a, b) => (won(b) > won(a) ? b : a)); // the most won in all
  const m = { weights, limit };
  const alone = Object.fromEntries(BOT_KEYS.map(k => [k, (_, p) => side(p[k])]));
  const chosen = score(all, sec(CHOOSE), sec(TEST), coin, m, alone);
  m.leads = BOT_KEYS.filter(k => chosen[k].right >= LEAD_FROM).sort((a, b) => chosen[b].right - chosen[a].right);
  const team = (_, p) => side(p[leader(p, coin, m.leads)]);
  let seed = 7919;
  const ways = { team, ...alone, ...Object.fromEntries(KEYS.map(k => [`rule ${k}`, v => v[k]])), 'rule together': v => combine(v), 'rule coin': () => ((seed = (seed * 48271) % 2147483647) & 1 ? 1 : -1) };
  const got = score(all, sec(TEST), end / 1000, coin, m, ways);
  const before = score(all, sec(CHOOSE), sec(TEST), coin, m, { team });
  console.log(coin, 'limit', limit, 'leads', m.leads.join(', '), 'team before', before.team);
  console.table(got);
  return { m, results: { team: { ...got.team, chosen: before.team.right }, bots: Object.fromEntries(BOT_KEYS.map(k => [k, { ...got[k], chosen: chosen[k].right, leads: m.leads.includes(k) }])), rules: Object.fromEntries([...KEYS, 'together', 'coin'].map(k => [k, got[`rule ${k}`]])) } };
}

async function main() {
  const end = Math.floor(Date.now() / DAY) * DAY;
  const coins = Object.keys(COINS);
  const lists = await Promise.all(coins.map(c => load(c, end)));
  const out = Object.fromEntries(coins.map((c, i) => [c, run(c, lists[i], end)]));
  fs.writeFileSync(path.join(OUT, 'model.json'), `${JSON.stringify({ learned_to: CHOOSE, ...Object.fromEntries(coins.map(c => [c, out[c].m])) })}\n`);
  fs.writeFileSync(path.join(OUT, 'results.json'), `${JSON.stringify({ learned_from: START, chosen_from: CHOOSE, from: TEST, to: iso(end / 1000 - 1), payout: PAYOUT, break_even: BREAK_EVEN, coins: Object.fromEntries(coins.map(c => [c, out[c].results])) }, null, 1)}\n`);
}

main();
