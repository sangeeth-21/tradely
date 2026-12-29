'use strict';

/**
 * Tests the Claude agent's rules on saved candles (npm run backtest:radar downloads them) and writes
 * data/agent-backtest.json for the AI Trader page. Every variant tried is kept in the file.
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Worker, isMainThread, parentPort, workerData } = require('node:worker_threads');
const { replayStock, replayAccount, everySetup } = require('../src/agent/backtest');
const { VERSION } = require('../src/agent/signals');

const DATA = path.join(process.cwd(), 'data');
const DIR = path.join(DATA, 'backtest-cache', '5m');

// the user's own margins: sell at +profit% or -loss% from the entry price
const MARGINS = [[1, 3], [5, 3], [5, 1.5], [3, 1.5], [3, 1], [2, 1], [4, 2], [5, 2]].map(([profit_pct, loss_pct]) => ({ profit_pct, loss_pct }));

if (!isMainThread) {
  const out = [];
  for (const file of workerData) {
    const { bars } = JSON.parse(fs.readFileSync(path.join(DIR, file), 'utf8'));
    out.push(...replayStock(file.slice(0, -5), bars.map(([t, o, h, l, c, v]) => ({ t, o, h, l, c, v })), { minScore: 0, strength: 65, margins: MARGINS }));
  }
  parentPort.postMessage(out);
} else {
  main();
}

async function main() {
  const files = fs.readdirSync(DIR).filter(f => f.endsWith('.json'));
  const n = Math.max(1, Math.min(8, os.cpus().length - 2));
  const parts = await Promise.all(
    Array.from({ length: n }, (_, i) => new Promise((resolve, reject) => {
      new Worker(__filename, { workerData: files.filter((_f, j) => j % n === i) }).on('message', resolve).on('error', reject);
    }))
  );
  const setups = parts.flat();
  const days = [...new Set(setups.map(s => s.day))].sort();
  const [a, b] = [days[Math.floor(days.length * 0.5)], days[Math.floor(days.length * 0.75)]];
  const periods = { train: s => s.day < a, validation: s => s.day >= a && s.day < b, test: s => s.day >= b, all: () => true };
  const variants = {
    'Breakout only': s => s.strategy === 'breakout',
    'Breakout, strength 60+': s => s.strategy === 'breakout' && s.score >= 60,
    'Zone, strength 60+': s => s.strategy === 'zone' && s.score >= 60,
    'Zone, strength 80+': s => s.strategy === 'zone' && s.score >= 80,
    'Both, strength 60+': s => s.strategy !== 'strength' && s.score >= 60,
  };
  const brief = ({ trades, ...x }) => x;
  const rows = Object.entries(variants).map(([name, keep]) => ({ name, setups: setups.filter(keep).length, ...Object.fromEntries(Object.entries(periods).map(([p, f]) => [p, brief(replayAccount(setups.filter(s => keep(s) && f(s))))])) }));
  const strong = setups.filter(s => s.strategy === 'strength'); // the rule the trader uses
  const mix = short => [...setups.filter(s => s.strategy === 'breakout' && s.score >= 60 && (short || s.dir > 0)), ...strong.map(s => ({ ...s, ...s.margins[0] }))];
  const used = mix(false); // what the trader does unless the settings say otherwise
  const row = (name, l) => ({ name, setups: l.length, ...Object.fromEntries(Object.entries(periods).map(([p, f]) => [p, brief(replayAccount(l.filter(f)))])) });
  rows.unshift(row('Rising stocks, breakouts and selling short', mix(true)));
  const margins = MARGINS.map((m, i) => {
    const as = strong.map(s => ({ ...s, ...s.margins[i] }));
    return { name: `Sell at +${m.profit_pct}% or −${m.loss_pct}%`, ...m, every: everySetup(as), ...Object.fromEntries(Object.entries(periods).map(([p, f]) => [p, brief(replayAccount(as.filter(f)))])) };
  });
  const flip = Object.fromEntries(Object.entries(periods).map(([p, f]) => [p, brief(replayAccount(used.filter(f), undefined, { flip: true }))]));
  const { trades } = replayAccount(used);
  const main = row('Rising stocks and breakouts', used);
  const small = brief(replayAccount(used, undefined, { start: 500 }));
  const split = key => Object.fromEntries([...new Set(trades.map(key))].sort().map(k => [k, (l => ({ n: l.length, net: Math.round(l.reduce((s, t) => s + t.net, 0)) }))(trades.filter(t => key(t) === k))]));
  let run = 0;
  const report = {
    generatedAt: Date.now(), version: VERSION, stocks: files.length, from: days[0], to: days[days.length - 1], sessions: days.length, split: { validation: a, test: b },
    every: everySetup(used), main, small, rows, margins, baseline: { name: 'Same moments, random direction', ...flip }, months: split(t => t.day.slice(0, 7)), exits: split(t => t.reason),
    hours: split(t => `${String(Math.floor(((t.t + 19800) % 86400) / 3600)).padStart(2, '0')}:00`), curve: trades.map(t => ({ day: t.day, value: Math.round((run += t.net)) })),
  };
  fs.writeFileSync(path.join(DATA, 'agent-backtest.json'), JSON.stringify(report));
  for (const r of [main, ...rows, ...margins, report.baseline]) console.log(r.name.padEnd(32), ['train', 'validation', 'test', 'all'].map(p => `${p}: n=${r[p].n} net=${r[p].net} R=${r[p].avgR} PF=${r[p].profitFactor} win=${r[p].win}% dd=${r[p].drawdown}%`).join(' | '));
  console.log('start 500', small);
  console.log('every setup', report.every);
  console.log(report.from, report.to, report.split, report.months, report.exits, report.hours);
}
