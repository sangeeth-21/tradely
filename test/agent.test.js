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
const { size, outcome, withMargins, DEFAULTS: LIVE } = require('../src/agent/risk');
const { ZerodhaBroker, toTick, zerodhaUrl } = require('../src/agent/broker');
const { KiteConnect } = require('../src/zerodha/kite-connect');
const { findSignals } = require('../src/agent/signals');
const Anthropic = require('@anthropic-ai/sdk');
const { askApi } = require('../src/agent/claude');
const { follow, replayAccount } = require('../src/agent/backtest');

const DEFAULTS = { ...LIVE, full_wallet: false, prefer: 'cheap', max_price: 300, daily_loss_pct: 2 }; // the shared wallet; the full one has its own tests
const at = hhmm => Date.parse(`2026-12-24T${hhmm}:00+05:30`); // a Thursday session
const raw = (price, t, { qty = 5000, spread = 0.0004, ...more } = {}) => ({
  last_price: price, last_trade_time: new Date(t).toISOString(), lower_circuit_limit: price * 0.9, upper_circuit_limit: price * 1.1,
  depth: { buy: [{ price: price * (1 - spread / 2), quantity: qty }], sell: [{ price: price * (1 + spread / 2), quantity: qty }] }, ...more,
});
const setup = (more = {}) => ({
  id: 'TCS-breakout-1', symbol: 'TCS', name: 'TCS', sector: 'IT', kind: 'stock', strategy: 'breakout', version: 'v1', dir: 1, reference: 1000, entry: 1000, stop: 990, target: 1025, lot: 1, key: 'NSE:TCS', label: 'TCS',
  score: 80, change_pct: 1, rvol: 2, m15: 1, h1: 1, reasons: ['test'], ...more,
});

/** A stand-in for Zerodha's order desk. No test ever reaches the real one. `lose` drops the answer to the next request. */
function exchange(x) {
  const z = { orders: [], held: 0, by: {}, permitted: true, sent: [], lose: null, refuse: null };
  const depth = () => x.quote?.qty ?? 5000;
  const price = o => x.prices?.[o.tradingsymbol] ?? x.price; // x.prices: a test with several stocks
  const [bid, ask] = [o => price(o) * 0.9998, o => price(o) * 1.0002];
  const fill = (o, qty) => {
    const sign = o.transaction_type === 'BUY' ? 1 : -1;
    const was = x.prices ? z.by[o.tradingsymbol] || 0 : z.held;
    z.by[o.tradingsymbol] = was + sign * qty;
    o.average_price = Math.round((sign > 0 ? ask(o) : bid(o)) * 100) / 100;
    o.filled_quantity = qty;
    z.held += sign * qty;
    assert.ok(was === 0 || Math.abs(was + sign * qty) < Math.abs(was), 'an exit never sells more than is held');
  };
  z.trade = () => {
    for (const o of z.orders.filter(q => q.status === 'TRIGGER PENDING')) {
      const hit = o.transaction_type === 'SELL' ? price(o) <= o.trigger_price : price(o) >= o.trigger_price;
      if (hit) { fill(o, o.quantity); o.status = 'COMPLETE'; }
    }
  };
  z.tool = async (args, { changes = false } = {}) => {
    if (args.mode === 'permissions') return { future_orders_allowed: z.permitted };
    if (args.mode === 'list') return { data: z.orders.map(o => ({ ...o })) };
    assert.ok(changes, 'an order request is marked as one');
    z.sent.push(args);
    if (z.refuse?.(args)) throw Object.assign(new Error('RMS: margin exceeds'), { mcpError: true });
    if (!z.permitted) return { status: 'approval_required', approval_id: 'a', approval_url: 'https://mcp.kite.trade/approve/a' };
    const lost = z.lose;
    z.lose = null;
    if (lost === 'before') throw new Error('timeout');
    let o;
    if (args.mode === 'place') {
      o = { ...args, order_id: String(z.orders.length + 1), status: 'OPEN', filled_quantity: 0, average_price: 0 };
      z.orders.push(o);
      if (args.order_type === 'SL-M') o.status = 'TRIGGER PENDING';
      else if (args.order_type === 'LIMIT') {
        const reach = args.transaction_type === 'BUY' ? args.price >= ask(args) : args.price <= bid(args);
        const qty = reach ? Math.min(args.quantity, depth()) : 0;
        if (qty) fill(o, qty);
        o.status = qty === args.quantity ? 'COMPLETE' : 'CANCELLED';
      } else { fill(o, args.quantity); o.status = 'COMPLETE'; }
    } else {
      o = z.orders.find(q => q.order_id === args.order_id);
      if (o.status !== 'TRIGGER PENDING') throw Object.assign(new Error('Order cannot be changed'), { mcpError: true });
      if (args.mode === 'cancel') o.status = 'CANCELLED';
      else { fill(o, args.quantity); o.status = 'COMPLETE'; }
    }
    if (lost) throw new Error('timeout');
    return { order_id: o.order_id };
  };
  return z;
}

/** The real service with a fake clock, fake Zerodha prices and a fake Claude. */
function rig(t, { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ob-agent-')), live = 'true', keep = false, zerodha } = {}) {
  const x = { dir, time: at('10:00'), price: 1000, wallet: 10000, quote: {}, asked: 0, connected: true, answer: { entry_id: 'TCS-breakout-1', confidence: 90, reason: 'Strong', exit_ids: [], market_view: 'Up' } };
  x.z = exchange(x);
  if (zerodha) Object.assign(x.z, { orders: zerodha.orders, held: zerodha.held });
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
    isConnected: () => x.connected, fetchFunds: async () => ({ net: x.wallet, cash: x.wallet }), fetchTickSize: async () => 0.05, ordersTool: (...a) => x.z.tool(...a),
    fetchPositions: async () => (x.prices ? Object.entries(x.z.by).map(([tradingsymbol, quantity]) => ({ product: 'MIS', tradingsymbol, quantity })) : [{ product: 'MIS', tradingsymbol: 'TCS', quantity: x.z.held }]),
    fetchQuotesByKeys: async keys => {
      if (x.quote === null) throw new Error('timeout');
      x.quoted = (x.quoted || 0) + 1;
      return Object.fromEntries(keys.filter(k => k !== x.noPrice).map(k => [k, raw(x.prices?.[k.slice(4)] ?? x.price, x.time, x.quote)]));
    },
  };
  Object.defineProperty(radar, 'client', { value: client });
  Object.defineProperty(radar, 'sample', { get: () => Boolean(x.sample) });
  agent.findTrades = async () => x.setups || [setup()];
  agent.settings = { ...agent.settings, enabled: true, real_money: true, exit_mode: 'plan', buy_rule: 'claude', prefer: 'strong', retrade: false, max_open: 1, max_losses: 2, min_rr: 1.5, max_price: 100000, full_wallet: false, daily_loss_pct: 2 };
  Object.assign(agent, { base: x.wallet, ordersAllowed: true });
  Object.assign(x, { svc, agent, radar });
  x.step = async (hhmm, price = x.price) => {
    x.time = at(hhmm) + 20000;
    x.price = price;
    x.z.trade();
    await agent.watch();
    await agent.watch(); // the second look sees what the first one ordered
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
    const { qty } = size(t, { equity: 10000, cash: 10000, cfg: { ...DEFAULTS, prefer: 'strong' }, day: '2026-12-24' });
    assert.ok(qty > 0 && qty * entry <= 10000);
    assert.ok(outcome('stock', t.dir, qty, entry, stop, t.target, '2026-12-24').loss <= 100);
  }
  assert.equal(size({ kind: 'stock', dir: 1, entry: 100, stop: 97, target: 105 }, { equity: 500, cash: -400, cfg: DEFAULTS, day: '2026-12-24' }).qty, 0);
  const option = { kind: 'option', dir: 1, entry: 120, stop: 95, target: 180, lot: 65 };
  assert.equal(size(option, { equity: 10000, cash: 10000, cfg: DEFAULTS, day: '2026-12-24' }).qty, 0, 'one NIFTY lot risks far more than ₹100');
});

