'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { TredyeFlowService } = require('../src/service/flow-service');
const { createDashboardServer } = require('../src/server/server');
const tm = require('../src/daytrader/timemachine');
const { rsi, findSetups, entryState } = require('../src/daytrader/setups');
const { News, parseFeed } = require('../src/daytrader/news');
const { DayTrader, join } = require('../src/daytrader');

const START = Date.parse('2026-11-02T09:15:00+05:30') / 1000;
const bar = (t, c, spread = 0.1, v = 100) => ({ t, o: c, h: c + spread, l: c - spread, c, v });
/** `n` weekday sessions of 72 candles; price(day, slot) gives the close. */
function days(n, price) {
  const out = [];
  for (let d = 0, k = 0; k < n; d++) {
    if (new Date((START + d * 86400) * 1000).getUTCDay() % 6 === 0) continue;
    for (let i = 0; i < tm.SLOTS; i++) out.push(bar(START + d * 86400 + i * 300, price(k, i)));
    k++;
  }
  return out;
}

test('time machine: only whole sessions from 09:15 to 15:15 count', () => {
  const bars = days(3, () => 100);
  const extra = bar(START + 72 * 300, 100); // 15:15, after day trades are closed
  assert.equal(tm.fullSessions([...bars, extra]).length, 3);
  assert.equal(tm.fullSessions([...bars, extra])[0].bars.length, 72);
  assert.deepEqual(tm.fullSessions(bars.filter((_, i) => i !== 80)).map(s => s.day), ['2026-11-02', '2026-11-04'], 'a day with a gap is left out');
});

test('time machine: the odds add up, repeat exactly, and a touch of both levels is a stop', () => {
  const pool = tm.buildPool(tm.fullSessions(days(25, (d, i) => 100 + Math.sin(d * 7 + i) + (d % 3) * i * 0.01)));
  const plan = tm.planFor('buy', 101, { high: 100.9, low: 99.1 });
  assert.deepEqual([plan.stop, plan.target, plan.risk], [100, 103, 1]);
  const m = tm.simulate(pool, plan, 8, { replays: 2000 });
  assert.ok(Math.abs(m.p_target + m.p_stop + m.p_neither - 1) < 1e-9);
  assert.deepEqual(tm.simulate(pool, plan, 8, { replays: 2000 }), m);
  assert.equal(m.bands.length, 72 - 8);
  assert.ok(m.bands.every(b => b.every((v, i) => !i || v >= b[i - 1])));
  assert.ok(m.avg_net < m.avg_r, 'costs are taken off');
  const wild = Array.from({ length: 72 }, () => [[1.5, 0.5, 1]]);
  assert.equal(tm.simulate(wild, plan, 8, { replays: 10 }).p_stop, 1);
  assert.equal(tm.simulate(wild, tm.planFor('sell', 99, { high: 100.9, low: 99.1 }), 8, { replays: 10 }).p_stop, 1);
});

test('time machine: the past-days replay follows the rule for buys and sells, and the verdict knows break-even', () => {
  const up = tm.fullSessions(days(2, (d, i) => (i < 3 ? 100 : 100 + i * 0.05)));
  const h = tm.historyReplay(up, 'buy', { stop: 'far', r: 1 });
  assert.deepEqual([h.n, h.target, h.stop], [2, 2, 0]);
  assert.equal(tm.historyReplay(up, 'sell', { stop: 'mid', r: 2 }).n, 0);
  assert.equal(tm.planFor('buy', 100, { high: 101, low: 101 }), null, 'a stop above the entry is no plan');
  const v = (t, s, r) => tm.verdict({ p_target: t, p_stop: s, p_neither: 1 - t - s, r_target: r, avg_r: 0.1 }).text;
  assert.match(v(0.5, 0.5, 1), /^Close to a coin flip/);
  assert.match(v(0.3, 0.6, 2), /^Close to break-even/);
  assert.match(v(0.7, 0.3, 2), /^Strongly toward the target/);
  assert.match(v(0.4, 0.5, 1), /^Leans toward the stop/);
});

test('scanner: daily setups', () => {
  const flat = Array.from({ length: 41 }, (_, i) => 100 + (i % 2));
  assert.deepEqual(findSetups([...flat, 103]).tags, ['breakout_20d', 'reclaim_ma20']);
  const fall = Array.from({ length: 40 }, (_, i) => 200 - i * 2);
  assert.deepEqual(findSetups(fall).tags, ['oversold']);
  assert.ok(findSetups([...fall, 123]).tags.includes('oversold_bounce'));
  const flag = [...Array(25).fill(100), 102, 104, 106, 108, 110, 112, 114, 116, 118, 120, 121, 120, 121, 120, 120.5];
  assert.ok(findSetups(flag).tags.includes('bull_flag'));
  assert.equal(rsi([1, 2]), null);
});

