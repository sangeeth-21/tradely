'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { TredyeFlowService } = require('../src/service/flow-service');
const { createDashboardServer } = require('../src/server/server');
const { Ftt, WATCHED, SKILLS } = require('../src/ftt');
const { KEYS, MINUTES, WARM_UP, BREAK_EVEN, guess, combine } = require('../src/ftt/rules');
const results = require('../src/ftt/results.json');

const at = s => Date.parse(`2026-12-24T${s}:00+05:30`);
/** 5-minute candles that end at `end`; the price walks by step(i). */
const candles = (end, n, step) => {
  let c = 100;
  return Array.from({ length: n }, (_, i) => {
    const o = c;
    c = Math.round((c + step(i)) * 100) / 100;
    return { t: end / 1000 - (n - i) * 300, o, h: Math.max(o, c) + 0.1, l: Math.min(o, c) - 0.1, c, v: 100 };
  });
};

function rig(t, { answer = { call: 'UP', confidence: 90, reason: 'Leans up', against: 'A fall' } } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ob-ftt-'));
  const x = { time: at('11:00'), ltp: 100, asked: [] };
  const svc = new TredyeFlowService({ zerodhaOnly: true, dbPath: path.join(dir, 'flow.db'), envPath: path.join(dir, 'none.env'), zerodhaMcp: { accessToken: '', mcpUrl: 'http://127.0.0.1:9/mcp', tokenFile: path.join(dir, 't.json'), instrumentsFile: path.join(dir, 'i.json') } });
  svc.now = () => x.time;
  const { radar } = svc;
  Object.defineProperty(radar, 'sample', { get: () => Boolean(x.sample) });
  radar.price = s => (x.noPrice ? null : { ltp: s === 'TCS' ? x.ltp : 50, at: x.time });
  x.set = (symbol, kind = 'stock', end = x.time) => radar.inputs.set(symbol, { symbol, name: symbol, kind, candles: candles(end, 80, i => Math.sin(i / 3)) });
  radar.inputs = new Map();
  x.set('TCS');
  const ftt = new Ftt(svc, { ask: async q => { x.asked.push(q); return { output: answer }; } });
  t.after(() => { svc.stop(); fs.rmSync(dir, { recursive: true, force: true }); });
  return Object.assign(x, { svc, ftt, radar });
}

test('FTT rules: enough candles, only the past counts, and the vote needs a lead of two', () => {
  const list = candles(at('11:00'), 120, i => Math.sin(i / 4));
  assert.equal(guess(list.slice(0, WARM_UP - 1), 5), null);
  const g = guess(list, 15);
  assert.deepEqual(Object.keys(g.votes), KEYS);
  assert.ok(Object.values(g.votes).every(v => [-1, 0, 1].includes(v)) && g.up > 0 && g.up < 100);
  assert.equal(g.dir, g.votes.model);
  const up = guess(candles(at('11:00'), 120, () => 0.3), 5).votes;
  assert.deepEqual([up.trend, up.adx, up.ichimoku, up.rsi], [1, 1, 1, -1]);
  const v = Object.fromEntries(KEYS.map(k => [k, 0]));
  assert.deepEqual([combine({ ...v, trend: 1 }), combine({ ...v, trend: 1, adx: 1 }), combine({ ...v, trend: -1, adx: -1, rsi: 1 })], [0, 1, 0]);
});

test('FTT past test: every rule is there, and the page’s claim that none passes break-even is true', () => {
  for (const rule of [...KEYS, 'together', 'coin']) for (const m of MINUTES) assert.ok(results.rows.some(r => r.rule === rule && r.minutes === m), `${rule} ${m}`);
  assert.equal(results.break_even, BREAK_EVEN);
  for (const r of results.rows) assert.ok(r.right === null || r.right < BREAK_EVEN, `${r.rule} ${r.minutes}: ${r.right}`);
});

test('FTT practice: a guess is scored at its end, and points follow the payout', t => {
  const x = rig(t);
  for (const bad of [{}, { symbol: 'NOPE', minutes: 5, dir: 1 }, { symbol: 'TCS', minutes: 1, dir: 1 }, { symbol: 'TCS', minutes: 5, dir: 2 }, { symbol: 'TCS', minutes: '5', dir: 1 }]) assert.throws(() => x.ftt.play(bad), e => e.status === 400);
  x.ftt.play({ symbol: 'TCS', minutes: 5, dir: 1 });
  assert.equal(x.ftt.play({ symbol: 'TCS', minutes: 5, dir: -1 }).points, 9800);
  x.time += 299000;
  x.ltp = 101;
  x.ftt.tick();
  assert.equal(x.ftt.mine().open.length, 2, 'not over yet');
  x.time += 2000;
  x.ftt.tick();
  const m = x.ftt.mine('TCS');
  assert.deepEqual([m.won, m.lost, m.points, m.price, m.open.length], [1, 1, 9985, 101, 0]);
  x.ftt.play({ symbol: 'TCS', minutes: 5, dir: 1 });
  x.time += 300000;
  x.ftt.tick();
  assert.equal(x.ftt.mine().tied, 1);
  x.ftt.play({ symbol: 'TCS', minutes: 5, dir: 1 });
  x.noPrice = true;
  x.time += 300000 + 181000;
  x.ftt.tick();
  assert.deepEqual([x.ftt.mine().recent[0].result, x.ftt.mine().points], ['VOID', 9985]);
});