test('orders: only the AI Trader’s own path may send one, and nothing else can', async () => {
  const may = { orders: true };
  for (const [name, args] of [['orders', { mode: 'place' }], ['orders', {}], ['gtt', { mode: 'delete' }], ['place_order', {}], ['modify_gtt_order', {}], ['cancel_order', {}], ['alerts', { mode: 'create' }], ['session', { mode: 'logout' }], ['mutual_funds', { mode: 'place_order' }]]) {
    assert.throws(() => assertReadOnly([name], args), /only the AI Trader may send orders/, `${name} ${args.mode}`);
    if (args.mode !== 'place') assert.throws(() => assertReadOnly([name], args, may), /Blocked/, `${name} ${args.mode}`);
  }
  for (const mode of ['place', 'modify', 'cancel']) assert.doesNotThrow(() => assertReadOnly(['orders'], { mode }, may));
  for (const [name, args] of [['market', { mode: 'quote' }], ['portfolio', { mode: 'margins' }], ['get_quotes', {}], ['orders', { mode: 'list' }], ['orders', { mode: 'permissions' }]]) assert.doesNotThrow(() => assertReadOnly([name], args));
  const c = new McpTransportClient({ url: 'http://127.0.0.1:9/mcp' });
  c.ensureInitialized = async () => {};
  let asked = 0;
  c.request = async () => { asked++; throw new Error('timeout'); };
  await assert.rejects(c.callTool(['orders'], { mode: 'place' }), /only the AI Trader/);
  await assert.rejects(c.callTool(['orders'], () => ({ mode: 'place' })), /only the AI Trader/);
  assert.equal(asked, 0, 'the request must not leave the app');
  await assert.rejects(c.callTool(['orders'], { mode: 'place' }, may), /timeout/);
  assert.equal(asked, 1, 'an order is never sent again by itself');
});

test('orders: price steps, Zerodha links, and what counts as a refusal', async () => {
  assert.deepEqual([toTick(100.01, 0.05, 1), toTick(100.04, 0.05, -1), toTick(100.05, 0.05, 1), toTick(20.123, 0.01, 1)], [100.05, 100, 100.05, 20.13]);
  assert.equal(zerodhaUrl('https://mcp.kite.trade/a'), 'https://mcp.kite.trade/a');
  for (const u of ['https://kite.trade.evil.com/a', 'http://kite.trade/a', 'javascript:alert(1)', 'https://evilzerodha.com', null]) assert.equal(zerodhaUrl(u), null);
  const ask = (answer, on = true) => new ZerodhaBroker(() => ({ ordersTool: async () => { if (answer instanceof Error) throw answer; return answer; } }), () => on).cancel('1').then(id => ({ id }), e => ({ refused: Boolean(e.refused) }));
  assert.deepEqual(await ask({ order_id: 5 }), { id: '5' });
  assert.deepEqual(await ask({ order_id: 5 }, false), { refused: true });
  assert.deepEqual(await ask({ status: 'approval_required' }), { refused: true });
  assert.deepEqual(await ask({}), { refused: false });
  assert.deepEqual(await ask(new Error('socket closed')), { refused: false });
  assert.deepEqual(await ask(Object.assign(new Error('Insufficient funds'), { mcpError: true })), { refused: true });
  assert.deepEqual(await ask(Object.assign(new Error('Gateway timed out'), { mcpError: true })), { refused: false }, 'it may have gone through');
});

test('a whole trade: approved, filled, target hit, charges taken, balance and history right', async t => {
  const x = rig(t);
  await x.step('10:00');
  const [open] = x.agent.store.open();
  assert.ok(open.qty > 0 && open.entry > 1000 && open.risk <= 100);
  assert.equal(x.agent.store.all('SELECT approved, stage FROM agent_risk WHERE id = ?', open.risk_id)[0].stage, 'FINAL');
  assert.ok(!JSON.stringify(x.question).match(/token|api_key|secret/i));
  const [buy, stop] = x.z.sent;
  assert.deepEqual([buy.order_type, buy.validity, buy.product, buy.quantity], ['LIMIT', 'IOC', 'MIS', open.qty]);
  assert.deepEqual([stop.order_type, stop.transaction_type, stop.trigger_price, stop.quantity], ['SL-M', 'SELL', open.stop, open.qty], 'the stop waits at Zerodha');
  await x.step('10:05', 1026);
  assert.deepEqual([x.z.sent.length, x.z.sent[2].mode, x.z.sent[2].order_id, x.z.held], [3, 'modify', '2', 0], 'the target sells through the same order');
  const [done] = x.agent.history();
  assert.equal(done.exit_reason, 'TARGET');
  assert.ok(done.exit < 1026 && done.charges > 0);
  assert.equal(done.net, Math.round((done.gross - done.charges) * 100) / 100);
  const s = x.agent.status();
  assert.equal(s.account.equity, Math.round((10000 + done.net) * 100) / 100);
  assert.deepEqual([s.stats.closed, s.stats.win_rate, s.mode], [1, 100, 'REAL']);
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
  y.z.held = 0; // Zerodha squared it off
  y.z.orders[1].status = 'CANCELLED';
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
  assert.match(JSON.stringify(o.agent.log().checks[0].result.checks), /for NSE stocks only/);
});

test('the emergency stop works while Claude is thinking and while an order is on its way', async t => {
  const early = rig(t);
  early.onAsk = () => early.agent.setKilled(true);
  await early.step('10:00');
  assert.deepEqual([early.asked, early.z.sent.length], [1, 0]);
  const late = rig(t);
  late.onSleep = () => late.agent.setKilled(true);
  await late.step('10:00');
  assert.deepEqual(late.z.sent.map(o => o.order_type), ['LIMIT', 'SL-M'], 'already bought: it still gets its stop');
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
  assert.ok(x.agent.log().orders.some(o => o.purpose === 'ENTRY' && o.status === 'PARTIAL'));
  assert.equal(x.z.sent[1].quantity, 3, 'the stop covers what was really bought');
  x.answer = { ...x.answer, entry_id: null, exit_ids: [x.agent.store.open()[0].id, 999] };
  await x.step('10:20');
  await x.step('10:21');
  assert.equal(x.agent.history()[0].exit_reason, 'CLAUDE');
  const y = rig(t);
  await y.step('10:00');
  assert.equal(await y.agent.closeAll(), 1);
  await y.agent.watch();
  assert.equal(y.agent.history()[0].exit_reason, 'MANUAL');
});

test('Sell now sells only that stock, once, and a wrong id never sells anything', async t => {
  const x = many(t, ['BIG', 'MID', 'LOW'], { prefer: 'cheap', max_open: 3 });
  await x.step('10:00');
  await x.step('10:01');
  const held = x.agent.store.open();
  assert.ok(held.length > 1);
  for (const id of [undefined, null, 'all', 99999, String(held[0].id)]) await assert.rejects(x.agent.sellOne(id), /Choose a stock|already sold/);
  assert.equal(x.agent.store.open().length, held.length);
  const orders = x.z.orders.length;
  const sent = x.z.sent.length;
  await Promise.all([x.agent.sellOne(held[0].id), x.agent.sellOne(held[0].id)]);
  assert.equal(x.z.orders.length, orders, 'the waiting stop became the sale: no second order');
  assert.deepEqual(x.z.sent.slice(sent).map(o => [o.mode, o.order_type]), [['modify', 'MARKET']], 'pressed twice, sent once');
  assert.deepEqual(x.agent.status().open.filter(o => o.selling).map(o => o.id), [held[0].id]);
  await x.agent.watch();
  assert.deepEqual(x.agent.store.open().map(o => o.id), held.slice(1).map(o => o.id));
  assert.equal(x.agent.history()[0].exit_reason, 'MANUAL');
  await assert.rejects(x.agent.sellOne(held[0].id), /already sold/);
});

