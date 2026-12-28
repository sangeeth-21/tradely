'use strict';

/**
 * Tests the /FTT page's rules on saved 5-minute candles and trains its small model (npm run backtest:ftt).
 * Writes src/ftt/model.json and src/ftt/results.json. The model learns from the first half of the days only;
 * every result is counted on the last half, which it never saw.
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Worker, isMainThread, parentPort, workerData } = require('node:worker_threads');
const { KEYS, MINUTES, PAYOUT, BREAK_EVEN, WARM_UP, indicators, features, votes, combine } = require('../src/ftt/rules');

const DIR = path.join(process.cwd(), 'data', 'backtest-cache', '5m');
const OUT = path.join(__dirname, '..', 'src', 'ftt');
const dayOf = t => new Date((t + 19800) * 1000).toISOString().slice(0, 10);
const load = file => JSON.parse(fs.readFileSync(path.join(DIR, file), 'utf8')).bars.map(([t, o, h, l, c, v]) => ({ t, o, h, l, c, v }));
const ALL = [...KEYS, 'together', 'coin'];

if (isMainThread) main();
else parentPort.postMessage(workerData.weights ? test(workerData) : samples(workerData));

/** fn(indicators, i, candles after which the guess ends, the move) for every guess that ends in its own session. */
function each(files, use, fn) {
  for (const file of files) {
    const bars = load(file);
    const x = indicators(bars);
    const days = bars.map(b => dayOf(b.t));
    for (let i = WARM_UP; i < bars.length; i++) {
      if (!use(days[i])) continue;
      for (const m of MINUTES) {
        const j = i + m / 5;
        if (j < bars.length && days[j] === days[i] && bars[j].t - bars[i].t === m * 60) fn(x, i, m, bars[j].c - bars[i].c, days[i]);
      }
    }
  }
}

function samples({ files, half }) {
  const out = Object.fromEntries(MINUTES.map(m => [m, []]));
  let n = 0;
  each(files, d => d < half, (x, i, m, move) => { if (move && n++ % 4 === 0) out[m].push(...features(x, i), move > 0 ? 1 : 0); });
  return Object.fromEntries(MINUTES.map(m => [m, Float32Array.from(out[m])]));
}

function test({ files, half, weights }) {
  const out = {};
  let seed = files.length * 7919 + 1;
  const coin = () => ((seed = (seed * 48271) % 2147483647) & 1 ? 1 : -1);
  each(files, d => d >= half, (x, i, m, move, day) => {
    const v = votes(x, i, m, weights);
    v.together = combine(v);
    v.coin = coin();
    for (const k of ALL) {
      if (!v[k] || !move) continue; // a pass, or the same price: the stake comes back
      const r = ((out[`${k}|${m}`] ||= {})[day] ||= [0, 0]);
      r[v[k] === Math.sign(move) ? 0 : 1]++;
    }
  });
  return out;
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

async function main() {
  const files = fs.readdirSync(DIR).filter(f => f.endsWith('.json'));
  const days = [...new Set(load(files[0]).map(b => dayOf(b.t)))].sort();
  const half = days[Math.floor(days.length / 2)];
  const n = Math.max(1, Math.min(8, os.cpus().length - 2));
  const spread = data => Promise.all(Array.from({ length: n }, (_, i) => new Promise((resolve, reject) => {
    new Worker(__filename, { workerData: { ...data, files: files.filter((_f, j) => j % n === i) } }).on('message', resolve).on('error', reject);
  })));
  const size = 10;
  const parts = await spread({ half });
  const weights = Object.fromEntries(MINUTES.map(m => {
    const rows = new Float32Array(parts.reduce((s, p) => s + p[m].length, 0));
    let at = 0;
    for (const p of parts) { rows.set(p[m], at); at += p[m].length; }
    return [m, train(rows, size)];
  }));
  const found = await spread({ half, weights });
  const rows = ALL.flatMap(rule => MINUTES.map(minutes => {
    const byDay = {};
    for (const f of found) for (const [d, [w, l]] of Object.entries(f[`${rule}|${minutes}`] || {})) { byDay[d] = byDay[d] || [0, 0]; byDay[d][0] += w; byDay[d][1] += l; }
    const list = Object.values(byDay);
    const won = list.reduce((s, x) => s + x[0], 0);
    const total = won + list.reduce((s, x) => s + x[1], 0);
    return { rule, minutes, guesses: total, right: total ? Math.round((1000 * won) / total) / 10 : null, per100: total ? Math.round(((won * PAYOUT - (total - won)) / total) * 10000) / 100 : null,
      good_days: list.filter(([w, l]) => (100 * w) / (w + l) > BREAK_EVEN).length, days: list.length };
  }));
  fs.writeFileSync(path.join(OUT, 'model.json'), `${JSON.stringify({ trained_before: half, weights })}\n`);
  fs.writeFileSync(path.join(OUT, 'results.json'), `${JSON.stringify({ from: half, to: days.at(-1), stocks: files.length, payout: PAYOUT, break_even: BREAK_EVEN, rows }, null, 1)}\n`);
  console.log(half, days.at(-1), 'break-even', BREAK_EVEN);
  console.table(rows);
}