test('FTT practice: closed market, sample prices, stale prices and too many guesses are refused with the reason', t => {
  const x = rig(t);
  const go = minutes => () => x.ftt.play({ symbol: 'TCS', minutes, dir: 1 });
  x.time = at('15:20');
  assert.throws(go(15), /closes before 15/);
  assert.doesNotThrow(go(5));
  x.time = at('16:00');
  assert.throws(go(5), /NSE is closed/);
  x.set('GOLD', 'commodity');
  assert.doesNotThrow(() => x.ftt.play({ symbol: 'GOLD', minutes: 5, dir: 1 }));
  x.time = at('11:00');
  x.radar.price = () => ({ ltp: 100, at: x.time - 100000 });
  assert.throws(go(5), /No fresh price/);
  x.radar.price = () => ({ ltp: 100, at: x.time });
  x.sample = true;
  assert.throws(go(5), /sample/);
  x.sample = false;
  for (let i = 0; i < 3; i++) go(5)();
  assert.throws(go(5), /Up to 5/);
});

test('FTT live record: one guess per finished candle and time, scored candle against candle', t => {
  const x = rig(t);
  x.radar.inputs.set('TCS', { ...x.radar.inputs.get('TCS') });
  assert.ok(WATCHED.includes('TCS'));
  x.radar.scanAt = x.time - 5000;
  x.time += 20000;
  x.ftt.tick();
  assert.equal(x.ftt.all('SELECT * FROM ftt_guesses').length, 0, 'the scan has not seen the candle end');
  x.radar.scanAt = x.time;
  x.ftt.tick();
  x.ftt.recorded = null; // a restart
  x.ftt.tick();
  const rows = x.ftt.all('SELECT * FROM ftt_guesses');
  assert.deepEqual(rows.map(r => r.minutes), MINUTES);
  const last = x.radar.inputs.get('TCS').candles.at(-1);
  assert.equal(rows[0].entry, last.c);
  x.radar.inputs.get('TCS').candles.push({ t: last.t + 300, o: last.c, h: last.c + 2, l: last.c, c: last.c + 2, v: 1 });
  x.time += 300000;
  x.radar.scanAt = x.time;
  x.ftt.settle();
  assert.equal(x.ftt.all('SELECT * FROM ftt_guesses WHERE id = ?', rows[0].id)[0].exit, last.c + 2);
  const votes = JSON.parse(rows[0].votes);
  const live = x.ftt.about().live;
  for (const k of KEYS) assert.equal(live[`${k}|5`]?.right, votes[k] ? (votes[k] > 0 ? 100 : 0) : undefined, k);
});

test('FTT Claude: gets the skills and numbers only, its confidence is capped, and each answer is scored', async t => {
  const x = rig(t);
  const v = await x.ftt.consult({ symbol: 'TCS', minutes: 5 });
  assert.deepEqual([v.claude.dir, v.claude.confidence, v.asking], [1, 58, true]);
  assert.equal(x.ftt.view('TCS', 5).asking, false);
  const [q] = x.asked;
  for (const s of SKILLS) assert.ok(q.system.includes(`<skill name="${s}">`), s);
  assert.ok(!/token|api_key|secret|wallet/i.test(JSON.stringify(q.input)));
  x.ltp = 99;
  x.time += 301000;
  x.ftt.tick();
  assert.equal(x.ftt.view('TCS', 5).claude.result, 'LOSS');
  assert.equal(x.ftt.about().live['claude|all'].right, 0);
  x.time = at('16:00');
  await assert.rejects(x.ftt.consult({ symbol: 'TCS', minutes: 5 }), /closed/);
  assert.equal(x.asked.length, 1, 'no question when the market is closed');
});

test('FTT stays apart from real trading: no broker, no orders, and its skills are not offered to the trader', t => {
  const x = rig(t);
  const code = fs.readdirSync(path.join(__dirname, '../src/ftt')).filter(f => f.endsWith('.js')).map(f => fs.readFileSync(path.join(__dirname, '../src/ftt', f), 'utf8')).join('\n');
  assert.ok(!/ordersTool|broker\.|buyOne|sellOne|\.enter\(|getBrokerClient|kite/i.test(code));
  assert.ok(x.svc.agent.skills.catalog().every(s => !s.name.startsWith('ftt')));
});

test('FTT page and routes', async t => {
  const x = rig(t);
  x.svc.ftt = x.ftt;
  const { server } = createDashboardServer(x.svc);
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  for (const p of ['/FTT', '/ftt', '/FTT/']) assert.equal((await fetch(base + p)).status, 200, p);
  assert.equal((await fetch(`${base}/app/ftt`, { redirect: 'manual' })).headers.get('location'), '/FTT');
  assert.equal((await fetch(`${base}/static/site/ftt.css`)).status, 200);
  for (const p of ['about', 'view/TCS?m=5', 'mine?s=TCS']) assert.equal((await fetch(`${base}/api/ftt/${p}`)).status, 200, p);
  assert.equal((await fetch(`${base}/api/ftt/view/NOPE`)).status, 404);
  const post = (body, headers = {}) => fetch(`${base}/api/ftt/guess`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });
  assert.equal((await post({ symbol: 'TCS', minutes: 5, dir: 1 })).status, 200);
  assert.equal((await post({ symbol: 'TCS', minutes: 5, dir: 9 })).status, 400);
  assert.equal((await post({ symbol: 'TCS', minutes: 5, dir: 1 }, { Origin: 'https://evil.example' })).status, 403);
});
