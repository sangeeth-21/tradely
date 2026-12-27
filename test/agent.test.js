'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { TredyeFlowService } = require('../src/service/flow-service');
const { createDashboardServer } = require('../src/server/server');
const { assertReadOnly, McpTransportClient } = require('../src/zerodha/mcp-transport');
const { charges } = require('../src/agent/fees');
const { size, outcome, withMargins, DEFAULTS } = require('../src/agent/risk');
const { readQuote, fill, fillExit } = require('../src/agent/broker');
const { findSignals } = require('../src/agent/signals');
const Anthropic = require('@anthropic-ai/sdk');
const { askApi } = require('../src/agent/claude');
const { follow, replayAccount } = require('../src/agent/backtest');

const at = hhmm => Date.parse(`2026-12-24T${hhmm}:00+05:30`); // a Thursday session
const raw = (price, t, { qty = 5000, spread = 0.0004, ...more } = {}) => ({
  last_price: price, last_trade_time: new Date(t).toISOString(), lower_circuit_limit: price * 0.9, upper_circuit_limit: price * 1.1,
  depth: { buy: [{ price: price * (1 - spread / 2), quantity: qty }], sell: [{ price: price * (1 + spread / 2), quantity: qty }] }, ...more,
});
const setup = (more = {}) => ({
  id: 'TCS-breakout-1', symbol: 'TCS', name: 'TCS', sector: 'IT', kind: 'stock', strategy: 'breakout', version: 'v1', dir: 1, reference: 1000, entry: 1000, stop: 990, target: 1025, lot: 1, key: 'NSE:TCS', label: 'TCS',
  score: 80, change_pct: 1, rvol: 2, m15: 1, h1: 1, reasons: ['test'], ...more,
});

