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
    const n = Number(/limit=(\d+)/.exec(url)[1]);
    const last = Math.floor(x.time / 60000);
    return Array.from({ length: n }, (_, i) => {
      const m = last - n + 1 + i;
      const [o, c] = [x.path(m - 1 - T0 / 60000), m === last ? x.ltp : x.path(m - T0 / 60000)]; // the last one is still forming
      return [m * 60000, `${o}`, `${Math.max(o, c) + 0.1}`, `${Math.min(o, c) - 0.1}`, `${c}`];
    });
  };
  const ftt = new Ftt(svc, { feed: new Feed({ now: () => x.time, get }), ask: async q => { x.asked.push(q); return { output: answer }; } });
  x.go = async ms => { x.time += ms; await ftt.tick(); };
  t.after(() => { svc.stop(); fs.rmSync(dir, { recursive: true, force: true }); });
  return Object.assign(x, { svc, ftt });
}

test('FTT rules: only finished candles count, and the signal is the turn after an extreme move', () => {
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
  const { right, first, guesses } = results.signal;
  assert.ok(right > results.break_even && first > results.break_even && right < 56 && guesses > 1000);
  for (const r of results.rows) assert.ok(r.right < results.break_even, r.rule);
  const skill = fs.readFileSync(path.join(__dirname, '../.claude/skills/ftt-rules/SKILL.md'), 'utf8');
  for (const v of [right, ...['rsi', 'model', 'bollinger', 'together'].map(k => results.rows.find(r => r.rule === k).right)]) assert.ok(skill.includes(`| ${v}% |`), String(v));
});

test('FTT feed: loads once, then only the new minute, starts again after a hole, and reads every 2 seconds only while somebody looks', async t => {
  const x = rig(t);
  await x.go(0);
  assert.equal(x.ftt.feed.candles.length, 400);
  await x.go(3000);
  assert.equal(x.calls, 1, 'nothing new to ask in the same minute');
  await x.go(57500);
  assert.equal(x.calls, 2);
  assert.equal(x.ftt.feed.finished().at(-1).t, T0 / 1000);
  x.ftt.view();
  x.ltp = 101;
  await x.go(2000);
  assert.deepEqual([x.calls, x.ftt.price(), x.ftt.view().candles.length, x.ftt.view().candles.at(-1)[4]], [3, 101, 45, 101], 'the forming candle moves with the price');
  x.down = true;
  await x.go(20000);
  assert.match(x.ftt.view().error, /503/);
  assert.equal(x.ftt.price(), null, 'an old price is not shown as live');
  x.down = false;
  await x.go(500 * 60000);
  const list = x.ftt.feed.candles;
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

test('FTT bot: one trade at a time, bought at the live price, scored at its end, none when too late', async t => {
  const x = rig(t);
  x.path = fall(0.5);
  x.ltp = 90;
  await x.go(0);
  const g = x.ftt.view().call;
  assert.deepEqual([g.dir, g.at, g.due, g.entry, g.confidence], [1, T0, T0 + 300000, 90, results.signal.right]);
  for (let i = 0; i < 4; i++) await x.go(60000);
  assert.equal(x.ftt.log().list.length, 1, 'the signal goes on, but one trade is running');
  await x.go(60000);
  const l = x.ftt.log();
  assert.deepEqual([l.list.length, l.list[1].result, l.list[1].exit, l.today.lost, l.all.right], [2, 'LOSS', x.path(4), 1, 0], 'the close of its last minute');
  assert.equal(x.ftt.view().call.at, T0 + 300000, 'the next one starts after it');
  x.down = true;
  await x.go(400000);
  assert.equal(x.ftt.log().list[0].result, null, 'waits for prices');
  x.down = false;
  await x.go(3000);
  assert.equal(x.ftt.log().list.at(-2).exit, x.path(9), 'after an outage the same candle decides');
  const y = rig(t);
  y.path = x.path;
  await y.go(30000);
  assert.equal(y.ftt.log().list.length, 0, '30 seconds into the minute');
});

test('FTT log: older entries come in pages, and rows of other lengths and coins stay out', t => {
  const x = rig(t);
  const row = (i, minutes = 5, symbol = 'BTC') => x.ftt.add({ at: T0 + i, source: 'signal', symbol, minutes, dir: 1, entry: 100, due: T0 + 1 + i, exit: 101, result: 'WIN' });
  for (let i = 0; i < 40; i++) row(i);
  row(50, 1);
  row(51, 15);
  row(52, 5, 'ETH');
  const a = x.ftt.log();
  const b = x.ftt.log(a.list.at(-1).id);
  assert.deepEqual([a.list.length, a.more, b.list.length, b.more, a.all.won], [30, true, 10, false, 40]);
  assert.equal(new Set([...a.list, ...b.list].map(g => g.id)).size, 40);
});

test('FTT Claude: gets the four skills and numbers only, its confidence is capped, and each answer is scored', async t => {
  const x = rig(t);
  await assert.rejects(x.ftt.consult(), /No fresh price/);
  await x.go(0);
  const v = await x.ftt.consult();
  assert.deepEqual([v.claude.dir, v.claude.confidence, v.asking, v.claude.due], [1, 56, false, T0 + 360000]);
  const [q] = x.asked;
  assert.equal(SKILLS.length, 4);
  for (const s of SKILLS) assert.ok(q.system.includes(`<skill name="${s}">`), s);
  assert.ok(!/token|api_key|secret|wallet/i.test(JSON.stringify(q.input)));
  x.path = () => 99;
  await x.go(361000);
  assert.equal(x.ftt.view().claude.result, 'LOSS');
  assert.equal(x.ftt.log().list.filter(g => g.due === T0 + 360000).length, 0, 'not mixed into the log');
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
  assert.equal((await post({}, { Origin: 'https://evil.example' })).status, 403);
});
