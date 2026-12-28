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
const { KEYS, MINUTES, WARM_UP, guess, combine } = require('../src/ftt/rules');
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
  const row = (rule, m) => results.rows.find(r => r.rule === rule && r.minutes === m).right;
  const coin = (c, m) => results.signal.find(r => r.coin === c && r.minutes === m).right;
  for (const m of [5, 15]) for (const k of [...KEYS, 'together', 'coin']) if (!['rsi', 'rsi_ema'].includes(k)) assert.ok(row(k, m) < results.break_even && row('rsi', m) > results.break_even, `${k} ${m}`);
  assert.ok(row('rsi', 1) < results.break_even && coin('BTC', 1) < results.break_even);
  for (const m of MINUTES) assert.ok(coin('BTC', m) < 55.6);
  const skill = fs.readFileSync(path.join(__dirname, '../.claude/skills/ftt-rules/SKILL.md'), 'utf8');
  assert.ok(skill.includes(`ETH ${MINUTES.map(m => coin('ETH', m).toFixed(1)).join(' / ')}%, BTC ${MINUTES.map(m => coin('BTC', m).toFixed(1)).join(' / ')}%`));
  assert.ok(skill.includes(`| ${MINUTES.map(m => row('rsi', m).toFixed(1)).join(' / ')}% |`));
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
  x.ftt.view('BTC', 5);
  await x.go(3000);
  assert.equal(x.ftt.price('ETH').ltp, 100);
  x.down = true;
  await x.go(20000);
  assert.match(x.ftt.mine('BTC').error, /503/);
  assert.equal(x.ftt.price('BTC'), null, 'an old price is not shown as live');
  x.down = false;
  await x.go(500 * 60000);
  const list = x.ftt.feed.candles.BTC;
  assert.ok(list.length === 400 && list.every((c, i) => !i || c.t - list[i - 1].t === 60));
});

test('FTT signals: buy time and end time, one at a time, scored on the closing price, none when too late', async t => {
  const x = rig(t);
  x.path = m => (m < -20 ? 100 + Math.sin(m / 3) : 100 - (m + 20) * 0.5); // a fast fall
  await x.go(0);
  const s = x.ftt.mine('BTC', 5).signals;
  assert.equal(s.length, 1);
  assert.deepEqual([s[0].dir, s[0].at, s[0].due, s[0].entry], [1, T0, T0 + 300000, x.path(-1)]);
  for (let i = 0; i < 4; i++) await x.go(60000);
  assert.equal(x.ftt.mine('BTC', 5).signals.length, 1, 'the first is still running');
  assert.deepEqual([x.ftt.mine('ETH', 5).calls.BTC.dir, x.ftt.mine('ETH', 5).calls.BTC.due], [1, T0 + 300000]);
  await x.go(60000);
  const later = x.ftt.mine('BTC', 5).signals;
  assert.deepEqual([later.length, later[1].result, later[1].exit, later[0].at], [2, 'LOSS', x.path(4), T0 + 300000]);
  assert.equal(x.ftt.about().live['signal|BTC|5'].right, 0);
  const y = rig(t);
  y.path = x.path;
  await y.go(30000);
  assert.equal(y.ftt.mine('BTC', 5).signals.length, 0, '30 seconds into the minute');
});

test('FTT practice: guesses are scored at their end, wrong input and too many are refused', async t => {
  const x = rig(t);
  const go = (dir, minutes = 5, symbol = 'BTC') => x.ftt.play({ symbol, minutes, dir });
  assert.throws(() => go(1), /No fresh price/);
  x.ftt.view('BTC', 5);
  await x.go(0);
  for (const bad of [[1, 5, 'NIFTY'], [1, 30], [2], ['1'], [1, '5']]) assert.throws(() => go(...bad), e => e.status === 400);
  go(1);
  assert.equal(go(-1).points, 9800);
  await x.go(299000);
  assert.equal(x.ftt.mine('BTC').open.length, 2, 'not over yet');
  x.ltp = 101;
  await x.go(2000);
  let m = x.ftt.mine('BTC');
  assert.deepEqual([m.won, m.lost, m.points, m.open.length], [1, 1, 9985, 0]);
  go(1);
  x.down = true;
  await x.go(300000 + 181000);
  m = x.ftt.mine('BTC');
  assert.deepEqual([m.recent[0].result, m.points], ['VOID', 9985]);
  x.down = false;
  x.ftt.view('BTC', 5);
  await x.go(3000);
  for (let i = 0; i < 5; i++) go(1);
  assert.throws(() => go(1), /Up to 5/);
});