/** The real service with a fake clock, fake Zerodha prices and a fake Claude. */
function rig(t, { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ob-agent-')), live, keep = false } = {}) {
  const x = { dir, time: at('10:00'), price: 1000, quote: {}, asked: 0, connected: true, answer: { entry_id: 'TCS-breakout-1', confidence: 90, reason: 'Strong', exit_ids: [], market_view: 'Up' } };
  const svc = new TredyeFlowService({
    zerodhaOnly: true, dbPath: path.join(dir, 'flow.db'), envPath: path.join(dir, 'none.env'),
    upstox: { tokenFile: path.join(dir, 'u.json'), instrumentsFile: path.join(dir, 'ui.json') },
    zerodhaMcp: { accessToken: '', mcpUrl: 'http://127.0.0.1:9/mcp', tokenFile: path.join(dir, 't.json'), instrumentsFile: path.join(dir, 'i.json') },
    agent: {
      live, sleep: async () => x.onSleep?.(), account: async () => ({ ok: true, plan: 'max' }),
      ask: async q => {
        x.asked++;
        x.question = q;
        await x.onAsk?.();
        if (x.answer instanceof Error) throw x.answer;
        return { output: x.answer, tokens: 1, ms: 1 };
      },
    },
  });
  svc.now = () => x.time;
  const { agent, radar } = svc;
  const client = {
    isConnected: () => x.connected, fetchFunds: async () => ({ net: 1, cash: 1 }),
    fetchQuotesByKeys: async keys => {
      if (x.quote === null) throw new Error('timeout');
      return Object.fromEntries(keys.map(k => [k, raw(x.price, x.time, x.quote)]));
    },
  };
  Object.defineProperty(radar, 'client', { value: client });
  Object.defineProperty(radar, 'sample', { get: () => Boolean(x.sample) });
  agent.findTrades = async () => x.setups || [setup()];
  agent.settings = { ...agent.settings, enabled: true, exit_mode: 'plan' };
  Object.assign(x, { svc, agent, radar });
  x.step = async (hhmm, price = x.price) => {
    x.time = at(hhmm) + 20000;
    x.price = price;
    await agent.watch();
    await agent.think();
  };
  x.events = () => agent.store.all('SELECT * FROM agent_events ORDER BY id').map(e => `${e.type} ${e.text}`);
  t.after(() => {
    svc.stop();
    if (!keep) fs.rmSync(dir, { recursive: true, force: true });
  });
  return x;
}

test('charges match Zerodha’s calculator, as the base repository recorded them', () => {
  assert.deepEqual(charges('stock', 10000, 10100, '2026-12-24'), { brokerage: 6.03, stt: 3, exchange: 0.62, sebi: 0.02, stamp: 0, gst: 1.2, total: 10.87, schedule: '2026-04-01' });
  const o = charges('option', 6500, 7150, '2026-12-24');
  assert.deepEqual([o.brokerage, o.stt], [40, 11]);
});

test('size: the loss at the stop, charges and slippage included, never passes the budget; no leverage', () => {
  for (const [entry, stop] of [[100, 99], [1000, 985], [250, 251.5], [3500, 3450]]) {
    const t = { kind: 'stock', dir: entry > stop ? 1 : -1, entry, stop, target: entry + (entry - stop) * 2, lot: 1 };
    const { qty } = size(t, { equity: 10000, cash: 10000, cfg: DEFAULTS, day: '2026-12-24' });
    assert.ok(qty > 0 && qty * entry <= 10000);
    assert.ok(outcome('stock', t.dir, qty, entry, stop, t.target, '2026-12-24').loss <= 100);
  }
  const option = { kind: 'option', dir: 1, entry: 120, stop: 95, target: 180, lot: 65 };
  assert.equal(size(option, { equity: 10000, cash: 10000, cfg: DEFAULTS, day: '2026-12-24' }).qty, 0, 'one NIFTY lot risks far more than ₹100');
});

test('paper fills: walk the book, pay slippage, stay inside the limit, whole lots only', () => {
  const q = readQuote({ last_price: 100, depth: { buy: [{ price: 99.9, quantity: 10 }], sell: [{ price: 100, quantity: 30 }, { price: 100.05, quantity: 30 }, { price: 101, quantity: 500 }] } }, 1);
  assert.deepEqual(fill('stock', 'BUY', 100, q, 100.1), { filled: 60, price: 100.06 });
  assert.equal(fill('option', 'BUY', 100, q, 100.1, 50).filled, 50);
  assert.equal(fill('stock', 'BUY', 10, q, 99).filled, 0);
  const out = fillExit('stock', 'SELL', 100, q);
  assert.equal(out.filled, 100);
  assert.ok(out.price < 99.5, 'what the book cannot take is sold lower');
});

test('nothing in this app can send an order to Zerodha', async () => {
  for (const [name, args] of [['orders', { mode: 'place' }], ['orders', {}], ['gtt', { mode: 'delete' }], ['place_order', {}], ['modify_gtt_order', {}], ['cancel_order', {}], ['alerts', { mode: 'create' }], ['session', { mode: 'logout' }], ['mutual_funds', { mode: 'place_order' }]]) {
    assert.throws(() => assertReadOnly([name], args), /never sends orders/, `${name} ${args.mode}`);
  }
  for (const [name, args] of [['market', { mode: 'quote' }], ['portfolio', { mode: 'margins' }], ['get_quotes', {}], ['orders', { mode: 'list' }]]) assert.doesNotThrow(() => assertReadOnly([name], args));
  const c = new McpTransportClient({ url: 'http://127.0.0.1:9/mcp' });
  c.ensureInitialized = async () => {};
  c.request = async () => assert.fail('the request must not leave the app');
  await assert.rejects(c.callTool(['orders'], { mode: 'place' }), /never sends orders/);
  await assert.rejects(c.callTool(['orders'], () => ({ mode: 'place' })), /never sends orders/);
});

test('a whole trade: approved, filled, target hit, charges taken, balance and history right', async t => {
  const x = rig(t);
  await x.step('10:00');
  const [open] = x.agent.store.open();
  assert.ok(open.qty > 0 && open.entry > 1000 && open.risk <= 100);
  assert.equal(x.agent.store.all('SELECT approved, stage FROM agent_risk WHERE id = ?', open.risk_id)[0].stage, 'FINAL');
  assert.ok(!JSON.stringify(x.question).match(/token|api_key|secret/i));
  await x.step('10:05', 1026);
  const [done] = x.agent.history();
  assert.equal(done.exit_reason, 'TARGET');
  assert.ok(done.exit < 1026 && done.charges > 0);
  assert.equal(done.net, Math.round((done.gross - done.charges) * 100) / 100);
  const s = x.agent.status();
  assert.equal(s.account.equity, Math.round((10000 + done.net) * 100) / 100);
  assert.deepEqual([s.stats.closed, s.stats.win_rate, s.mode], [1, 100, 'PAPER']);
  await x.step('10:10', 1000);
  assert.equal(x.agent.store.trades().length, 1, 'the same setup never trades twice');
});

test('a stop that gaps fills at the worse price, and two losses end the day', async t => {
  const x = rig(t);
  await x.step('10:00');
  await x.step('10:05', 970);
  const [loss] = x.agent.history();
  assert.equal(loss.exit_reason, 'STOP');
  assert.ok(loss.exit < 970 && loss.net < -100, 'worse than planned, and recorded so');
  x.setups = [setup({ id: 'INFY-breakout-2', symbol: 'INFY', key: 'NSE:INFY', label: 'INFY' })];
  x.answer = { ...x.answer, entry_id: 'INFY-breakout-2' };
  await x.step('10:10', 1000);
  assert.equal(x.agent.store.open().length, 0, 'the loss left too little of the daily limit');
});

test('positions close at 15:15, and one left over from a day the app was off closes late', async t => {
  const x = rig(t);
  await x.step('14:30');
  await x.step('15:14');
  assert.equal(x.agent.store.open().length, 1);
  await x.step('15:15');
  assert.equal(x.agent.history()[0].exit_reason, 'EOD');
  const y = rig(t);
  await y.step('14:30');
  await y.step('18:00');
  assert.equal(y.agent.history()[0].exit_reason, 'LATE');
});

test('no new trade: stale price, wide spread, chasing, closed market, late in the day, sample data, no login, switched off', async t => {
  const cases = {
    stale: x => (x.quote = { last_trade_time: new Date(at('09:40')).toISOString() }),
    spread: x => (x.quote = { spread: 0.01 }),
    chasing: x => (x.price = 1005),
    noDepth: x => (x.quote = { qty: 0 }),
    band: x => (x.quote = { upper_circuit_limit: 1003 }),
    brokerTimeout: x => (x.quote = null),
    sample: x => (x.sample = true),
    login: x => (x.connected = false),
    off: x => (x.agent.settings.enabled = false),
    killed: x => (x.agent.settings.killed = true),
  };
  for (const [name, change] of Object.entries(cases)) {
    const x = rig(t);
    change(x);
    await x.step('10:00');
    assert.equal(x.agent.store.trades().length, 0, name);
  }
  for (const time of ['08:00', '09:20', '14:50', '16:00']) {
    const x = rig(t);
    await x.step(time);
    assert.deepEqual([x.asked, x.agent.store.trades().length], [0, 0], time);
  }
});

test('Claude: silence, a refusal, low confidence or an invented setup never trades', async t => {
  for (const answer of [new Error('Claude did not answer within 60 seconds'), { entry_id: null }, { confidence: 59 }, { entry_id: 'made-up' }]) {
    const x = rig(t);
    x.answer = answer instanceof Error ? answer : { ...x.answer, ...answer };
    await x.step('10:00');
    assert.equal(x.asked, 1);
    assert.equal(x.agent.store.trades().length, 0);
    assert.ok(x.events().length, 'the reason is on record');
  }
});

test('Claude is not asked about a setup the limits refuse, and cannot overrule them', async t => {
  const x = rig(t);
  x.setups = [setup({ target: 1005 })];
  await x.step('10:00');
  assert.equal(x.asked, 0);
  const o = rig(t);
  o.setups = [setup({ id: 'NIFTY-breakout-1', kind: 'option', symbol: 'NIFTY', entry: 120, stop: 95, target: 180, lot: 65 })];
  await o.step('10:00');
  assert.equal(o.asked, 0);
  assert.match(JSON.stringify(o.agent.log().checks[0].result.checks), /One lot of 65 costs/);
});

test('the emergency stop works while Claude is thinking and while an order is on its way', async t => {
  for (const hook of ['onAsk', 'onSleep']) {
    const x = rig(t);
    x[hook] = () => x.agent.setKilled(true);
    await x.step('10:00');
    assert.equal(x.asked, 1);
    assert.equal(x.agent.store.open().length, 0, hook);
  }
  const x = rig(t);
  await x.step('10:00');
  x.agent.setKilled(true);
  await x.step('10:05', 985);
  assert.equal(x.agent.history()[0].exit_reason, 'STOP', 'an open position keeps its stop');
});

test('a thin book fills partly; Claude may close early; the close button works', async t => {
  const x = rig(t);
  x.quote = { qty: 3 };
  await x.step('10:00');
  assert.equal(x.agent.store.open()[0].qty, 3);
  assert.equal(x.agent.log().orders[0].status, 'PARTIAL');
  x.answer = { ...x.answer, entry_id: null, exit_ids: [x.agent.store.open()[0].id, 999] };
  await x.step('10:20');
  assert.equal(x.agent.history()[0].exit_reason, 'CLAUDE');
  const y = rig(t);
  await y.step('10:00');
  assert.equal(await y.agent.closeAll(), 1);
  assert.equal(y.agent.history()[0].exit_reason, 'MANUAL');
});

test('no order without its own approval, never two on one approval, and the audit trail cannot be edited', async t => {
  const { agent } = rig(t);
  const first = agent.store.risk(setup(), 'FIRST', null, { approved: true });
  const refused = agent.store.risk(setup(), 'FINAL', null, { approved: false });
  for (const id of [first, refused, 999]) await assert.rejects(agent.order(id, setup(), { qty: 1, entry: 1000 }, { id: null, output: {} }), /approved risk check/);
  const ok = agent.store.risk(setup(), 'FINAL', null, { approved: true });
  const decision = { id: null, output: { reason: 'r', confidence: 90 } };
  assert.ok(await agent.order(ok, setup(), { qty: 1, entry: 1000, risk: 10 }, decision));
  await assert.rejects(agent.order(ok, setup({ id: 'other' }), { qty: 1, entry: 1000, risk: 10 }, decision), /UNIQUE/);
  for (const sql of ['UPDATE agent_risk SET approved = 1', 'DELETE FROM agent_risk']) assert.throws(() => agent.store.db.exec(sql), /audit trail/);
});

test('a restart keeps the position and its stop, and voids an order that never got an answer', async t => {
  const x = rig(t, { keep: true });
  await x.step('10:00');
  const { risk_id: risk } = x.agent.store.open()[0];
  x.agent.store.insert('agent_orders', { at: 1, risk_id: risk, purpose: 'TEST', key: 'NSE:TCS', side: 'BUY', qty: 1, status: 'REQUESTED' });
  x.svc.stop();
  const y = rig(t, { dir: x.dir });
  y.agent.reconcile();
  assert.equal(y.agent.log().orders[0].status, 'CANCELLED');
  await y.step('10:30', 985);
  assert.equal(y.agent.history()[0].exit_reason, 'STOP');
});

test('asking for live trading makes the agent refuse to run at all', async t => {
  const x = rig(t, { live: 'true' });
  await x.step('10:00');
  assert.equal(x.asked, 0);
  assert.match(x.agent.status().blocked, /no live trading/);
  assert.throws(() => x.agent.setEnabled(true), /no live trading/);
});

test('signals use finished candles only: later candles never change one', () => {
  const start = at('09:15') / 1000;
  const days = [-13, -10, -9, -8, -7, -6, -3, -2, -1, 0].map(d => start + d * 86400);
  let p = 1000;
  const bars = days.flatMap((d, k) => Array.from({ length: 75 }, (_, i) => {
    const o = p;
    p += k === 9 && i >= 3 && i < 9 ? 2.5 : Math.sin(i * 1.7 + k) * 0.9 + 0.05;
    return { t: d + i * 300, o, h: Math.max(o, p) + 0.4, l: Math.min(o, p) - 0.4, c: p, v: k === 9 && i >= 3 ? 3000 : 1000 };
  }));
  const today = bars.filter(b => b.t >= start);
  const first = today.map((_, i) => i).find(i => findSignals({ symbol: 'X', kind: 'stock', candles: [...bars.slice(0, 675), ...today.slice(0, i + 1)] }, { minScore: 0 }).some(s => s.strategy === 'breakout'));
  assert.ok(first >= 3 && first < 9, `breakout at candle ${first}`);
  const cut = [...bars.slice(0, 675), ...today.slice(0, first + 1)];
  const [s] = findSignals({ symbol: 'X', kind: 'stock', candles: cut }, { minScore: 0 });
  assert.ok(s.dir === 1 && s.stop < s.reference && s.reference < s.target && s.candle_t === today[first].t);
  assert.equal(findSignals({ symbol: 'X', kind: 'stock', candles: [...cut, today[first + 1]] }, { minScore: 0 }).some(q => q.strategy === 'breakout'), false, 'only the first break');
});

test('backtest: a candle touching both sides is a stop, a gap fills worse, limits hold', () => {
  const t = at('10:00') / 1000;
  assert.deepEqual(follow(1, 100, 99, 102, [{ t, o: 100, h: 103, l: 98, c: 101 }]).reason, 'STOP');
  assert.equal(follow(1, 100, 99, 102, [{ t, o: 97, h: 98, l: 96, c: 97 }]).price, 97);
  const lose = i => ({ symbol: `S${i}`, day: '2026-12-24', t: t + i * 600, strategy: 'breakout', score: 80, dir: 1, entry: 1000, stop: 985, target: 1040, exit: { price: 985, t: t + i * 600 + 300, reason: 'STOP' } });
  const r = replayAccount([0, 1, 2, 3].map(lose));
  assert.ok(r.n <= 2 && r.net >= -200 && r.net < 0 && r.cost > 0);
});

test('from before the open it waits, buys, watches and sells by itself, and lists each buy and sell', async t => {
  const x = rig(t);
  Object.assign(x.agent.settings, { exit_mode: 'percent', profit_pct: 3, loss_pct: 1.5 });
  for (const early of ['08:50', '09:14', '09:16', '09:29']) await x.step(early);
  assert.equal(x.asked, 0);
  assert.deepEqual(x.agent.status().orders, []);
  await x.step('09:30');
  const [buy] = x.agent.status().orders;
  assert.deepEqual([buy.side, buy.purpose, buy.label, buy.net], ['BUY', 'ENTRY', 'TCS', null]);
  await x.step('09:40', 1010);
  assert.equal(x.agent.status().orders.length, 1);
  await x.step('09:50', 1032);
  const [sale] = x.agent.status().orders;
  assert.deepEqual([sale.side, sale.purpose, sale.qty], ['SELL', 'TARGET', buy.qty]);
  assert.ok(sale.price >= buy.price * 1.029 && sale.net > 0);
});

test('switched on without a Zerodha login: one reminder on a trading day, none on a holiday or weekend', async t => {
  const x = rig(t);
  x.connected = false;
  const said = () => x.events().filter(e => e.startsWith('LOGIN')).length;
  const tick = async when => { x.time = Date.parse(`${when}:00+05:30`); await x.agent.tick(); };
  await tick('2026-12-24T08:00');
  await tick('2026-12-25T10:00'); // Christmas
  await tick('2026-12-26T10:00'); // Saturday
  assert.equal(said(), 0);
  await tick('2026-12-28T08:31');
  await tick('2026-12-28T09:20');
  x.agent.remindedOn = null; // a restart
  await tick('2026-12-28T10:00');
  assert.equal(said(), 1);
  assert.equal(x.radar.alerts.items.filter(a => a.title === 'Zerodha login needed').length, 1);
  await tick('2026-12-29T08:31');
  assert.equal(said(), 2);
  x.agent.settings.enabled = false;
  await tick('2026-12-30T08:31');
  assert.equal(said(), 2);
});

test('AI Trader page and its routes', async t => {
  const x = rig(t);
  await x.step('10:00');
  await x.step('10:05', 1026);
  const { server } = createDashboardServer(x.svc);
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = (url, body, headers = {}) => fetch(base + url, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });
  assert.equal((await fetch(`${base}/app/trader`)).status, 200);
  for (const u of ['status', 'history', 'log', 'backtest', 'chat']) assert.equal((await fetch(`${base}/api/agent/${u}`)).status, 200, u);
  assert.match(await (await fetch(`${base}/api/agent/history.csv`)).text(), /TCS/);
  for (const bad of [{ risk_pct: 5 }, { max_trades: 1.5 }, { capital: '' }, { model: 'gpt' }, { model: 'toString' }]) assert.equal((await post('/api/agent/settings', bad)).status, 400, JSON.stringify(bad));
  assert.equal((await (await post('/api/agent/settings', { risk_pct: 0.5 })).json()).settings.risk_pct, 0.5);
  assert.equal((await post('/api/agent/enabled', { on: true }, { Origin: 'https://evil.example' })).status, 403);
  assert.equal((await (await post('/api/agent/stop', { on: true })).json()).killed, true);
});

