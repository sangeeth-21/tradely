'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { TredyeFlowService } = require('../src/service/flow-service');
const { createDashboardServer } = require('../src/server/server');
const { Ftt, SKILLS } = require('../src/ftt');
const { Feed } = require('../src/ftt/feed');
const { KEYS, WARM_UP, guess, combine } = require('../src/ftt/rules');
const results = require('../src/ftt/results.json');

const T0 = Date.parse('2026-12-27T11:00:00+05:30'); // a Sunday: crypto never closes
/** A pretend Binance: each minute's close comes from x.path(minute), and prices from x.ltp. */
function rig(t, { answer = { call: 'UP', confidence: 90, reason: 'Leans up', against: 'A fall' } } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ob-ftt-'));
  const x = { time: T0 + 2000, ltp: 100, asked: [], calls: 0, path: m => 100 + Math.sin(m / 3) };
  const svc = new TredyeFlowService({ zerodhaOnly: true, dbPath: path.join(dir, 'flow.db'), envPath: path.join(dir, 'none.env'), zerodhaMcp: { accessToken: '', mcpUrl: 'http://127.0.0.1:9/mcp', tokenFile: path.join(dir, 't.json'), instrumentsFile: path.join(dir, 'i.json') } });
  svc.now = () => x.time;
  const get = async url => {
    x.calls++;
    if (x.down) throw new Error('Binance answered HTTP 503');
    if (url.includes('ticker')) return ['BTCUSDT', 'ETHUSDT'].map(symbol => ({ symbol, price: String(x.ltp) }));
    const n = Number(/limit=(\d+)/.exec(url)[1]);
    const last = Math.floor(x.time / 60000);
    return Array.from({ length: n }, (_, i) => {
      const m = last - n + 1 + i;
      const [o, c] = [x.path(m - 1 - T0 / 60000), x.path(m - T0 / 60000)];
      return [m * 60000, `${o}`, `${Math.max(o, c) + 0.1}`, `${Math.min(o, c) - 0.1}`, `${c}`];
    });
  };
  const ftt = new Ftt(svc, { feed: new Feed({ now: () => x.time, get }), ask: async q => { x.asked.push(q); return { output: answer }; } });
  x.go = async ms => { x.time += ms; await ftt.tick(); };
  t.after(() => { svc.stop(); fs.rmSync(dir, { recursive: true, force: true }); });
  return Object.assign(x, { svc, ftt });
}

test('FTT rules: only finished candles count, and the signal is the RSI turn', () => {
  const list = step => { let c = 100; return Array.from({ length: 120 }, (_, i) => { const o = c; c += step(i); return { t: i * 60, o, h: Math.max(o, c) + 0.1, l: Math.min(o, c) - 0.1, c }; }); };
  assert.equal(guess(list(() => 0).slice(0, WARM_UP - 1), 5), null);
  const up = guess(list(() => 0.3), 5);
  assert.deepEqual(Object.keys(up.votes), KEYS);
  assert.deepEqual([up.votes.trend, up.votes.rsi, up.dir], [1, -1, -1]);
  assert.equal(guess(list(() => -0.3), 5).dir, 1);
  assert.equal(guess(list(i => (i % 2 ? 0.3 : -0.3)), 5).dir, 0);
  const v = Object.fromEntries(KEYS.map(k => [k, 0]));
  assert.deepEqual([combine({ ...v, trend: 1 }), combine({ ...v, trend: 1, adx: 1 })], [0, 1]);
});

test('FTT past test: what the page and the skills say about it is true', () => {
  const [strong, btc, eth] = results.signal;
  assert.deepEqual([strong.tier, btc.coin, eth.coin], ['strong', 'BTC', 'ETH']);
  assert.ok(strong.right > 58 && strong.right < 61 && strong.guesses > 300);
  assert.ok(btc.right < results.break_even && eth.right > results.break_even && eth.right < strong.right);
  for (const r of results.rows) if (!['rsi', 'rsi_ema'].includes(r.rule)) assert.ok(r.right < results.break_even, r.rule);
  const skill = fs.readFileSync(path.join(__dirname, '../.claude/skills/ftt-rules/SKILL.md'), 'utf8');
  for (const v of [strong.right, btc.right, eth.right]) assert.ok(skill.includes(`| ${v}% |`), String(v));
});

