'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { TredyeFlowService } = require('../src/service/flow-service');
const { ZerodhaMcpClient } = require('../src/zerodha/mcp-client');
const { createDashboardServer } = require('../src/server/server');
const { marketDepth, pickTop, sectorFlow, marketLean } = require('../src/engine/home-summary');

function makeService(t, zerodhaMcp = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ob-site-'));
  const svc = new TredyeFlowService({
    zerodhaOnly: true,
    dbPath: path.join(dir, 'flow.db'),
    envPath: path.join(dir, 'none.env'),
    upstox: { tokenFile: path.join(dir, 'u.json'), instrumentsFile: path.join(dir, 'ui.json') },
    zerodhaMcp: { accessToken: '', mcpUrl: 'http://127.0.0.1:9/mcp', tokenFile: path.join(dir, 't.json'), instrumentsFile: path.join(dir, 'i.json'), ...zerodhaMcp },
  });
  t.after(() => {
    svc.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  svc.client.fetchOrderFlow = async () => assert.fail('Zerodha only: Tredye must not be called');
  return svc;
}

async function serve(t, svc) {
  const { server } = createDashboardServer(svc);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  return (url, method = 'GET', body) =>
    fetch(base + url, { method, headers: body ? { 'Content-Type': 'application/json' } : {}, body: body && JSON.stringify(body) });
}

const stock = (s, c, sec = 'BANK', extra = {}) => ({ s, c, sec, g: c >= 0 ? 'bull' : 'bear', ...extra });

test('home: depth counts are cumulative, picks skip events and cap a sector at two', () => {
  const list = [stock('A', 6), stock('B', 2.5), stock('C', 1), stock('D', 0), stock('E', 0.4, 'IT'), stock('X', -12), stock('Y', -3)];
  assert.deepEqual(marketDepth(list), { steps: [0, 1, 2, 3, 4, 5], bull: [5, 3, 2, 1, 1, 1], bear: [2, 2, 2, 2, 1, 1] });
  assert.deepEqual(pickTop(list.filter(s => s.g === 'bull')).map(s => s.s), ['A', 'B', 'E']);
  assert.deepEqual(pickTop(list.filter(s => s.g === 'bear')).map(s => s.s), ['Y']);
});

test('home: sector flow averages the real paths and ends at the last close', () => {
  const q = (o, c) => ({ iv: 3, t0: 555, o, c });
  const f = sectorFlow([stock('A', 1, 'IT', { q: q(0, Array(10).fill(100)) }), stock('B', 3, 'IT', { q: q(20, Array(10).fill(300)) }), stock('C', 1, 'AUTO')], 30);
  assert.deepEqual(f.mins, [0, 15, 30]);
  assert.deepEqual(f.series, [{ sec: 'IT', n: 2, v: [0.1, 2, 2] }]);
});

test('home: the market lean needs agreement, and waits for flow instead of guessing', () => {
  const down = Array.from({ length: 10 }, (_, i) => stock(`S${i}`, -1, 'IT', { flowCr: -5 }));
  assert.equal(marketLean(down, []).label, 'Bearish');
  const partial = down.map((s, i) => (i ? { ...s, flowCr: null } : s));
  assert.equal(marketLean(partial, []).votes[2].vote, null);
  assert.equal(marketLean([stock('A', 1), stock('B', -1)], []).label, 'Mixed');
  assert.equal(marketLean([], []), null);
});

test('every menu page and its data work; older broker routes are gone', async t => {
  const svc = makeService(t);
  await svc.runPollCycle();
  const req = await serve(t, svc);
  for (const url of ['/', '/app', '/app/orderblock', '/app/orderblock/terminal', '/static/site/orderblock.js', '/app/learning', '/app/community', '/app/feedback', '/app/settings', '/rail.css', '/nav-rail.js', '/static/site/site.css', '/static/site/common.js', '/static/site/home.js', '/static/site/learning.js', '/static/site/notes.js', '/static/settings/alerts-controller.js', '/static/settings/claude-controller.js', '/splash.js', '/rail-alerts.js']) {
    assert.equal((await req(url)).status, 200, url);
  }
  for (const url of ['/api/upstox/status', '/api/upstox/login', '/api/provider', '/app/journal', '/journal', '/api/journal', '/app/edge', '/edge', '/api/edge-report']) assert.equal((await req(url)).status, 404, url);
  const home = await (await req('/api/home')).json();
  assert.equal(home.source, 'SAMPLE', 'not signed in: the page can say this is sample data');
  assert.equal(home.broker.connected, false);
  assert.ok(home.top.bull.length > 0);

  const note = await (await req('/api/notes', 'POST', { kind: 'setup', text: 'Watching the zone', symbol: 'tcs' })).json();
  assert.equal((await (await req('/api/notes?kind=setup')).json()).notes[0].symbol, 'TCS');
  assert.equal((await (await req('/api/notes?kind=feedback')).json()).notes.length, 0);
  assert.equal((await req('/api/notes', 'POST', { kind: 'other', text: 'x' })).status, 400);
  assert.equal((await req(`/api/notes/${note.id}`, 'DELETE')).status, 200);
});

test('the live feed moves from the sample to the full list, and a rate-limited load resumes by itself', async t => {
  const svc = makeService(t);
  const z = svc.zerodhaMcp;
  const all = ['RELIANCE', 'TCS', 'INFY'];
  const streams = [];
  let calls = 0;
  z.isConnected = () => true;
  z.userProfile = { user_name: 'T' };
  z.ensureInstruments = async () => {};
  z.futuresBySymbol = new Map([...all, 'NIFTY'].map(s => [s, []]));
  z.instrumentBySymbol = new Map(all.map(s => [s, { sym: s, key: `NSE:${s}` }]));
  z.fetchQuotes = async syms => Object.fromEntries(syms.map(s => [s, { ltp: 100, prev: 99 }]));
  z.startWebSocket = async syms => {
    streams.push(syms);
    z.wsConnected = true;
    z.wsWantedSymbols = syms;
    return true;
  };
  z.wsConnected = true;
  z.wsWantedSymbols = ['SAMPLE1'];
  z.fetchSessionCandles = async () => {
    if (++calls === 2) throw Object.assign(new Error('rate limited'), { status: 429 });
    return [];
  };
  await svc.runPollCycle();
  assert.deepEqual([...streams[0]].sort(), [...all].sort());
  assert.equal(svc.state.universeNote, 'All 3 F&O stocks from Zerodha.');
  assert.equal(svc.state.lastError, null);
  assert.equal(z.streamCovers(all), true);
  while (svc.backfilling) await new Promise(r => setTimeout(r, 20));
  assert.equal(svc.tapeProgress().ready, 1);
  assert.ok(svc.backfillTimer, 'a retry is scheduled although no poll is coming');
  svc.seedRetryAt = 0;
  await svc.backfill(all);
  assert.deepEqual(svc.tapeProgress(), { ready: 3, total: 3 });
});

test('requests to the hosted Zerodha server are paced, quotes first, and slow down when refused', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ob-pace-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const order = [];
  let fail = false;
  const transport = {
    ensureInitialized: async () => {},
    callTool: async (_n, a) => {
      order.push([a.id, Date.now()]);
      if (fail) throw Object.assign(new Error('Zerodha MCP rate limited (HTTP 429)'), { status: 429, retryAfterSec: 30 });
      return {};
    },
  };
  const opts = { mcpUrl: 'https://mcp.kite.trade/mcp', accessToken: 'x', transport, tokenFile: path.join(dir, 't'), instrumentsFile: path.join(dir, 'i') };
  const c = new ZerodhaMcpClient(opts);
  assert.equal(c._requestGap(), 1000);
  c._adaptiveGapMs = 40;
  await Promise.all([c._callTool('m', { id: 'candle1' }), c._callTool('m', { id: 'candle2' }), c._callTool('m', { id: 'quote' }, { urgent: true })]);
  assert.equal(order.at(-1)[0], 'candle2', 'the quote did not wait behind the candles');
  for (let i = 1; i < order.length; i++) assert.ok(order[i][1] - order[i - 1][1] >= 35);
  fail = true;
  const warn = console.warn;
  console.warn = () => {};
  t.after(() => (console.warn = warn));
  await assert.rejects(c._callTool('m', { id: 'x' }), /429/);
  assert.equal(c._adaptiveGapMs, 64);
  const sent = order.length;
  await assert.rejects(c._callTool('m', { id: 'y' }), /backing off/);
  assert.equal(order.length, sent, 'nothing is sent while backing off');
  assert.equal(new ZerodhaMcpClient({ ...opts, mcpUrl: 'http://127.0.0.1:1/mcp' })._requestGap(), 0);
});