test('your margins: bought, then sold at +3% or −1.5% of the price really paid; shorts are mirrored; options keep their own exits', async t => {
  const x = rig(t);
  x.agent.updateSettings({ exit_mode: 'percent', profit_pct: 3, loss_pct: 1.5 });
  await x.step('10:00');
  const [open] = x.agent.store.open();
  const near = (a, b) => assert.ok(Math.abs(a - b) < 0.011, `${a} is not ${b}`);
  near(open.target, open.entry * 1.03);
  near(open.stop, open.entry * 0.985);
  await x.step('10:05', open.entry * 1.029);
  assert.equal(x.agent.store.open().length, 1, 'not before the margin');
  await x.step('10:06', open.entry * 1.0305);
  assert.equal(x.agent.history()[0].exit_reason, 'TARGET');
  const y = rig(t);
  y.agent.updateSettings({ exit_mode: 'percent', profit_pct: 3, loss_pct: 1.5 });
  y.setups = [setup({ dir: -1, stop: 1010, target: 975 })];
  await y.step('10:00');
  const [short] = y.agent.store.open();
  near(short.target, short.entry * 0.97);
  near(short.stop, short.entry * 1.015);
  await y.step('10:05', short.entry * 1.016);
  assert.equal(y.agent.history()[0].exit_reason, 'STOP');
  assert.ok(y.agent.history()[0].net >= -110, 'the loss stays near the 1% budget, plus the overshoot past the stop');
  const option = { kind: 'option', dir: 1, entry: 100, stop: 80, target: 150 };
  assert.deepEqual(withMargins(option, { exit_mode: 'percent', profit_pct: 3, loss_pct: 1.5 }), option);
});