test('FTT feed: loads once, then only the new minute, starts again after a hole, and reads prices only while somebody looks', async t => {
  const x = rig(t);
  await x.go(0);
  assert.equal(x.ftt.feed.candles.BTC.length, 400);
  assert.equal(x.calls, 2);
  await x.go(1000);
  assert.equal(x.calls, 2, 'nothing new to ask in the same minute');
  await x.go(60000);
  assert.equal(x.calls, 4);
  assert.equal(x.ftt.feed.finished('BTC').at(-1).t, T0 / 1000);
  x.ftt.view();
  await x.go(3000);
  assert.equal(x.ftt.price('ETH'), 100);
  x.down = true;
  await x.go(20000);
  assert.match(x.ftt.view().error, /503/);
  assert.equal(x.ftt.price('BTC'), null, 'an old price is not shown as live');
  x.down = false;
  await x.go(500 * 60000);
  const list = x.ftt.feed.candles.BTC;
  assert.ok(list.length === 400 && list.every((c, i) => !i || c.t - list[i - 1].t === 60));
});

test('FTT scale: a close just past each price gives exactly that signal', () => {
  const walk = f => { let c = 100; return Array.from({ length: 120 }, (_, i) => { const o = c; c += f(i); return { t: i * 60, o, h: Math.max(o, c) + 0.1, l: Math.min(o, c) - 0.1, c }; }); };
  for (const list of [walk(i => Math.sin(i / 3)), walk(() => -0.3), walk(() => 0.3)]) {
    const { up, down } = guess(list, 5).levels;
    const after = c => guess([...list, { t: 7200, o: c, h: c, l: c, c }], 5).dir;
    assert.ok(up < down);
    assert.deepEqual([after(up - 0.001), after(up + 0.001), after(down - 0.001), after(down + 0.001)], [1, 0, 0, -1]);
  }
});

const fall = by => m => (m < -20 ? 100 + Math.sin(m / 3) : 100 - (m + 20) * by); // a steady fall in the last 20 minutes

test('FTT predictions: buy time, end time and confidence, one at a time, scored at the end, none when too late', async t => {
  const x = rig(t);
  x.path = fall(0.5);
  x.ltp = 90;
  await x.go(0);
  const btc = () => x.ftt.view().coins[0];
  const g = btc().call;
  assert.deepEqual([g.dir, g.at, g.due, g.entry, g.minutes, g.tier], [1, T0, T0 + 300000, 90, 5, 'normal'], 'at the live price');
  assert.equal(g.confidence, results.signal[1].right);
  for (let i = 0; i < 4; i++) await x.go(60000);
  assert.equal(x.ftt.log().list.length, 2, 'one for each coin while they run');
  x.ltp = 91;
  await x.go(60000);
  const l = x.ftt.log();
  assert.deepEqual([l.list.length, l.list[3].result, l.list[3].exit, l.today.won, l.all.right], [4, 'WIN', 91, 2, 100]);
  assert.equal(btc().call.at, T0 + 300000, 'the next one follows');
  x.down = true;
  await x.go(400000);
  assert.equal(x.ftt.log().list[0].result, null, 'waits for a price');
  x.down = false;
  await x.go(3000);
  assert.deepEqual([x.ftt.log().list[0].result, x.ftt.log().list[0].exit], ['LOSS', x.path(9)], 'after an outage the candle decides');
  const y = rig(t);
  y.path = x.path;
  await y.go(30000);
  assert.equal(y.ftt.log().list.length, 0, '30 seconds into the minute');
});

test('FTT strong prediction: after an extreme fall, and it may start while a normal one runs', async t => {
  const x = rig(t);
  x.path = m => { const slow = m < -60 ? 0 : (m + 60) * 0.12; return 100 + Math.sin(m) * 0.2 - slow - (m > 1 ? (m - 1) * 6 : 0); };
  await x.go(0);
  for (let i = 0; i < 6; i++) await x.go(60000);
  const list = x.ftt.log().list.filter(g => g.symbol === 'BTC');
  const s = list.find(g => g.tier === 'strong');
  assert.ok(s, JSON.stringify(list));
  assert.deepEqual([s.dir, s.confidence, x.ftt.view().coins[0].call.id], [1, results.signal[0].right, s.id]);
});