test('entry timer: closed candles only, a wick is no trigger, and no entry after 14:45', () => {
  const day = p => Array.from({ length: 72 }, (_, i) => bar(START + i * 300, p(i)));
  const at = i => START + i * 300;
  const flat = day(() => 100);
  assert.equal(entryState(flat.slice(0, 2), at(2)).state, 'forming');
  assert.equal(entryState(flat, at(20)).state, 'waiting');
  assert.equal(entryState(flat, at(72)).state, 'expired');
  const up = day(i => (i >= 10 ? 101 : 100));
  assert.equal(entryState(up, at(11) - 1).state, 'waiting', 'the breakout candle has not closed');
  const e = entryState(up, at(11));
  assert.deepEqual([e.state, e.side, e.k, e.entry, e.time, e.ago], ['triggered', 'buy', 10, 101, '10:10', 0]);
  const wick = flat.map((b, i) => (i === 10 ? { ...b, h: 105 } : b));
  assert.equal(entryState(wick, at(20)).state, 'waiting');
  assert.equal(entryState(day(i => (i >= 66 ? 90 : 100)), at(72)).state, 'expired');
  assert.equal(entryState(up.filter((_, i) => i !== 1), at(20)), null, 'a missing candle gives no signal');
});

test('history: newer candles extend the saved ones; a gap or a split does not', () => {
  const all = days(5, (d, i) => 100 + d + i * 0.01);
  assert.equal(join(all.slice(0, 216), all.slice(144)).length, all.length);
  assert.equal(join(all.slice(0, 72), all.slice(144)), null);
  assert.equal(join(all.slice(0, 216).map(b => ({ ...b, c: b.c * 2 })), all.slice(144)), null);
});

test('history: missing days are fetched once and saved', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ob-day-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const all = days(40, (d, i) => 100 + d * 0.1 + i * 0.01);
  let calls = 0;
  const client = { isConnected: () => true, getInstrumentToken: () => 7, fetchCandlesRange: async () => (calls++, all.map(b => ({ ...b, ts: b.t * 1000 }))) };
  const make = () => new DayTrader({ radar: { sample: false, client, history: new Map([['TCS', { to: '2026-12-25', bars: all.slice(-720) }]]) }, now: Date.now }, { dir });
  assert.equal((await make().sessions('TCS', 30)).length, 40);
  assert.equal((await make().sessions('TCS', 30)).length, 40, 'read back from disk');
  assert.equal(calls, 1);
});

const rss = items => `<rss><channel>${items.map(([title, source, link = 'https://news.google.com/x']) => `<item><title>${title} - ${source}</title><link>${link}</link><pubDate>Thu, 24 Dec 2026 10:00:00 GMT</pubDate><source url="https://x.y">${source}</source></item>`).join('')}</channel></rss>`;

test('news: one entry a story, tagged; bad links dropped; cached; a refusal says so', async () => {
  const xml = rss([['TCS Q3 results: profit up &amp; dividend declared', 'Mint'], ['TCS Q3 results: profit up &amp; dividend declared', 'Mint'], ['Bad', 'X', 'javascript:alert(1)']]);
  const [item, ...rest] = parseFeed(xml);
  assert.equal(rest.length, 0);
  assert.equal(item.title, 'TCS Q3 results: profit up & dividend declared');
  assert.deepEqual(item.tags, ['Results', 'Capital']);
  const urls = [];
  const news = new News(async url => (urls.push(url), new Response(xml)));
  await news.get('TCS', 'Tata Consultancy Services Limited');
  await news.get('TCS', 'Tata Consultancy Services Limited');
  assert.equal(urls.length, 1);
  assert.match(decodeURIComponent(urls[0]), /"Tata Consultancy Services" when:7d/);
  await assert.rejects(new News(async () => new Response('', { status: 503 })).get('A', 'A'), /error 503/);
  await assert.rejects(new News(async () => { throw new Error('offline'); }).get('A', 'A'), /did not answer/);
});

test('day trader page: works on sample data, refuses unknown stocks and places nothing', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ob-day-'));
  const svc = new TredyeFlowService({
    zerodhaOnly: true, demo: true, dbPath: path.join(dir, 'flow.db'), envPath: path.join(dir, 'none.env'),
    upstox: { tokenFile: path.join(dir, 'u.json'), instrumentsFile: path.join(dir, 'ui.json') },
    zerodhaMcp: { accessToken: '', mcpUrl: 'http://127.0.0.1:9/mcp', tokenFile: path.join(dir, 't.json'), instrumentsFile: path.join(dir, 'i.json') },
    dayTrader: { fetchNews: async () => new Response(rss([['Wins order', 'Mint']])) },
  });
  await svc.runPollCycle();
  await svc.radar.tick();
  const { server } = createDashboardServer(svc);
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  t.after(() => {
    server.close();
    svc.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const get = async url => {
    const res = await fetch(`http://127.0.0.1:${server.address().port}${url}`);
    return { status: res.status, body: await res.json().catch(() => null) };
  };
  const { body: scan } = await get('/api/day/scan');
  assert.ok(scan.breakouts.length > 0);
  assert.equal(scan.status.sample, true);
  const { body: d } = await get(`/api/day/stock/${encodeURIComponent(scan.breakouts[0].symbol)}?stop=far&r=1`);
  assert.equal(d.state, 'triggered');
  assert.equal(d.r, 1);
  assert.equal(d.sim, undefined, 'sample prices are never used for odds');
  assert.equal((await get('/api/day/stock/NOPE')).status, 404);
  assert.equal((await get('/api/day/stock/NIFTY')).status, 404, 'stocks only');
  assert.equal((await get('/api/day/news/NOPE')).status, 404);
  assert.equal((await get(`/api/day/news/${encodeURIComponent(scan.breakouts[0].symbol)}`)).body.items.length, 1);
  assert.equal((await get('/app/daytrader')).status, 200);
  assert.equal(svc.radar.paper.active().length, 0);
});