test('your margins: a pair that could never pass the limits is refused with the reason', t => {
  const x = rig(t);
  assert.throws(() => x.agent.updateSettings({ exit_mode: 'percent', profit_pct: 3, loss_pct: 3 }), /no trade would ever pass/);
  assert.throws(() => x.agent.updateSettings({ exit_mode: 'percent', profit_pct: 3, loss_pct: 0.3 }), /Charges would eat/);
  assert.throws(() => x.agent.updateSettings({ profit_pct: 50 }), /between 0.5 and 20/);
  assert.throws(() => x.agent.updateSettings({ exit_mode: 'all' }), /own margins/);
  assert.equal(x.agent.settings.exit_mode, 'plan', 'nothing was saved');
  assert.equal(x.agent.updateSettings({ exit_mode: 'percent', profit_pct: 4, loss_pct: 2 }).settings.profit_pct, 4);
});

test('chat: Claude sees the facts and no secrets, and only the user’s click changes a setting', async t => {
  const x = rig(t);
  x.agent.setEnabled(false);
  const { chat } = x.agent;
  await assert.rejects(chat.send('  '), /Write a message/);
  await assert.rejects(chat.send('a'.repeat(1001)), /under 1000/);
  x.answer = { reply: 'Press the button.', proposal: { profit_pct: 4, loss_pct: 2, trader_on: true } };
  const first = chat.send('Set 4% profit and 2% loss');
  await assert.rejects(chat.send('again'), /still answering/);
  const { messages } = await first;
  assert.deepEqual(messages.map(m => m.role), ['user', 'claude']);
  assert.ok(!JSON.stringify(x.question).match(/access_token|api_key|sk-ant|secret/i));
  assert.equal(x.question.input.facts.trader_on, false);
  assert.deepEqual([x.agent.settings.enabled, x.agent.settings.exit_mode], [false, 'plan'], 'an answer alone changes nothing');
  chat.apply(messages[1].id);
  assert.deepEqual(['enabled', 'exit_mode', 'profit_pct', 'loss_pct'].map(k => x.agent.settings[k]), [true, 'percent', 4, 2]);
  assert.throws(() => chat.apply(messages[1].id), /no longer there/);
  x.answer = { reply: 'Too wide', proposal: { profit_pct: 3, loss_pct: 9, trader_on: null } };
  const bad = (await chat.send('Set 9% loss')).messages.at(-1);
  assert.throws(() => chat.apply(bad.id), /no trade would ever pass/);
  x.answer = new Error('Claude did not answer within 60 seconds');
  await assert.rejects(chat.send('hello'), /did not answer/);
  assert.equal(chat.messages().length, 4, 'a failed message is not kept');
  assert.equal(x.agent.store.trades().length, 0, 'the chat never trades');
});

