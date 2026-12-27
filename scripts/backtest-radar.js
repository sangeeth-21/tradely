'use strict';

/**
 * Tests the radar score on about 60 past sessions of 5-minute candles for every F&O stock, and saves the
 * result for the Edge page (data/radar-backtest.json).
 *   npm run backtest:radar               download what is missing, then test
 *   npm run backtest:radar -- --offline  test the candles already saved
 */
const fs = require('node:fs');
const path = require('node:path');
const { ZerodhaMcpClient } = require('../src/zerodha/mcp-client');
const { istDay, sessionDay } = require('../src/engine/live-path');
const { samplesFor, report } = require('../src/radar/backtest');
const symbols = Object.keys(require('../src/market/fno-sectors.json'));

const DIR = path.join(process.cwd(), 'data', 'backtest-cache', '5m');
const OUT = path.join(process.cwd(), 'data', 'radar-backtest.json');
const DAYS = 88; // Kite allows 100 days of 5-minute candles in one request

async function download() {
  const client = new ZerodhaMcpClient({ requestGapMs: 1500 }); // slower than the app, which may be running too
  client.saveToken = () => {}; // the running app owns the saved login
  if (!client.isConnected()) throw new Error('Zerodha is not connected. Log in on the Settings page, or use --offline.');
  await client.ensureInstruments();
  const to = sessionDay(Date.now());
  const from = istDay(Date.parse(`${to}T12:00:00+05:30`) - DAYS * 86400000);
  fs.mkdirSync(DIR, { recursive: true });
  let done = 0;
  for (const sym of symbols) {
    const file = path.join(DIR, `${sym}.json`);
    done++;
    try {
      if (JSON.parse(fs.readFileSync(file, 'utf8')).to === to) continue;
    } catch {
      // not saved yet
    }
    const token = client.instrumentBySymbol.get(sym)?.instrumentToken;
    if (!token) continue;
    for (let tries = 0; ; tries++) {
      try {
        const bars = await client.fetchCandlesRange(token, '5minute', `${from} 09:00:00`, `${to} 15:30:00`);
        fs.writeFileSync(file, JSON.stringify({ to, bars: (bars || []).map(b => [b.ts / 1000, b.o, b.h, b.l, b.c, b.v]) }));
        break;
      } catch (err) {
        if (err.status !== 429 || tries >= 5) {
          console.error(`${sym}: ${err.message}`);
          if (err.status === 401) throw err;
          break;
        }
        await new Promise(r => setTimeout(r, Math.max(1000, client.rateLimitedUntil - Date.now() + 1000)));
      }
    }
    if (done % 25 === 0) console.log(`${done} of ${symbols.length} stocks`);
  }
}

async function main() {
  if (!process.argv.includes('--offline')) await download();
  const samples = [];
  let stocks = 0;
  for (const f of fs.existsSync(DIR) ? fs.readdirSync(DIR).filter(x => x.endsWith('.json')) : []) {
    const { bars } = JSON.parse(fs.readFileSync(path.join(DIR, f), 'utf8'));
    if (bars.length < 800) continue;
    stocks++;
    samples.push(...samplesFor(f.slice(0, -5), bars.map(([t, o, h, l, c, v]) => ({ t, o, h, l, c, v }))));
  }
  if (!samples.length) throw new Error('No saved candles to test.');
  const out = { generatedAt: Date.now(), stocks, ...report(samples) };
  fs.writeFileSync(OUT, JSON.stringify(out));
  console.log(`${stocks} stocks, ${out.sessions} sessions (${out.from} to ${out.to}), ${samples.length} readings`);
  const row = (name, s) => ({ score: name, readings: s.n, 'right after 1h %': s.hour.right, 'avg 1h %': s.hour.avg, '± 1h': s.hour.err, 'right at close %': s.close.right, 'avg close %': s.close.avg, '± close': s.close.err, 'zone plans': s.plan.n, 'plan win %': s.plan.win, 'plan avg R': s.plan.avgR });
  console.table([row('all', out.all), ...out.buckets.map(b => row(`${b.from}-${b.to}`, b))]);
  return samples;
}

if (require.main === module) {
  main().then(() => process.exit(0), err => {
    console.error(err.message);
    process.exit(1);
  });
}
module.exports = { main };