test('FTT log: older entries come in pages, and earlier 1 and 15-minute rows stay out', t => {
  const x = rig(t);
  const row = (i, minutes = 5) => x.ftt.add({ at: T0 + i, source: 'signal', symbol: 'BTC', minutes, dir: 1, entry: 100, due: T0 + 1 + i, exit: 101, result: 'WIN' });
  for (let i = 0; i < 40; i++) row(i);
  row(50, 1);
  row(51, 15);
  const a = x.ftt.log();
  const b = x.ftt.log(a.list.at(-1).id);
  assert.deepEqual([a.list.length, a.more, b.list.length, b.more, a.all.won], [30, true, 10, false, 40]);
  assert.equal(new Set([...a.list, ...b.list].map(g => g.id)).size, 40);
});

test('FTT Claude: gets the four skills and numbers only, its confidence is capped, and each answer is scored', async t => {
  const x = rig(t);
  await assert.rejects(x.ftt.consult({ symbol: 'ETH' }), /No fresh price/);
  await assert.rejects(x.ftt.consult({ symbol: 'NIFTY' }), e => e.status === 400);
  x.ftt.view();
  await x.go(0);
  const c = (await x.ftt.consult({ symbol: 'ETH' })).coins[1];
  assert.deepEqual([c.claude.dir, c.claude.confidence, c.asking], [1, 61, false]);
  const [q] = x.asked;
  assert.equal(SKILLS.length, 4);
  for (const s of SKILLS) assert.ok(q.system.includes(`<skill name="${s}">`), s);
  assert.ok(!/token|api_key|secret|wallet/i.test(JSON.stringify(q.input)));
  x.ltp = 99;
  await x.go(301000);
  assert.equal(x.ftt.view().coins[1].claude.result, 'LOSS');
  assert.equal(x.ftt.log().list.filter(g => g.symbol === 'ETH' && g.entry === 100 && g.due === T0 + 302000).length, 0, 'not mixed into the log');
});

test('FTT stays apart: no broker, no platform, no Tradely parts, and its skills are not offered to the trader', async t => {
  const x = rig(t);
  const code = fs.readdirSync(path.join(__dirname, '../src/ftt')).filter(f => f.endsWith('.js')).map(f => fs.readFileSync(path.join(__dirname, '../src/ftt', f), 'utf8')).join('\n');
  assert.ok(!/ordersTool|broker\.|buyOne|sellOne|\.enter\(|getBrokerClient|kite|binomo|olymp/i.test(code));
  assert.ok(x.svc.agent.skills.catalog().every(s => !s.name.startsWith('ftt')));
  x.svc.ftt = x.ftt;
  const { server } = createDashboardServer(x.svc);
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  for (const p of ['/FTT', '/ftt', '/FTT/']) {
    const res = await fetch(base + p);
    assert.equal(res.status, 200, p);
    assert.ok(!/Tradely|nav-rail|chat\.js|rail-alerts|splash|radar\.js/.test(await res.text()), p);
  }
  assert.ok((await (await fetch(`${base}/nav-rail.js`)).text()).includes("'/FTT'"), 'Tradely links to it');
  assert.equal((await fetch(`${base}/app/ftt`, { redirect: 'manual' })).headers.get('location'), '/FTT');
  await x.go(0);
  for (const p of ['/static/site/ftt.css', '/static/site/ftt.svg', '/api/ftt/now', '/api/ftt/log', '/api/ftt/log?before=5']) assert.equal((await fetch(base + p)).status, 200, p);
  const post = (body, headers = {}) => fetch(`${base}/api/ftt/claude`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });
  assert.equal((await post({ symbol: 'NIFTY' })).status, 400);
  assert.equal((await post({ symbol: 'BTC' }, { Origin: 'https://evil.example' })).status, 403);
});