test('Claude by API key: the request it sends, and only a finished answer counts', async () => {
  let sent;
  const reply = { content: [{ type: 'thinking', thinking: '' }, { type: 'text', text: '{"ready":true}' }], stop_reason: 'end_turn', usage: { input_tokens: 10, output_tokens: 5 } };
  const client = (status, body) => new Anthropic({ apiKey: 'test', maxRetries: 0, fetch: async (_url, req) => { sent = JSON.parse(req.body); return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } }); } });
  const q = { model: 'claude-opus-5-6', system: 's', schema: { type: 'object' }, input: { a: 1 } };
  const a = await askApi(client(200, reply), q);
  assert.deepEqual([a.output, a.tokens], [{ ready: true }, 15]);
  assert.equal(sent.model, 'claude-opus-5-6');
  assert.equal(sent.output_config.format.type, 'json_schema');
  assert.equal(sent.tools, undefined, 'Claude gets no tools');
  for (const stop of ['refusal', 'max_tokens', 'schema_enforcement_failed']) await assert.rejects(askApi(client(200, { ...reply, stop_reason: stop }), q), new RegExp(stop));
  await assert.rejects(askApi(client(401, { error: { message: 'x' } }), q), /refused the API key/);
});

test('Claude key: a wrong one is not saved, a working one is, and it is never sent back', async t => {
  const x = rig(t);
  const env = path.join(x.dir, 'none.env');
  const key = `sk-ant-api03-${'a'.repeat(40)}`;
  x.agent.checkKey = async () => { throw new Error('Claude refused the API key.'); };
  for (const k of ['hello', `sk-ant-admin01-${'a'.repeat(40)}`, `${key}\nX=1`, key]) await assert.rejects(x.agent.setClaudeKey(k), e => e.status === 400);
  assert.ok(!fs.existsSync(env) || !fs.readFileSync(env, 'utf8').includes('sk-ant'));
  x.agent.checkKey = async () => {};
  const status = await x.agent.setClaudeKey(key);
  assert.ok(fs.readFileSync(env, 'utf8').includes(`ANTHROPIC_API_KEY=${key}`));
  assert.ok(!JSON.stringify([status, x.agent.log()]).includes(key));
  await x.agent.setClaudeKey('');
  assert.ok(!fs.readFileSync(env, 'utf8').includes(key));
});

test('a Zerodha outage is put into words, and is gone with the first real price', t => {
  const { svc } = rig(t);
  svc.getBrokerClient = () => ({ isConnected: () => true, lastError: 'Zerodha MCP HTTP 502: x' });
  assert.equal(svc.brokerProblem(), null);
  svc.quotesFailed = true;
  assert.match(svc.brokerProblem(), /not answering \(error 502\).*no prices to show/);
  svc.state.stocksBySymbol.set('TCS', { symbol: 'TCS', ltp: 1, savedPrice: true });
  assert.match(svc.brokerProblem(), /saved prices from 24 Dec/);
  svc.quotesFailed = false;
  assert.equal(svc.brokerProblem(), null);
});