test('FTT Claude: gets the four skills and numbers only, its confidence is capped, and each answer is scored', async t => {
  const x = rig(t);
  x.ftt.view('ETH', 5);
  await x.go(0);
  const v = await x.ftt.consult({ symbol: 'ETH', minutes: 5 });
  assert.deepEqual([v.claude.dir, v.claude.confidence, v.asking], [1, 58, false]);
  const [q] = x.asked;
  assert.equal(SKILLS.length, 4);
  for (const s of SKILLS) assert.ok(q.system.includes(`<skill name="${s}">`), s);
  assert.ok(!/token|api_key|secret|wallet/i.test(JSON.stringify(q.input)));
  x.ltp = 99;
  await x.go(301000);
  assert.equal(x.ftt.view('ETH', 5).claude.result, 'LOSS');
  assert.equal(x.ftt.about().live['claude|all'].right, 0);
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
  assert.ok((await (await fetch(`${base}/static/site/ftt.js`)).text()).includes('Switch to Tradely'), 'and back');
  assert.equal((await fetch(`${base}/app/ftt`, { redirect: 'manual' })).headers.get('location'), '/FTT');
  for (const p of ['/static/site/ftt.css', '/static/site/ftt.svg', '/api/ftt/about', '/api/ftt/view/BTC?m=5', '/api/ftt/mine?s=ETH&m=1', '/api/ftt/auto']) assert.equal((await fetch(base + p)).status, 200, p);
  assert.equal((await fetch(`${base}/api/ftt/view/NIFTY`)).status, 404);
  const post = (body, headers = {}) => fetch(`${base}/api/ftt/guess`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });
  await x.go(0);
  assert.equal((await post({ symbol: 'BTC', minutes: 5, dir: 1 })).status, 200);
  assert.equal((await post({ symbol: 'BTC', minutes: 5, dir: 9 })).status, 400);
  assert.equal((await post({ symbol: 'BTC', minutes: 5, dir: 1 }, { Origin: 'https://evil.example' })).status, 403);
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

test('FTT automatic practice: follows signals of its length at the live price, logs amount and result, and can be switched off', async t => {
  const x = rig(t);
  x.path = m => (m < -20 ? 100 + Math.sin(m / 3) : 100 - (m + 20) * 0.5);
  x.ltp = 90;
  await x.go(0);
  let a = x.ftt.trades();
  assert.deepEqual([a.on, a.list.length, a.balance], [true, 2, 9800], 'BTC and ETH, one each, only 5 minutes');
  assert.deepEqual([a.list[0].entry, a.list[0].amount, a.list[0].dir, a.list[0].due, a.list[0].at], [90, 100, 1, T0 + 300000, x.time]);
  x.ltp = 91;
  assert.throws(() => x.ftt.setAuto({ on: true, amount: 70, minutes: 5 }), e => e.status === 400);
  x.ftt.setAuto({ on: false, amount: 250, minutes: 5 });
  await x.go(300000);
  a = x.ftt.trades();
  assert.deepEqual([a.list.length, a.list[0].result, a.list[0].exit, a.list[0].net, a.today, a.balance, a.won], [2, 'WIN', 91, 85, 170, 10170, 2]);
  const again = new Ftt(x.svc, { feed: x.ftt.feed });
  assert.deepEqual([again.auto.on, again.auto.amount], [false, 250], 'kept after a restart');
  assert.equal(x.ftt.mine('BTC').points, 10000, 'the user\'s own points are separate');
});
