'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { TredyeFlowService } = require('../src/service/flow-service');
const { createDashboardServer } = require('../src/server/server');
const { PaperBook } = require('../src/radar/paper');
const { Alerts, DEFAULTS } = require('../src/radar/alerts');
const { parse, Contracts } = require('../src/radar/contracts');
const { samplesFor, summarise } = require('../src/radar/backtest');
const { sampleCandles } = require('../src/radar/sample');

const tmp = t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ob-radar-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};

async function app(t) {
  const dir = tmp(t);
  const svc = new TredyeFlowService({
    zerodhaOnly: true, demo: true, dbPath: path.join(dir, 'flow.db'), envPath: path.join(dir, 'none.env'),
    upstox: { tokenFile: path.join(dir, 'u.json'), instrumentsFile: path.join(dir, 'ui.json') },
    zerodhaMcp: { accessToken: '', mcpUrl: 'http://127.0.0.1:9/mcp', tokenFile: path.join(dir, 't.json'), instrumentsFile: path.join(dir, 'i.json') },
    radar: { send: async () => assert.fail('no Telegram message without a token') },
  });
  await svc.runPollCycle();
  await svc.radar.tick();
  const { server } = createDashboardServer(svc);
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  t.after(() => {
    server.close();
    svc.stop();
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const req = async (url, method = 'GET', body, headers = {}) => {
    const res = await fetch(base + url, { method, headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...headers }, body: body && JSON.stringify(body) });
    return { status: res.status, headers: res.headers, body: await res.json().catch(() => null) };
  };
  return { svc, req, base };
}

const long = { symbol: 'TCS', kind: 'stock', instrument: 'UNDERLYING', label: 'TCS', direction: 'bull', qty: 10, u_entry: 100, u_stop: 95, u_target: 110 };

test('paper: a limit order waits, fills, then exits at its target; a stop costs what it should', () => {
  const book = new PaperBook(new DatabaseSync(':memory:'));
  const id = book.open({ ...long, order_type: 'LIMIT' }, 103);
  const at = (underlying, more = {}) => book.update(() => ({ underlying, option: null, squareOff: false, ...more })).map(e => e.event);
  assert.deepEqual(at(102), []);
  assert.deepEqual(at(99.5), ['FILLED']);
  assert.deepEqual(book.update(() => null), [], 'no fresh price: nothing happens');
  assert.deepEqual(at(111), ['TARGET']);
  assert.equal(book.get(id).pnl, 115);

  const short = book.open({ ...long, direction: 'bear', u_stop: 105, u_target: 90, order_type: 'MARKET' }, 100);
  assert.deepEqual(at(106), ['STOP']);
  assert.equal(book.get(short).pnl, -60);
  const { stats } = book.summary();
  assert.deepEqual([stats.closed, stats.realised, stats.win_rate, stats.curve.map(p => p.value)], [2, 55, 50, [115, 55]]);

  book.open({ ...long, order_type: 'LIMIT' }, 103);
  assert.deepEqual(at(94), ['CANCELLED'], 'the zone broke before the fill');
  book.open({ ...long, order_type: 'MARKET' }, 101);
  assert.deepEqual(at(102, { squareOff: true }), ['EOD']);
});

test('paper: an option follows the stock’s levels but is priced by its own premium', () => {
  const book = new PaperBook(new DatabaseSync(':memory:'));
  const id = book.open({ ...long, direction: 'bear', u_stop: 105, u_target: 90, instrument: 'OPTION', price_key: 'NFO:X', qty: 50, order_type: 'MARKET' }, 20);
  assert.deepEqual([...book.watchKeys()], ['NFO:X']);
  book.update(() => ({ underlying: 89, option: 31, squareOff: false }));
  assert.deepEqual([book.get(id).exit_reason, book.get(id).pnl], ['TARGET', 550], 'a bought put gains when the stock falls');
  for (const patch of [{ u_stop: 101 }, { u_target: 99 }, { qty: 0 }, { qty: 'x' }, { direction: 'up' }, { u_entry: '' }]) {
    assert.throws(() => book.open({ ...long, order_type: 'MARKET', ...patch }, 100), e => e.status === 400);
  }
});

test('alerts: only on entry, only while trading, not repeated within the gap, and never leaking the token', async () => {
  let now = 1e12;
  const cfg = { ...DEFAULTS, telegram_token: '1:secret', telegram_chat: '5' };
  const a = new Alerts({ config: () => cfg, now: () => now, send: async url => { throw new Error(url); } });
  const r = in_zone => new Map([['TCS', { symbol: 'TCS', kind: 'stock', bias: 'bullish', score: 70, ltp: 100, change_pct: 1, in_zone, zone: { top: 101, bottom: 99 }, trap: null, htf_confluence: [] }]]);
  const yes = () => true;
  a.evaluate(r(true), yes);
  assert.equal(a.items.length, 0, 'already inside at the start is not an entry');
  a.evaluate(r(false), yes);
  a.evaluate(r(true), () => false);
  assert.equal(a.items.length, 0, 'closed');
  a.evaluate(r(false), yes);
  a.evaluate(r(true), yes);
  assert.equal(a.items.length, 1);
  a.evaluate(r(false), yes);
  a.evaluate(r(true), yes);
  assert.equal(a.items.length, 1, 'within the gap');
  now += 21 * 60000;
  a.evaluate(r(false), yes);
  a.evaluate(r(true), yes);
  assert.equal(a.items.length, 2);
  await new Promise(res => setImmediate(res));
  assert.ok(a.telegramStatus && !a.telegramStatus.includes('secret'));
});

test('contracts: reads Kite’s list and rolls an MCX future just before expiry', t => {
  const csv = `instrument_token,exchange_token,tradingsymbol,name,last_price,expiry,strike,tick_size,lot_size,instrument_type,segment,exchange
1,1,CRUDEOIL27JANFUT,"CRUDEOIL",0,2027-01-19,0,1,100,FUT,MCX-FUT,MCX
2,2,CRUDEOIL27FEBFUT,"CRUDEOIL",0,2027-02-19,0,1,100,FUT,MCX-FUT,MCX
3,3,CRUDEOIL27JAN6000CE,"CRUDEOIL",0,2027-01-14,6000,0.05,100,CE,MCX-OPT,MCX
4,4,OTHER27JANFUT,"OTHER",0,2027-01-19,0,1,100,FUT,MCX-FUT,MCX`;
  const mcx = parse(csv, 'MCX', s => s === 'CRUDEOIL');
  assert.deepEqual(Object.keys(mcx.futures), ['CRUDEOIL']);
  const c = new Contracts(tmp(t));
  c._use({ day: '2026-12-27', nse: { options: {}, futures: {} }, mcx });
  assert.equal(c.mcxFuture('CRUDEOIL', Date.parse('2026-12-27T12:00:00+05:30')).label, 'CRUDEOIL27JANFUT');
  assert.equal(c.mcxFuture('CRUDEOIL', Date.parse('2027-01-18T12:00:00+05:30')).label, 'CRUDEOIL27FEBFUT');
  assert.deepEqual(c.expiries('CRUDEOIL', Date.parse('2026-12-27T12:00:00+05:30')), ['2027-01-14']);
  assert.deepEqual(c.options('CRUDEOIL', '2027-01-14'), [[6000, 'CE', 'MCX:CRUDEOIL27JAN6000CE']]);
});

test('backtest: no look-ahead, so rewriting every later candle leaves a reading as it was', () => {
  const at = Date.parse('2026-12-26T00:01:00+05:30');
  const reading = s => [s.symbol, s.dir, s.score, s.in_zone, s.zone, s.htf, s.trap];
  let seen = 0;
  for (const symbol of ['TCS', 'INFY', 'SBIN', 'ITC', 'LT', 'RELIANCE', 'WIPRO', 'BEL']) {
    const bars = sampleCandles(symbol, 'stock', 100, 97, at);
    const cut = bars.at(-1).t - (15 * 60 + 25 - 675) * 60; // 11:15 on the last day
    const changed = bars.map(b => {
      const k = 1 + Math.max(0, b.t - cut + 300) / 30000; // a steady rise from the cut on
      return k === 1 ? b : { ...b, o: b.o * k, h: b.h * k, l: b.l * k, c: b.c * k, v: b.v * 9 };
    });
    const [was, now] = [bars, changed].map(x => samplesFor(symbol, x, [675]));
    assert.deepEqual(now.map(reading), was.map(reading));
    if (was.length) assert.notEqual(now[0].hour, was[0].hour, 'the later candles did change the result');
    seen += was.length;
  }
  assert.ok(seen > 0);
  const { n } = summarise(samplesFor('TCS', sampleCandles('TCS', 'stock', 100, 97, at)));
  assert.ok(n >= 0);
});

test('every radar page, its scripts and its data work before the login, labelled as sample', async t => {
  const { req, base } = await app(t);
  for (const p of ['board', 'mcx', 'charts', 'xray', 'paper', 'settings']) {
    const res = await fetch(`${base}/app/${p}`);
    assert.equal(res.status, 200, p);
    for (const [, url] of (await res.text()).matchAll(/(?:src|href)="(\/[^"]+\.(?:js|css))"/g)) assert.equal((await fetch(base + url)).status, 200, `${p}: ${url}`);
  }
  const board = (await req('/api/radar/board')).body;
  assert.equal(board.status.sample, true);
  assert.equal(board.indices.length, 2);
  assert.equal(board.bullish.length + board.bearish.length + board.choppy, board.status.total);
  const mcx = (await req('/api/radar/mcx')).body;
  assert.equal(mcx.count, 20);
  const x = (await req('/api/radar/xray')).body;
  assert.equal(x.points.length, board.status.total);
  for (const tf of [5, 15, 60]) {
    const c = (await req(`/api/radar/chart/NIFTY?tf=${tf}&sessions=5`)).body;
    assert.ok(c.candles.length > 10);
    assert.ok(c.candles.every((b, i) => !i || b[0] > c.candles[i - 1][0]), 'candles in order');
  }
  assert.equal((await req('/api/radar/chart/NOPE')).status, 404);
  const o = (await req('/api/radar/options/NIFTY')).body;
  assert.ok(o.expiries.length && o.helper.lot_size > 0);
  assert.equal((await req('/api/radar/backtest')).body.ok, false);
});

test('paper routes: open, close, delete, and clear refusals', async t => {
  const { svc, req } = await app(t);
  const ltp = svc.radar.results.get('NIFTY').ltp;
  const order = { symbol: 'NIFTY', direction: 'bull', qty: 2, order_type: 'MARKET', u_entry: ltp, u_stop: ltp * 0.99, u_target: ltp * 1.02 };
  const { body } = await req('/api/radar/paper', 'POST', order);
  assert.equal((await req(`/api/radar/paper/${body.id}`, 'DELETE')).status, 404, 'an open trade cannot be deleted');
  assert.equal((await req('/api/radar/paper')).body.rows[0].sample, true);
  assert.equal((await req(`/api/radar/paper/${body.id}/close`, 'POST', {})).body.status, 'CLOSED');
  assert.equal((await req(`/api/radar/paper/${body.id}`, 'DELETE')).status, 200);
  for (const bad of [{ symbol: 'NOPE' }, { qty: 1.5 }, { qty: '' }, { u_stop: ltp * 1.1 }, { instrument: 'OPTION', price_key: 'x' }]) {
    const r = await req('/api/radar/paper', 'POST', { ...order, ...bad });
    assert.equal(r.status, 400, JSON.stringify(bad));
    assert.ok(r.body.error);
  }
  assert.equal((await req('/api/radar/paper/abc/close', 'POST', {})).status, 404);
});

test('sample trades and live trades never touch each other', async t => {
  const { svc } = await app(t);
  const { radar } = svc;
  const ltp = radar.results.get('NIFTY').ltp;
  const id = radar.paper.open({ ...long, symbol: 'NIFTY', kind: 'index', order_type: 'MARKET', u_entry: ltp, u_stop: ltp * 0.5, u_target: ltp * 0.9 + ltp, sample: false }, ltp);
  radar.updatePaper();
  assert.equal(radar.paper.get(id).status, 'OPEN');
  assert.throws(() => radar.closePaper(id), /live prices/);
});

test('an option held on paper keeps its name when prices refresh, so it can be bought again', async t => {
  const { svc } = await app(t);
  const { radar } = svc;
  radar.optionPrices.set('NFO:X', { ltp: 10, at: 0, symbol: 'TCS', label: 'TCS X' });
  radar.paper.open({ ...long, instrument: 'OPTION', price_key: 'NFO:X', order_type: 'MARKET' }, 10);
  const client = { fetchQuotesByKeys: async keys => Object.fromEntries(keys.map(k => [k, { last_price: 12 }])) };
  Object.defineProperty(radar, 'client', { value: client });
  await radar.refreshQuotes(true);
  assert.deepEqual({ ...radar.optionPrices.get('NFO:X'), at: 0 }, { ltp: 12, at: 0, symbol: 'TCS', label: 'TCS X' });
});

test('radar settings are checked, survive a restart, and never send the Telegram token back', async t => {
  const { svc, req } = await app(t);
  const token = `123456:${'a'.repeat(30)}`;
  const saved = await req('/api/radar/settings', 'POST', { min_score: '75', top: true, telegram_token: token, telegram_chat: '-100123' });
  assert.equal(saved.status, 200);
  assert.deepEqual([saved.body.min_score, saved.body.top, saved.body.telegram_saved], [75, true, true]);
  assert.ok(!JSON.stringify([saved.body, (await req('/api/radar/settings')).body, (await req('/api/settings')).body]).includes(token));
  assert.equal(svc.store.getSetting('radar').min_score, 75);
  for (const bad of [{ min_score: 101 }, { min_score: '' }, { cooldown_min: -1 }, { telegram_token: 'x' }, { telegram_chat: 'a b' }]) assert.equal((await req('/api/radar/settings', 'POST', bad)).status, 400);
  assert.equal((await req('/api/radar/settings')).body.min_score, 75);
  assert.equal((await req('/api/radar/settings', 'POST', { telegram_clear: true })).body.telegram_saved, false);
  await req('/api/radar/alerts/test', 'POST', {});
  const feed = (await req('/api/radar/alerts?since=0')).body;
  assert.equal(feed.items.at(-1).id, feed.last_id);
});

test('another website cannot change anything here', async t => {
  const { req } = await app(t);
  assert.equal((await req('/api/radar/settings', 'POST', { top: true }, { Origin: 'https://evil.example' })).status, 403);
  assert.equal((await req('/api/radar/settings', 'POST', { top: true }, { Origin: 'null' })).status, 403);
  assert.equal((await req('/api/radar/settings')).headers.get('x-frame-options'), 'SAMEORIGIN');
});

test('addresses: short ones lead to the page, wrong ones show a page with the menu, a failed login leads back', async t => {
  const { base } = await app(t);
  const get = (url, accept = 'text/html') => fetch(base + url, { redirect: 'manual', headers: { accept } });
  for (const p of ['board', 'mcx', 'charts', 'xray', 'paper', 'orderblock', 'learning', 'community', 'feedback']) {
    const res = await get(`/${p}?s=TCS`);
    assert.deepEqual([res.status, res.headers.get('location')], [302, `/app/${p}?s=TCS`]);
    assert.equal((await get(`/app/${p}/`)).status, 200);
  }
  assert.equal((await get('/home')).headers.get('location'), '/');
  const lost = await get('/app/nope');
  assert.equal(lost.status, 404);
  assert.match(await lost.text(), /Page not found[\s\S]*href="\/"/);
  assert.deepEqual(await (await get('/api/nope')).json(), { error: 'Not found' });
  for (const q of ['', '?error=denied', '?code=x&state=wrong']) {
    const res = await get(`/api/zerodha/callback${q}`);
    assert.equal(res.status, 400, q);
    assert.match(await res.text(), /href="\/app\/settings"/, q);
  }
});

test('a Zerodha outage does not hold back the candles already saved', async t => {
  const { svc } = await app(t);
  const { radar } = svc;
  const now = Date.parse('2026-12-27T12:00:00+05:30');
  svc.now = () => now;
  fs.mkdirSync(radar.historyDir, { recursive: true });
  const { symbol } = [...svc.state.stocksBySymbol.values()][0];
  fs.writeFileSync(radar.historyFile(symbol), JSON.stringify({ to: '2026-12-24', bars: [[1798083900, 1, 2, 1, 2, 5]] }));
  radar.contracts.load = async () => {};
  radar.loadExtras = async () => { throw new Error('Zerodha MCP HTTP 502'); };
  await radar.load();
  assert.equal(radar.history.get(symbol)?.bars.length, 1);
  assert.match(radar.error, /502/);
});

test('no quotes after hours: saved closing prices show, never enter a session, and real quotes replace them', async t => {
  const { svc } = await app(t);
  const at = s => Date.parse(`2026-12-${s}+05:30`);
  const bar = (time, c) => [at(time) / 1000, c, c, c, c, 5];
  fs.mkdirSync(svc.radar.historyDir, { recursive: true });
  fs.writeFileSync(svc.radar.historyFile('TCS'), JSON.stringify({ to: '2026-12-24', bars: [bar('23T15:25:00', 100), bar('24T15:25:00', 109)] }));
  svc.livePaths.candles = () => [bar('24T15:29:00', 110)];
  const tcs = { symbol: 'TCS', listSrc: 'BROKER' };
  const gone = { symbol: 'NOFILE', listSrc: 'BROKER' };
  svc.state.stocksBySymbol = new Map([['TCS', tcs], ['NOFILE', gone]]);
  const closed = at('27T12:00:00');
  svc.applySavedPrices([tcs, gone], closed);
  assert.deepEqual([tcs.ltp, tcs.prev, tcs.chg_pct, tcs.savedPrice], [110, 100, 10, true]);
  assert.equal(gone.ltp, undefined, 'nothing saved: no price is made up');
  svc.applySavedPrices([tcs], at('28T09:16:00'));
  assert.equal(tcs.ltp, undefined, 'a saved price is gone once the market opens');
  svc.applySavedPrices([tcs], closed);
  svc.mergeUpstoxTicks({ TCS: { ltp: 111, prev: 100 } });
  assert.deepEqual([tcs.ltp, tcs.savedPrice], [111, undefined]);
  svc.applySavedPrices([tcs], at('28T09:16:00'));
  assert.equal(tcs.ltp, 111, 'a real quote stays');
});