test('Buy on the Board: the user picks the stock, every limit still applies, and it is sent once', async t => {
  const x = many(t, ['LOW', 'MID', 'FALL'], { profit_pct: 1, loss_pct: 3, min_rr: 0.2 });
  x.time = at('10:00');
  const put = (symbol, more) => x.radar.results.set(symbol, { symbol, name: symbol, sector: 'IT', kind: 'stock', bias: 'bullish', score: 40, ltp: 100, change_pct: 1, rvol: 1, atr: 1, mtf: {}, ...more });
  put('LOW');
  put('MID');
  put('FALL', { bias: 'bearish' });
  put('NIFTY', { kind: 'index' });
  x.radar.price = symbol => ({ ltp: x.prices[symbol] || 100 });
  const o = x.agent.offers();
  assert.deepEqual([Object.keys(o.stocks), o.waiting, o.stocks.LOW.why], [['LOW', 'MID'], [], []], 'strength 40 is the user’s own choice');
  assert.ok(o.stocks.LOW.qty > 0);
  for (const bad of [undefined, {}, 'NOPE', 'NIFTY', 'FALL']) await assert.rejects(x.agent.buyOne(bad), /Choose a stock|not rising/);
  const [a, b] = await Promise.allSettled([x.agent.buyOne('LOW'), x.agent.buyOne('LOW')]);
  assert.deepEqual([a.status, b.status], ['fulfilled', 'rejected']);
  assert.equal(x.z.orders.filter(q => q.transaction_type === 'BUY').length, 1);
  const [held] = x.agent.store.open();
  assert.deepEqual([held.symbol, held.strategy, held.why], ['LOW', 'manual', 'You bought it on the Board']);
  assert.deepEqual(x.stops(), ['LOW'], 'its stop waits at Zerodha');
  await assert.rejects(x.agent.buyOne('LOW'), /You hold it now/);
  x.agent.settings.killed = true;
  await assert.rejects(x.agent.buyOne('MID'), /emergency stop/);
  x.agent.settings.killed = false;
  x.time = at('14:50');
  await assert.rejects(x.agent.buyOne('MID'), /14:45/);
  x.time = at('10:10');
  x.agent.blocked = 'Off on this computer';
  await assert.rejects(x.agent.buyOne('MID'), /Off on this computer/);
  assert.equal(x.z.orders.filter(q => q.transaction_type === 'BUY').length, 1);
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

test('a restart keeps the position and its stop at Zerodha', async t => {
  const x = rig(t, { keep: true });
  await x.step('10:00');
  x.svc.stop();
  const y = rig(t, { dir: x.dir, zerodha: x.z });
  y.agent.reconcile();
  await y.step('10:30', 985);
  assert.equal(y.agent.history()[0].exit_reason, 'STOP');
  assert.equal(y.z.sent.length, 0, 'the stop placed before the restart did it');
});

test('a lost answer: the order is looked up by its tag and never sent again', async t => {
  const x = rig(t);
  x.z.lose = 'after';
  await x.step('10:00');
  assert.equal(x.agent.store.open().length, 1, 'found in the order book');
  assert.equal(x.z.sent.filter(o => o.order_type === 'LIMIT').length, 1);
  const y = rig(t, { keep: true });
  y.z.lose = 'before';
  await y.step('10:00');
  assert.equal(y.agent.pending().length, 1);
  await y.step('10:00');
  assert.equal(y.z.sent.length, 1, 'no new order while one is unknown');
  y.svc.stop();
  const again = rig(t, { dir: y.dir, zerodha: y.z });
  await again.step('10:05', 1000);
  assert.match(again.events().join('\n'), /never received/);
  const w = rig(t); // the answer to the stop order gets lost
  w.onSleep = () => (w.z.lose = 'after');
  await w.step('10:00');
  await w.step('10:05', 1026);
  await w.step('10:06', 1026);
  assert.deepEqual([w.agent.history()[0].exit_reason, w.z.held, w.z.orders.length], ['TARGET', 0, 2]);
});

test('Zerodha refuses: nothing is recorded as bought, and a refused stop is placed again or sold at once', async t => {
  const x = rig(t);
  x.z.refuse = () => true;
  await x.step('10:00');
  assert.deepEqual([x.agent.store.trades().length, x.agent.pending().length], [0, 0]);
  assert.match(x.events().join('\n'), /nothing was bought. RMS/);
  const y = rig(t);
  y.z.refuse = o => o.order_type === 'SL-M';
  await y.step('10:00');
  assert.equal(y.radar.alerts.items.filter(a => a.title === 'Check TCS in Kite').length, 1);
  y.z.refuse = null;
  await y.step('10:01');
  assert.equal(y.z.orders.at(-1).status, 'TRIGGER PENDING');
  const w = rig(t);
  w.z.refuse = o => o.order_type === 'SL-M';
  await w.step('10:00');
  await w.step('10:01', 985);
  assert.deepEqual([w.agent.history()[0].exit_reason, w.z.held], ['STOP', 0]);
  const v = rig(t);
  await v.step('10:00');
  v.z.refuse = () => true;
  await v.step('10:05', 1026);
  assert.equal(v.agent.store.open().length, 1, 'a refused sale is never recorded as sold');
  v.z.refuse = null;
  await v.step('10:06', 1026);
  assert.equal(v.agent.history()[0].exit_reason, 'TARGET');
});

test('you sell in Kite, all or part: the app’s own stop follows, and never opens a new position', async t => {
  const x = rig(t);
  await x.step('10:00');
  x.z.held = 0;
  await x.step('10:01', 1005);
  assert.equal(x.agent.history()[0].exit_reason, 'OUTSIDE');
  assert.equal(x.z.orders[1].status, 'CANCELLED');
  const y = rig(t);
  await y.step('10:00');
  y.z.held -= 1;
  const left = y.z.held;
  await y.step('10:01', 1005);
  await y.step('10:02', 1005);
  assert.equal(y.z.orders.at(-1).quantity, left);
  await y.step('10:05', 985);
  assert.deepEqual([y.z.held, y.agent.store.open().length], [0, 0]);
});

test('no order book, no price move: it waits; other intraday positions or orders at Zerodha block a buy', async t => {
  const other = rig(t);
  other.z.held = 5;
  await other.step('10:00');
  assert.deepEqual([other.z.sent.length, other.agent.store.trades().length], [0, 0]);
  const x = rig(t);
  await x.step('10:00');
  const tool = x.z.tool;
  x.z.tool = async a => { if (a.mode === 'list') throw new Error('timeout'); return assert.fail('no order without the order book'); };
  await x.step('10:05', 1026);
  assert.equal(x.agent.store.open().length, 1);
  x.z.tool = tool;
  await x.step('10:06', 1026);
  assert.equal(x.agent.history()[0].exit_reason, 'TARGET');
});

test('real money needs three yeses: this computer, the owner’s switch, and Zerodha’s own permission', async t => {
  for (const live of ['false', '', '1']) {
    const x = rig(t, { live });
    await x.step('10:00');
    assert.deepEqual([x.asked, x.z.sent.length], [0, 0]);
    assert.match(x.agent.status().blocked, /switched off on this computer/);
    assert.throws(() => x.agent.setEnabled(true, true), /switched off/);
    await assert.rejects(x.agent.askPermission(), /switched off/);
  }
  const old = rig(t, { keep: true });
  old.svc.store.setSetting('agent', { enabled: true, capital: 10000, options: true });
  old.svc.stop();
  const y = rig(t, { dir: old.dir });
  const { TradingAgent } = require('../src/agent/agent');
  const fresh = new TradingAgent(y.svc, { dir: y.dir, live: 'true' });
  assert.deepEqual([fresh.settings.enabled, fresh.settings.options, fresh.settings.capital], [false, false, undefined], 'on for paper money is not on for real money');
  assert.throws(() => fresh.setEnabled(true), /confirm there/);
  assert.equal(fresh.setEnabled(true, true).settings.enabled, true);

  const z = rig(t);
  z.z.permitted = false;
  await z.step('10:00');
  assert.deepEqual([z.agent.store.trades().length, z.z.sent.length], [0, 0]);
  z.svc.state.stocksBySymbol.set('TCS', { symbol: 'TCS', ltp: 1000 });
  assert.deepEqual(await z.agent.askPermission(), { allowed: false, url: 'https://mcp.kite.trade/approve/a' });
  const [o] = z.z.sent;
  assert.deepEqual([o.quantity, o.price, o.validity, o.order_type], [1, 950, 'IOC', 'LIMIT'], 'an order that cannot trade');
  z.z.permitted = true;
  assert.deepEqual(await z.agent.askPermission(), { allowed: true, url: null });
  assert.equal(z.z.sent.length, 1);
});

test('Zerodha developer: login, orders in Zerodha’s own form, and what each answer means', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ob-kite-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let clock = 1e12;
  let answer = () => ({ access_token: 'tok', user_id: 'AB1', user_name: 'A' });
  const sent = [];
  const reply = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  const make = (keys = { key: 'apikey12', secret: 'secret12' }) => new KiteConnect({
    file: path.join(dir, 'k.json'), keys: () => keys, now: () => clock,
    fetch: async (url, o) => { sent.push({ url, method: o.method, auth: o.headers.Authorization, body: Object.fromEntries(new URLSearchParams(o.body)) }); const a = answer(); return a instanceof Response ? a : reply(200, { status: 'success', data: a }); },
  });
  assert.throws(() => make({ key: '', secret: '' }).start(), /Save your API key/);
  const k = make();
  const state = () => new URLSearchParams(new URL(k.start()).searchParams.get('redirect_params')).get('state');
  await assert.rejects(k.finish({ request_token: 'request12' }), /not started here/);
  state();
  await assert.rejects(k.finish({ request_token: 'request12', state: 'other' }), /not started here/);
  let s = state();
  clock += 11 * 60000;
  await assert.rejects(k.finish({ request_token: 'request12', state: s }), /took too long/);
  assert.equal(sent.length, 0);
  s = state();
  await k.finish({ request_token: 'request12', state: s });
  assert.equal(sent[0].body.checksum, require('node:crypto').createHash('sha256').update('apikey12request12secret12').digest('hex'));
  assert.ok(!JSON.stringify(sent).includes('secret12'));
  assert.equal(fs.statSync(path.join(dir, 'k.json')).mode & 0o777, 0o600);
  assert.ok(make().connected, 'survives a restart');
  assert.equal(make({ key: 'otherkey', secret: 'x' }).connected, false, 'a login belongs to its key');

  const b = new ZerodhaBroker(() => k, () => true);
  answer = () => ({ order_id: '77' });
  assert.equal(await b.place({ symbol: 'M&M', side: 'BUY', qty: 2, type: 'LIMIT', price: 100.05, validity: 'IOC', tag: 'TR1' }), '77');
  const last = () => sent.at(-1);
  assert.deepEqual([last().method, last().url, last().auth], ['POST', 'https://api.kite.trade/orders/regular', 'token apikey12:tok']);
  assert.deepEqual(last().body, { exchange: 'NSE', tradingsymbol: 'M&M', transaction_type: 'BUY', quantity: '2', product: 'MIS', order_type: 'LIMIT', price: '100.05', validity: 'IOC', tag: 'TR1' });
  await b.sellNow('77', 2);
  assert.deepEqual([last().method, last().url, last().body], ['PUT', 'https://api.kite.trade/orders/regular/77', { quantity: '2', order_type: 'MARKET', validity: 'DAY', market_protection: '-1' }]);
  await b.cancel('77');
  assert.equal(last().method, 'DELETE');
  const n = sent.length;
  await assert.rejects(k.ordersTool({ mode: 'place' }), /only the AI Trader/);
  assert.equal(sent.length, n);
  for (const [status, type, message, refused] of [[400, 'InputException', 'Bad price', true], [403, 'PermissionException', 'IP not allowed', true], [429, 'NetworkException', 'Too many requests', true], [503, 'NetworkException', 'OMS down', false], [502, 'DataException', 'x', false], [500, 'OrderException', 'Gateway timed out', false]]) {
    answer = () => reply(status, { status: 'error', error_type: type, message });
    await assert.rejects(b.cancel('77'), e => Boolean(e.refused) === refused && e.message === message, type);
  }
  assert.ok(k.connected);
  answer = () => reply(403, { status: 'error', error_type: 'TokenException', message: 'Invalid token' });
  assert.equal(await b.permitted(), false);
  assert.equal(k.connected, false, 'the morning after');
  assert.ok(!fs.existsSync(path.join(dir, 'k.json')));
});

test('Zerodha developer: a whole trade goes that way only, and the test order buys nothing', async t => {
  const x = rig(t);
  const { z } = x;
  const kite = { configured: true, connected: true, session: { name: 'A' }, ordersTool: (...a) => z.tool(...a), fetchPositions: async () => [{ product: 'MIS', tradingsymbol: 'TCS', quantity: z.held }], forget() { this.connected = false; }, start: () => 'https://kite.zerodha.com/x' };
  x.agent.kite = kite;
  x.radar.client.ordersTool = x.radar.client.fetchPositions = async () => assert.fail('the other connection sends no orders now');
  x.svc.state.stocksBySymbol.set('TCS', { symbol: 'TCS', ltp: 1000 });
  x.time = at('09:45');
  const r = await x.agent.testOrder();
  assert.deepEqual([r.ok, z.held], [true, 0]);
  await x.step('10:00');
  await assert.rejects(x.agent.testOrder(), /open position/);
  assert.throws(() => x.agent.saveKite({ key: 'newkey123', secret: 'newsecret' }), /open/);
  await x.step('10:05', 1026);
  assert.deepEqual([x.agent.history()[0].exit_reason, z.held], ['TARGET', 0]);
  assert.throws(() => x.agent.saveKite({ key: 'a b', secret: 'newsecret' }), /exactly/);
  kite.finish = async () => ({ user: 'ZZ9' });
  x.radar.client.getStatus = () => ({ user: { userId: 'AB1' } });
  await assert.rejects(x.agent.finishKite({}), /different Zerodha account/);
  assert.equal(kite.connected, false);
  assert.deepEqual(await x.agent.askPermission(), { allowed: false, url: 'https://kite.zerodha.com/x' });
  assert.ok(!JSON.stringify(x.agent.status()).match(/secret|access_token/i));
});

test('strength rule: buys the strongest rising stock that fits, without asking Claude, who then watches it', async t => {
  const x = rig(t);
  x.agent.updateSettings({ buy_rule: 'strength', exit_mode: 'percent', profit_pct: 5, loss_pct: 3 });
  const strong = (symbol, more) => setup({ id: `${symbol}-strength-1`, symbol, key: `NSE:${symbol}`, label: symbol, strategy: 'strength', reasons: ['Rising with strength 90'], ...more });
  x.setups = [strong('BIG', { entry: 50000, reference: 50000, score: 99 }), strong('TCS', { score: 90 }), strong('INFY', { score: 80 })];
  x.answer = new Error('Claude is down');
  await x.step('10:00');
  const [open] = x.agent.store.open();
  assert.deepEqual([open.symbol, x.asked, open.decision_id, open.why], ['TCS', 0, null, 'Rising with strength 90, over your minimum']);
  assert.ok(open.risk <= 100 && x.z.sent[1].order_type === 'SL-M');
  x.answer = { entry_id: null, confidence: 80, reason: 'Turned', exit_ids: [open.id], market_view: 'Down' };
  await x.step('10:20');
  await x.step('10:21');
  assert.equal(x.agent.history()[0].exit_reason, 'CLAUDE');
  const y = rig(t); // orders that buy nothing are not repeated all day
  y.agent.updateSettings({ buy_rule: 'strength' });
  y.setups = [strong('TCS')];
  y.z.refuse = () => true;
  for (const time of ['10:00', '10:05', '10:10', '10:15']) await y.step(time);
  assert.equal(y.z.sent.length, 2);
  assert.match(JSON.stringify(y.agent.log().checks[0].result.checks), /2 orders today bought nothing/);
  for (const bad of [{ min_strength: 20 }, { min_strength: 65.5 }, { buy_rule: 'all' }]) assert.throws(() => y.agent.updateSettings(bad), e => e.status === 400);
});

const many = (t, symbols, settings = {}) => {
  const x = rig(t);
  x.agent.updateSettings({ buy_rule: 'strength', exit_mode: 'percent', profit_pct: 5, loss_pct: 3, max_open: 3, daily_loss_pct: 5, ...settings });
  x.prices = Object.fromEntries(symbols.map(s => [s, 100]));
  x.setups = symbols.map((symbol, i) => setup({ id: `${symbol}-strength-1`, symbol, key: `NSE:${symbol}`, label: symbol, strategy: 'strength', reasons: ['Rising'], entry: 100, reference: 100, score: 99 - i }));
  x.held = () => x.agent.store.open().map(o => o.symbol).sort();
  x.stops = () => x.z.orders.filter(o => o.status === 'TRIGGER PENDING').map(o => o.tradingsymbol).sort();
  return x;
};

test('several stocks at once: the wallet is shared out, each has its own stop, and each is sold on its own', async t => {
  const x = many(t, ['A', 'B', 'C', 'D']);
  await x.step('10:00');
  assert.deepEqual([x.held(), x.stops(), x.asked], [['A', 'B', 'C'], ['A', 'B', 'C'], 0]);
  const cost = x.agent.store.open().map(o => o.qty * o.entry);
  assert.ok(cost.every(c => c > 2900 && c <= 10000 / 3) && x.agent.account().cash >= 0, 'an equal share each, no leverage');
  x.quoted = 0;
  await x.agent.watch();
  assert.equal(x.quoted, 1, 'one price request for all of them');
  x.prices.A = 106; // over +5%
  x.prices.B = 96; // under -3%
  const { setups } = x;
  x.setups = [];
  await x.step('10:02');
  assert.deepEqual(x.held(), ['C']);
  assert.deepEqual(x.agent.history().map(h => [h.symbol, h.exit_reason]).sort(), [['A', 'TARGET'], ['B', 'STOP']]);
  x.setups = setups;
  await x.step('10:05'); // room again: D is next; A and B were traded today
  assert.deepEqual(x.held(), ['C', 'D']);
  await x.step('15:16');
  assert.deepEqual([x.held(), x.stops(), Object.values(x.z.by)], [[], [], [0, 0, 0, 0]]);
});

test('cheapest first: many shares of a low price, and never one share that costs more than its part of the wallet', async t => {
  const x = many(t, ['BIG', 'MID', 'LOW'], { prefer: 'cheap', max_open: 3 });
  Object.assign(x, { wallet: 500 });
  x.agent.base = 500;
  x.prices = { BIG: 300, MID: 90, LOW: 20 };
  x.setups.forEach(s => Object.assign(s, { entry: x.prices[s.symbol], reference: x.prices[s.symbol] }));
  x.setups.sort((a, b) => a.entry - b.entry); // as findTrades does
  await x.step('10:00');
  assert.deepEqual(x.agent.store.open().map(o => [o.symbol, o.qty]).sort(), [['LOW', 7], ['MID', 1]]);
  for (const [symbol, ltp, score] of [['BIG', 300, 99], ['MID', 90, 80], ['LOW', 20, 70], ['TINY', 10, 66]]) {
    x.radar.results.set(symbol, { kind: 'stock', symbol, name: symbol, ltp, score, bias: 'bullish', atr: ltp / 100, change_pct: 1, rvol: 1, mtf: {} });
    x.svc.state.stocksBySymbol.set(symbol, { symbol, ltp });
  }
  const n = x.agent.nextBuys();
  assert.deepEqual([n.next.symbol, n.list.map(r => r.symbol)], ['TINY', ['TINY', 'LOW', 'MID', 'BIG']]);
  assert.match(n.list[3].why.join(), /Too expensive: one share is ₹300/);
  x.radar.results.delete('TINY');
  assert.match(x.agent.nextBuys().why_none, /^3 rising stocks are over strength 65: 1 too expensive.*2 held now.*Each of up to 3 stocks gets about ₹167/);
  assert.throws(() => x.agent.updateSettings({ prefer: 'big' }), e => e.status === 400);
});

test('today: profit, loss, tax and result add up, and a restart keeps the buys and sells in the alerts', async t => {
  const x = many(t, ['A', 'B', 'C']);
  await x.step('10:00');
  Object.assign(x.prices, { A: 106, B: 96 });
  x.setups = [];
  await x.step('10:02');
  const { today: d } = x.agent.status();
  assert.deepEqual([d.trades, d.finished, d.won, d.lost, d.held], [3, 2, 1, 1, 1]);
  assert.ok(d.profit > 0 && d.loss < 0 && d.charges > 0);
  assert.equal(Math.round((d.profit + d.loss - d.charges) * 100), Math.round(d.net * 100));
  const { alerts } = x.radar;
  const before = alerts.items.map(a => [a.type, a.title, a.text, a.dir]);
  assert.equal(before.length, 5);
  alerts.items = [];
  let sent = 0;
  alerts.onAlert = () => sent++;
  x.agent.reconcile();
  assert.deepEqual([alerts.items.map(a => [a.type, a.title, a.text, a.dir]).sort(), sent], [before.sort(), 0]);
  for (let i = 0; i < 400; i++) alerts.add('X', 'zone', 'z', '', 0, true);
  assert.equal(alerts.since(0).filter(a => a.type.startsWith('agent')).length, 5, 'market alerts never push the trades out');
});

test('a sold stock is bought again the same day on a new signal, never while it is held, and the losses in a row still stop it', async t => {
  const x = many(t, ['A'], { retrade: true });
  const signal = n => (x.setups = [{ ...x.setups[0], id: `A-strength-${n}`, entry: x.prices.A, reference: x.prices.A }]);
  await x.step('10:00');
  signal(2);
  await x.step('10:05');
  assert.equal(x.agent.store.trades().length, 1, 'still held');
  x.prices.A = 106;
  await x.step('10:07');
  assert.deepEqual(x.held(), []);
  signal(3);
  await x.step('10:10');
  assert.deepEqual([x.held(), x.agent.store.trades().length], [['A'], 1 + 1], 'bought again at the new price');
  assert.equal(x.stops().join(), 'A');
  for (const [n, sell, buy] of [[4, '10:12', '10:15'], [5, '10:17', '10:20']]) {
    x.prices.A *= 0.96;
    await x.step(sell);
    signal(n);
    await x.step(buy);
  }
  assert.deepEqual([x.held(), x.agent.account().lossesInRow, x.agent.store.trades().length], [[], 2, 3]);
  assert.throws(() => x.agent.updateSettings({ retrade: 'maybe' }), e => e.status === 400);
  assert.equal(x.agent.updateSettings({ retrade: 'false' }).settings.retrade, false);
});

test('1% profit and 3% loss: saved, bought, sold at +1%; and at 15:15 everything is sold even without a price', async t => {
  const x = many(t, ['A', 'B'], { profit_pct: 1, loss_pct: 3, min_rr: 0.2 });
  await x.step('10:00');
  assert.deepEqual(x.held(), ['A', 'B']);
  assert.deepEqual(x.agent.store.open().map(o => [o.stop, o.target]), [[97.05, 101.05], [97.05, 101.05]]);
  x.setups = [];
  x.prices.A = 101.2;
  await x.step('10:02');
  assert.deepEqual([x.held(), x.agent.history()[0].exit_reason], [['B'], 'TARGET']);
  assert.ok(x.agent.history()[0].net > 0, 'still a profit after charges');
  x.noPrice = 'NSE:B';
  await x.step('15:14');
  assert.deepEqual(x.held(), ['B']);
  await x.step('15:15');
  assert.deepEqual([x.held(), x.stops(), x.agent.history()[0].exit_reason], [[], [], 'EOD']);
});

test('after a restart with a stock held, the wallet still counts money added today', async t => {
  const x = many(t, ['A']);
  await x.step('10:00');
  x.agent.base = undefined;
  x.radar.client.fetchFunds = async () => ({ net: 436.74, cash: 436.74, opening: 99.4, used: 61.86 });
  await x.agent.refreshFunds();
  assert.equal(x.agent.base, 498.6);
});

test('several stocks at once: trouble with one leaves the others watched, also while an order is being sent', async t => {
  const x = many(t, ['A', 'B']);
  await x.step('10:00');
  x.noPrice = 'NSE:A';
  x.prices.B = 106;
  x.agent.sending = true;
  await x.step('10:02');
  x.agent.sending = false;
  assert.deepEqual([x.held(), x.stops()], [['A'], ['A']], 'B reached its target');
  x.answer = { entry_id: null, confidence: 80, reason: 'Turned', exit_ids: [x.agent.store.open()[0].id], market_view: '' };
  x.setups = [];
  await x.step('10:20');
  await x.step('10:21');
  assert.deepEqual([x.held(), x.asked], [[], 1]);
});

test('several stocks at once: all stops together stay inside the daily limit, and a foreign position stops new buys', async t => {
  const x = many(t, ['A', 'B', 'C'], { daily_loss_pct: 2.3 }); // ₹230 a day, about ₹100 each
  await x.step('10:00');
  assert.deepEqual(x.held(), ['A', 'B', 'C']);
  const [first, , last] = x.agent.store.open().sort((p, q) => q.qty - p.qty);
  assert.ok(last.qty < first.qty / 2, 'the third gets only the shares that still fit');
  const s = x.agent.riskState();
  assert.ok(s.dayWorst < -150 && s.dayWorst >= -230 && s.dayPnl > -30);
  const y = many(t, ['A', 'B']);
  const second = y.setups.pop();
  await y.step('10:00');
  y.setups = [second];
  y.z.by.OTHER = 5;
  await y.step('10:05');
  assert.deepEqual(y.held(), ['A']);
  assert.match(y.events().join(), /did not open/);
  delete y.z.by.OTHER;
  await y.step('10:10');
  assert.deepEqual(y.held(), ['A', 'B']);
  for (const v of [0, 11, 2.5]) assert.throws(() => y.agent.updateSettings({ max_open: v }), e => e.status === 400);
});

test('next buy: the stock in line, and the reason for every strong stock that is not bought', async t => {
  const x = rig(t);
  x.wallet = x.agent.base = 499.4;
  x.agent.updateSettings({ buy_rule: 'strength', exit_mode: 'percent', profit_pct: 5, loss_pct: 3 });
  const add = (symbol, ltp, score, bias = 'bullish') => {
    x.radar.results.set(symbol, { kind: 'stock', symbol, name: symbol, ltp, score, bias, atr: ltp / 100, change_pct: 1, rvol: 1, mtf: {} });
    x.svc.state.stocksBySymbol.set(symbol, { symbol, ltp });
  };
  add('DEAR', 1800, 90); add('CHEAP', 55, 80); add('ALSO', 20, 70); add('WEAK', 20, 65); add('DOWN', 20, 99, 'bearish');
  x.time = at('10:00');
  let n = x.agent.nextBuys();
  assert.deepEqual([n.next.symbol, n.over, n.falling, n.waiting], ['CHEAP', 3, 1, []]);
  const why = s => n.list.find(r => r.symbol === s).why.join();
  assert.match(why('DEAR'), /Too expensive: one share is ₹1,800, which needs a wallet of about ₹5,\d{3}/);
  assert.deepEqual([why('CHEAP'), why('ALSO')], ['', '']);
  assert.match(why('WEAK'), /Strength 65 is not over 65/);
  assert.equal(n.list.some(r => r.symbol === 'DOWN'), false);
  x.agent.settings.enabled = false;
  x.agent.ordersAllowed = false;
  x.time = at('08:00');
  n = x.agent.nextBuys();
  assert.match(n.waiting.join(), /switched off.*developer login is missing.*market is closed/);
  await x.step('08:00');
  assert.equal(x.z.sent.length, 0, 'looking never buys');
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
  const r = replayAccount([0, 1, 2, 3].map(lose), { ...DEFAULTS, max_price: 5000, max_losses: 2 });
  assert.ok(r.n <= 2 && r.net >= -200 && r.net < 0 && r.cost > 0);
  assert.equal(replayAccount([0, 1].map(lose), DEFAULTS).n, 0, 'not under the price limit of ₹300');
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
  for (const back of ['/api/kite/callback', '/zerodha/callback']) { // both addresses finish a developer login
    let got;
    x.agent.finishKite = async q => { got = q; };
    const r = await fetch(`${base}${back}?action=login&type=login&status=success&request_token=abc12345&state=s1`, { redirect: 'manual' });
    assert.deepEqual([r.status, r.headers.get('location'), got], [303, '/app/settings?kite=done#kiteSection', { request_token: 'abc12345', state: 's1' }], back);
  }
  for (const u of ['status', 'next', 'offers', 'history', 'log', 'backtest', 'chat']) assert.equal((await fetch(`${base}/api/agent/${u}`)).status, 200, u);
  assert.match(await (await fetch(`${base}/api/agent/history.csv`)).text(), /TCS/);
  for (const bad of [{ risk_pct: 5 }, { max_trades: 1.5 }, { model: 'gpt' }, { model: 'toString' }]) assert.equal((await post('/api/agent/settings', bad)).status, 400, JSON.stringify(bad));
  assert.equal((await (await post('/api/agent/settings', { risk_pct: 0.5 })).json()).settings.risk_pct, 0.5);
  assert.equal((await post('/api/agent/enabled', { on: true }, { Origin: 'https://evil.example' })).status, 403);
  assert.equal((await (await post('/api/agent/stop', { on: true })).json()).killed, true);
});

test('your margins: bought, then sold at +3% or −1.5% of the price really paid; shorts are mirrored; options keep their own exits', async t => {
  const x = rig(t);
  x.agent.updateSettings({ exit_mode: 'percent', profit_pct: 3, loss_pct: 1.5 });
  await x.step('10:00');
  const [open] = x.agent.store.open();
  const near = (a, b) => assert.ok(Math.abs(a - b) < 0.051, `${a} is not ${b}`);
  near(open.target, toTick(open.entry * 1.03, 0.05, 1));
  near(open.stop, toTick(open.entry * 0.985, 0.05, 1));
  await x.step('10:05', open.entry * 1.029);
  assert.equal(x.agent.store.open().length, 1, 'not before the margin');
  await x.step('10:06', open.entry * 1.0305);
  assert.equal(x.agent.history()[0].exit_reason, 'TARGET');
  const y = rig(t);
  y.agent.updateSettings({ exit_mode: 'percent', profit_pct: 3, loss_pct: 1.5 });
  y.setups = [setup({ dir: -1, stop: 1010, target: 975 })];
  await y.step('10:00');
  const [short] = y.agent.store.open();
  near(short.target, toTick(short.entry * 0.97, 0.05, -1));
  near(short.stop, toTick(short.entry * 1.015, 0.05, -1));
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

test('price limit: by itself it buys only stocks under ₹300 and sells them again; the Buy button is the user’s own pick', async t => {
  const x = many(t, ['OVER', 'EDGE', 'UNDER'], { max_price: 300 });
  x.prices = { OVER: 450, EDGE: 300, UNDER: 299 };
  x.setups.forEach(s => Object.assign(s, { entry: x.prices[s.symbol], reference: x.prices[s.symbol] }));
  await x.step('10:00');
  assert.deepEqual([x.held(), x.stops()], [['UNDER'], ['UNDER']]);
  for (const [symbol, ltp] of Object.entries(x.prices)) {
    x.radar.results.set(symbol, { kind: 'stock', symbol, name: symbol, ltp, score: 90, bias: 'bullish', atr: ltp / 100, change_pct: 1, rvol: 1, mtf: {} });
    x.svc.state.stocksBySymbol.set(symbol, { symbol, ltp });
  }
  assert.match(x.agent.nextBuys().list.find(r => r.symbol === 'EDGE').why.join(), /^Over your price limit: it buys only stocks under ₹300$/);
  assert.equal((await x.agent.buyOne('OVER')).ok, true);
  x.prices.UNDER = 299 * 1.06;
  x.setups = [];
  await x.step('10:02');
  assert.deepEqual([x.held(), x.agent.history()[0].symbol, x.agent.history()[0].exit_reason], [['OVER'], 'UNDER', 'TARGET']);
  const y = many(t, ['RUN'], { max_price: 300 }); // under the limit at the signal, over it at the order
  y.prices = { RUN: 300.5 };
  Object.assign(y.setups[0], { entry: 299.5, reference: 299.5 });
  await y.step('10:00');
  assert.equal(y.z.sent.length, 0);
  assert.match(y.events().join(), /REFUSED RUN: under your price limit/);
  assert.throws(() => y.agent.updateSettings({ max_price: 5 }), e => e.status === 400);
});

test('settings saved before real money: a limit that blocks every trade is repaired once, and it still starts switched off', async t => {
  const x = rig(t);
  const old = { enabled: true, min_rr: 1.5, max_trades: 2, risk_pct: 1 }; // as the paper trader saved them
  x.svc.store.setSetting('agent', old);
  const make = () => new x.agent.constructor(x.svc, { dir: x.dir, live: 'true' });
  const a = make();
  assert.deepEqual([a.settings.min_rr, a.settings.max_trades, a.settings.max_price, a.settings.enabled, a.impossible()], [0.2, 10, 100000, false, null]);
  assert.match(x.events().join(), /changed from 1.5 to 0.2/);
  const n = x.events().length;
  assert.equal(make().settings.min_rr, 0.2);
  assert.equal(x.events().length, n, 'told once');
  Object.assign(x.agent.settings, { exit_mode: 'percent', profit_pct: 1, loss_pct: 3, min_rr: 1.5 });
  await x.step('10:00');
  assert.match(x.agent.activity, /no trade would ever pass/);
  assert.match(x.agent.nextBuys().waiting.join(), /no trade would ever pass/);
});

test('losses in a row: the old default of 2 becomes 5 once, 2 chosen afterwards stays, and the daily limit still ends the day', async t => {
  const x = rig(t);
  x.svc.store.setSetting('agent', { enabled: true, real_money: true, max_losses: 2, daily_loss_pct: 2 });
  const make = () => new x.agent.constructor(x.svc, { dir: x.dir, live: 'true' });
  const a = make();
  assert.deepEqual([a.settings.max_losses, a.settings.daily_loss_pct, a.settings.enabled], [5, 4, true]);
  a.updateSettings({ max_losses: 2 });
  assert.equal(make().settings.max_losses, 2);
  const y = many(t, ['A', 'B', 'C', 'D', 'E'], { max_losses: 5, max_open: 1, daily_loss_pct: 2, retrade: false });
  const mins = ['10:00', '10:10', '10:20', '10:30', '10:40'];
  for (const [i, m] of mins.entries()) {
    await y.step(m);
    const [o] = y.agent.store.open();
    if (o) y.prices[o.symbol] = 96.5;
    y.setups = y.setups.filter(s => s.symbol !== o?.symbol);
    await y.step(`10:${i}5`);
  }
  const { day0, closed } = y.agent.account();
  assert.ok(closed.length >= 1 && closed.length < 5 && day0 > -260, `${closed.length} losses, ${day0}`);
});

test('breakout rule: code trades it without Claude, long or short, with its own stop and target and the price limit', async t => {
  const x = many(t, ['UP', 'DOWN', 'DEAR'], { buy_rule: 'breakout', max_price: 300 });
  const b = (symbol, dir, entry) => setup({ id: `${symbol}-breakout-1`, symbol, key: `NSE:${symbol}`, label: symbol, dir, entry, reference: entry, stop: entry * (1 - dir * 0.01), target: entry * (1 + dir * 0.02), reasons: ['First close beyond the opening range'] });
  x.prices = { UP: 200, DOWN: 100, DEAR: 500 };
  x.setups = [b('DOWN', -1, 100), b('UP', 1, 200), b('DEAR', 1, 500)];
  await x.step('10:00');
  const open = Object.fromEntries(x.agent.store.open().map(o => [o.symbol, [o.dir, o.stop, o.target, o.decision_id]]));
  assert.deepEqual([open, x.asked], [{ UP: [1, 198, 204, null], DOWN: [-1, 101, 98, null] }, 0]);
  x.setups = [];
  Object.assign(x.prices, { UP: 204.5, DOWN: 97.8 });
  await x.step('10:02');
  assert.deepEqual(x.agent.history().map(h => [h.symbol, h.exit_reason, h.net > 0]).sort(), [['DOWN', 'TARGET', true], ['UP', 'TARGET', true]]);
  assert.deepEqual(Object.values(x.z.by), [0, 0]);
  assert.equal(x.agent.impossible({ ...x.agent.settings, min_rr: 5 }), null);
});

test('more trades a day: old settings move to rising stocks plus breakouts once; a chosen rule stays', async t => {
  const x = rig(t);
  const make = saved => {
    if (saved) x.svc.store.setSetting('agent', saved);
    return new x.agent.constructor(x.svc, { dir: x.dir, live: 'true' });
  };
  const a = make({ enabled: true, real_money: true, buy_rule: 'strength', max_open: 5, max_trades: 2, max_losses: 5, limits_v: 2 });
  const got = s => [s.buy_rule, s.max_open, s.max_trades, s.enabled, s.daily_loss_pct];
  assert.deepEqual(got(a.settings), ['mix', 7, 10, true, 4]);
  a.updateSettings({ buy_rule: 'strength', max_open: 5 });
  assert.deepEqual(got(make().settings), ['strength', 5, 10, true, 4]);
  assert.equal(make({ real_money: true, buy_rule: 'breakout', max_open: 3 }).settings.buy_rule, 'breakout');
});

test('little room under the daily loss limit: fewer shares, and all stops together still fit', async t => {
  const x = many(t, ['A', 'B', 'C', 'D', 'E', 'F', 'G'], { buy_rule: 'mix', profit_pct: 1, min_rr: 0.2, max_open: 7, max_trades: 10, risk_pct: 1, daily_loss_pct: 2, prefer: 'cheap' });
  await x.step('10:00');
  const open = x.agent.store.open();
  assert.ok(open.length >= 5, `${open.length} bought`);
  assert.ok(open.at(-1).qty !== open[0].qty || open.length === 7);
  assert.ok(-x.agent.account().dayWorst <= 200 + 5, `worst ${x.agent.account().dayWorst}`);
  assert.ok(x.agent.account().cash >= 0);
});

test('rising stocks and breakouts: found by the real search, short only when chosen', async t => {
  const { findTrades } = Object.getPrototypeOf(rig(t).agent);
  const day = at('09:15') / 1000;
  const candles = dir => {
    const out = [];
    for (let d = 9; d >= 1; d--) for (let i = 0; i < 75; i++) { const p = 100 + dir * ((9 - d) * 0.5 + i * 0.006); out.push({ t: day - d * 86400 + i * 300, o: p, h: p + 0.1, l: p - 0.1, c: p, v: 1000 }); }
    const p = 100 + dir * 4.5;
    for (let i = 0; i < 3; i++) out.push({ t: day + i * 300, o: p, h: p + 0.2, l: p - 0.2, c: p, v: 1000 });
    out.push({ t: day + 900, o: p, h: p + (dir > 0 ? 1.1 : 0.1), l: p - (dir > 0 ? 0.1 : 1.1), c: p + dir, v: 5000 });
    return out;
  };
  const run = buy_rule => findTrades.call({ settings: { ...DEFAULTS, stocks: true, options: false, buy_rule, min_strength: 50 }, service: { state: { stocksBySymbol: new Map([['UP', 1], ['DOWN', -1]]) } }, radar: { stockInput: dir => ({ symbol: dir > 0 ? 'UP' : 'DOWN', kind: 'stock', candles: candles(dir) }), results: new Map(), extras: new Map() } }, day + 1200);
  const names = async rule => (await run(rule)).map(s => `${s.symbol} ${s.strategy} ${s.dir}`).sort();
  const [mix, short, only] = [await names('mix'), await names('mixshort'), await names('breakout')];
  assert.deepEqual(only, ['DOWN breakout -1', 'UP breakout 1']);
  assert.ok(mix.includes('UP breakout 1') && !mix.some(s => s.includes('-1')), mix.join());
  assert.ok(short.includes('DOWN breakout -1') && short.includes('UP breakout 1'), short.join());
});

test('a small wallet is split over fewer stocks, never over the user’s own number', () => {
  const { slots, walletFor } = require('../src/agent/risk');
  assert.deepEqual([300, 500, 1000, 1500, 1800, 50000].map(w => slots(DEFAULTS, w)), [3, 4, 5, 6, 7, 7]);
  assert.equal(slots({ ...DEFAULTS, max_open: 2 }, 50000), 2);
  for (const entry of [30, 120, 299]) {
    const t = withMargins({ kind: 'stock', dir: 1, entry, lot: 1 }, DEFAULTS);
    const w = walletFor(t, DEFAULTS, '2026-12-24');
    assert.ok(size(t, { equity: w, cash: w, cfg: DEFAULTS, day: '2026-12-24' }).qty >= 1, `₹${entry} needs ₹${w}`);
  }
});

test('the whole wallet: ₹500 buys a ₹500 share, or as many of a cheaper one as fit; one stock at a time, then the next', async t => {
  const x = many(t, ['BIG', 'OVER', 'NEXT'], { full_wallet: true, prefer: 'strong', profit_pct: 1, loss_pct: 3, min_rr: 0.2, max_open: 7, daily_loss_pct: 4, max_trades: 10 });
  x.wallet = x.agent.base = 500;
  x.quote = { spread: 0 };
  x.prices = { OVER: 501, BIG: 499.9, NEXT: 120 };
  x.setups = ['OVER', 'BIG', 'NEXT'].map((s, i) => setup({ id: `${s}-strength-1`, symbol: s, key: `NSE:${s}`, label: s, strategy: 'strength', entry: x.prices[s], reference: x.prices[s], score: 99 - i }));
  await x.step('10:00');
  const held = () => x.agent.store.open().map(o => [o.symbol, o.qty]);
  assert.deepEqual([held(), x.stops()], [[['BIG', 1]], ['BIG']]);
  assert.match(x.agent.waits(x.agent.riskState()).join(), /one stock with the whole wallet/);
  x.prices.BIG = 506;
  await x.step('10:05');
  assert.equal(x.agent.history()[0].exit_reason, 'TARGET');
  await x.step('10:10');
  assert.deepEqual(held(), [['NEXT', 4]]);
  assert.ok(-x.agent.account().dayWorst <= 500 * 0.04);
  assert.equal(size(withMargins({ kind: 'stock', dir: 1, entry: 500, lot: 1 }, LIVE), { equity: 500, cash: 500, cfg: LIVE, day: '2026-12-24' }).qty, 1);
});

test('the whole wallet: after a full loss the day has no room for another, and old settings change once', async t => {
  const x = many(t, ['A', 'B'], { full_wallet: true, prefer: 'strong', profit_pct: 1, loss_pct: 3, min_rr: 0.2, daily_loss_pct: 4, max_losses: 5 });
  x.wallet = x.agent.base = 500;
  x.prices = { A: 490, B: 480 };
  x.setups.forEach(s => Object.assign(s, { entry: x.prices[s.symbol], reference: x.prices[s.symbol] }));
  await x.step('10:00');
  x.prices.A = 474;
  await x.step('10:02');
  await x.step('10:05');
  await x.step('10:10');
  assert.deepEqual([x.held(), x.agent.history().length], [[], 1]);
  const make = saved => { if (saved) x.svc.store.setSetting('agent', saved); return new x.agent.constructor(x.svc, { dir: x.dir, live: 'true' }); };
  const got = a => [a.settings.full_wallet, a.settings.prefer, a.settings.max_price, a.settings.daily_loss_pct, a.settings.weekly_loss_pct];
  const a = make({ enabled: true, real_money: true, prefer: 'cheap', max_price: 300, daily_loss_pct: 2, weekly_loss_pct: 5, limits_v: 3 });
  assert.deepEqual(got(a), [true, 'strong', 100000, 4, 5]);
  a.updateSettings({ full_wallet: 'false', daily_loss_pct: 2 });
  assert.deepEqual(got(make()), [false, 'strong', 100000, 2, 5]);
  assert.throws(() => a.updateSettings({ full_wallet: 'maybe' }), e => e.status === 400);
});

test('the most confident stock gets the whole wallet, whatever its price: 10 shares at ₹50, or 1 at ₹500', async t => {
  const buy = async scores => {
    const x = many(t, ['LOW', 'HIGH'], { full_wallet: true, prefer: 'strong', profit_pct: 1, loss_pct: 3, min_rr: 0.2, max_open: 7, daily_loss_pct: 4 });
    x.wallet = x.agent.base = 500;
    x.quote = { spread: 0 };
    x.prices = { LOW: 49.98, HIGH: 499.9 }; // the stand-in Zerodha fills 0.02% higher
    const found = Object.entries(scores).map(([symbol, score]) => setup({ id: `${symbol}-strength-1`, symbol, key: `NSE:${symbol}`, label: symbol, strategy: 'strength', entry: x.prices[symbol], reference: x.prices[symbol], score }));
    x.setups = found.sort((a, b) => b.score - a.score); // as findTrades does
    await x.step('10:00');
    return x.agent.store.open().map(o => [o.symbol, o.qty]);
  };
  assert.deepEqual(await buy({ LOW: 95, HIGH: 80 }), [['LOW', 10]]);
  assert.deepEqual(await buy({ LOW: 80, HIGH: 95 }), [['HIGH', 1]]);
});
