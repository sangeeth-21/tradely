'use strict';

/**
 * The Claude trader, on paper. Every finished 5-minute candle:
 *   signals.js finds setups -> risk.js drops what may not trade -> Claude picks one or none ->
 *   a fresh quote and the whole risk gate again -> the paper broker fills it.
 * Stops, targets and the 15:15 exit run every 2 seconds in plain code and never wait for Claude.
 * There is no live broker: nothing in this app can send an order to Zerodha.
 */
const fs = require('node:fs');
const path = require('node:path');
const { getMarketStatus, getISTParts, NSE_HOLIDAYS } = require('../market/hours');
const { findSignals, FIRST_ENTRY, LAST_ENTRY } = require('./signals');
const { evaluate, withMargins, marginExample, DEFAULTS, LIMITS, SLIPPAGE } = require('./risk');
const { readQuote, fill, fillExit, result, ENTRY_LIMIT } = require('./broker');
const { AgentStore } = require('./store');
const { r2 } = require('./fees');
const { AgentChat } = require('./chat');
const claude = require('./claude');
const { ClaudeLogin } = require('./claude-login');
const { Skills } = require('../skills');

const SETTINGS = { enabled: false, killed: false, stocks: true, options: true, model: 'claude-opus-5-6', min_confidence: 60, skills: [], ...DEFAULTS };
const TICK_MS = 5000;
const WATCH_MS = 2000; // while a position is open
const FLAT_BY = 15 * 60 + 15;
const LOGIN_ALERT_FROM = 8 * 60 + 30; // Zerodha ends its login every morning, and only the user can log in again
const CANDLE_WAIT = 12; // seconds after a candle closes, so its last price (quotes come every 10) is in
const MAX_SENT = 5; // setups shown to Claude at once
const MAX_CALLS = 80; // Claude requests a day: every candle of a session can have one
const REVIEW_MS = 15 * 60000; // Claude looks at an open position this often
const LATENCY_MS = 1000;
const PENDING = 'REQUESTED';

const SYSTEM = `You review intraday paper trades on India's NSE for a small account. Code has already found the setups and checked the risk limits; the numbers you get are the only facts you have.
Pick at most one setup, and only when it is clearly strong: the move, the 15-minute and 1-hour trend, volume, the index direction and the sector should support each other. Picking none is normal and usually right: in testing, the average setup lost money after charges.
You cannot change prices, quantity, stop or target. For an open position you may ask for an early exit when its reason to exist is gone; otherwise leave it to its stop and target.
Never invent data. Give the reason in one or two short plain sentences that name the numbers you used. confidence is 0 to 100.`;
const SCHEMA = {
  type: 'object', additionalProperties: false, required: ['entry_id', 'confidence', 'reason', 'exit_ids', 'market_view'],
  properties: {
    entry_id: { type: ['string', 'null'], description: 'id of the setup to trade, or null' }, confidence: { type: 'integer', description: '0 to 100' }, reason: { type: 'string' },
    exit_ids: { type: 'array', items: { type: 'integer' }, description: 'ids of open positions to close now' }, market_view: { type: 'string', description: 'one sentence on the market' },
  },
};
/** The rules, then the skills chosen on the Skills page. They are advice on judging a setup: every limit stays in risk.js. */
const withSkills = list => (list.length ? `${SYSTEM}

The skills below are extra checks the user chose for judging setups and open positions. The rules above always win, and no skill changes the prices, limits or answer format.
${list.map(s => `<skill name="${s.name}">\n${s.text}\n</skill>`).join('\n')}` : SYSTEM);
const REPORT_SCHEMA = { type: 'object', additionalProperties: false, required: ['summary', 'lesson'], properties: { summary: { type: 'string' }, lesson: { type: 'string' } } };

const agrees = v => (v > 0 ? 'agrees with this trade' : v < 0 ? 'is against this trade' : 'neutral');
const bad = msg => Object.assign(new Error(msg), { status: 400 });

class TradingAgent {
  constructor(service, { dir, ask = claude.ask, account = claude.account, checkKey = claude.checkKey, skills = new Skills(), claudeLogin = new ClaudeLogin(), sleep = ms => new Promise(r => setTimeout(r, ms)), live = process.env.LIVE_TRADING_ENABLED } = {}) {
    this.service = service;
    this.dir = dir;
    this.ask = ask;
    this.readAccount = () => account(this.settings.model);
    this.checkKey = checkKey;
    this.skills = skills;
    this.claudeLogin = claudeLogin;
    this.sleep = sleep;
    this.store = new AgentStore(service.store.db, () => this.now());
    this.settings = { ...SETTINGS, ...(service.store.getSetting('agent') || {}) };
    // fail closed: asking for live trading does not get you a paper agent that looks live
    this.blocked = String(live || '').trim().toLowerCase() === 'true' ? 'LIVE_TRADING_ENABLED is true, but this app has no live trading. Set it to false in .env and restart.' : null;
    this.closing = new Set();
    this.lastBar = 0;
    this.reviewAt = 0;
    this.quoteFailures = 0;
    this.activity = 'Starting';
    this.chat = new AgentChat(this);
  }

  now() {
    return this.service.now();
  }

  get radar() {
    return this.service.radar;
  }

  live() {
    return !this.radar.sample && this.radar.client.isConnected();
  }

  start() {
    this.reconcile();
    this.refreshAccounts();
    const run = () => {
      if (Date.now() - (this.tickedAt || 0) < TICK_MS - 100 && !this.store.open().length) return;
      this.tickedAt = Date.now();
      this.tick().catch(err => this.fault(err));
    };
    this.timer = setInterval(run, WATCH_MS);
    this.timer.unref?.();
  }

  stop() {
    this.stopped = true;
    clearInterval(this.timer);
  }

  fault(err) {
    if (this.lastFault === err.message) return;
    this.lastFault = err.message;
    this.store.event('ERROR', err.message);
  }

  changed() {
    this.service.broadcast('agent', { at: this.now() });
  }

  /** After a restart: an order without a known result is void, and open positions carry on under the stop at once. */
  reconcile() {
    for (const o of this.store.all('SELECT id FROM agent_orders WHERE status = ?', PENDING)) this.store.update('agent_orders', o.id, { status: 'CANCELLED', note: 'The app stopped before it filled' });
    const open = this.store.open();
    if (open.length) this.store.event('RESTART', `Back with ${open.length} open paper position: ${open.map(t => t.label).join(', ')}`);
  }

  async refreshAccounts() {
    this.accountsAt = Date.now();
    this.claudeAccount = await this.readAccount().catch(err => ({ ok: false, note: err.message }));
    this.funds = this.live() ? await this.radar.client.fetchFunds().then(f => f && { ...f, at: this.now() }).catch(() => this.funds || null) : null;
    this.changed();
  }

  async tick() {
    if (this.stopped || this.busy) return;
    this.busy = true;
    try {
      await this.watch();
    } finally {
      this.busy = false;
    }
    if (Date.now() - (this.accountsAt || 0) > (this.funds && this.claudeAccount?.ok ? 5 : 1) * 60000) this.refreshAccounts().catch(() => {});
    this.remindLogin();
    if (this.thinking) return;
    this.thinking = true; // Claude can take seconds; the stops above keep running meanwhile
    this.think().catch(err => this.fault(err)).finally(() => (this.thinking = false));
  }

  /** Once a trading day, from 08:30: switched on, but without a Zerodha login it cannot trade. */
  remindLogin() {
    const { day, minute } = this.clock();
    if (this.remindedOn === day || !this.settings.enabled || this.blocked || this.live()) return;
    const weekday = new Date(day).getUTCDay();
    if (weekday % 6 === 0 || NSE_HOLIDAYS.has(day) || minute < LOGIN_ALERT_FROM || minute > LAST_ENTRY) return;
    this.remindedOn = day;
    if (this.store.all(`SELECT id FROM agent_events WHERE type = 'LOGIN' AND at >= ?`, Date.parse(`${day}T00:00:00+05:30`)).length) return; // told before a restart
    const text = 'Log in to Zerodha in Settings. The AI Trader needs live prices and cannot trade today without it.';
    this.store.event('LOGIN', text);
    this.radar.alerts.add('ZERODHA', `login${day}`, 'Zerodha login needed', text, 0, true);
    this.changed();
  }

  // ------------------------------------------------------------------ account

  clock() {
    const p = getISTParts(new Date(this.now()));
    return { day: p.dateStr, minute: p.minutesOfDay, open: getMarketStatus(new Date(this.now())).open };
  }

  unrealised(t) {
    return t.last ? result(t, t.last, t.day).net : 0;
  }

  account() {
    const { day } = this.clock();
    const monday = new Date(Date.parse(day) - ((new Date(day).getUTCDay() + 6) % 7) * 86400000).toISOString().slice(0, 10);
    const all = this.store.trades();
    const closed = all.filter(t => t.status === 'CLOSED');
    const open = all.filter(t => t.status === 'OPEN');
    const sum = l => r2(l.reduce((a, t) => a + t.net, 0));
    const closedDay = t => getISTParts(new Date(t.closed_at)).dateStr;
    const floating = r2(open.reduce((a, t) => a + this.unrealised(t), 0));
    const realised = sum(closed);
    const day0 = sum(closed.filter(t => closedDay(t) === day));
    const week0 = sum(closed.filter(t => closedDay(t) >= monday));
    const today = all.filter(t => t.day === day);
    let losses = 0;
    for (const t of today.filter(x => x.status === 'CLOSED').sort((a, b) => b.closed_at - a.closed_at)) {
      if (t.net >= 0) break;
      losses++;
    }
    const cash = r2(this.settings.capital + realised);
    return {
      equity: r2(cash + floating), cash: r2(cash - open.reduce((a, t) => a + t.entry * t.qty, 0)), realised, unrealised: floating,
      dayPnl: r2(day0 + floating), weekPnl: r2(week0 + floating), dayStartEquity: r2(cash - day0), weekStartEquity: r2(cash - week0),
      tradesToday: today.length, lossesInRow: losses, open, closed, today,
    };
  }

  riskState() {
    const a = this.account();
    const c = this.clock();
    return {
      ...a, cfg: this.settings, day: c.day, minute: c.minute, marketOpen: c.open, live: this.live(), enabled: this.settings.enabled && !this.blocked, killed: this.settings.killed,
      firstEntry: FIRST_ENTRY, lastEntry: LAST_ENTRY, openPositions: a.open.length, busySymbols: new Set([...a.open, ...a.today].map(t => t.symbol)),
      usedSignals: new Set(a.today.map(t => t.signal_id)), now: this.now(),
    };
  }

  // ------------------------------------------------------------------ open positions

  async quote(key) {
    const raw = (await this.radar.client.fetchQuotesByKeys([key]))[key];
    return readQuote(raw, this.now());
  }

  async watch() {
    const open = this.store.open();
    if (!open.length || !this.live()) return;
    const { day, minute, open: marketOpen } = this.clock();
    for (const t of open) {
      const leftover = t.day < day || (t.day === day && minute >= 930); // the app was off at 15:15
      if (!marketOpen && !leftover) continue;
      const q = await this.quote(t.key).catch(() => null);
      if (!q) {
        if (++this.quoteFailures === 6) this.store.event('FEED', `No price for ${t.label}. Its stop cannot be checked until prices return.`);
        continue;
      }
      this.quoteFailures = 0;
      this.store.update('agent_trades', t.id, { last: q.last, last_at: this.now() });
      const s = t.dir;
      const near = s > 0 ? q.bid : q.ask;
      const reason = leftover ? 'LATE' : s * (q.last - t.stop) <= 0 ? 'STOP' : near > 0 && s * (near - t.target) >= 0 ? 'TARGET' : minute >= FLAT_BY ? 'EOD' : null;
      if (reason) this.exit(t.id, q, reason);
    }
    this.changed();
  }

  exit(id, q, reason, note = null) {
    const t = this.store.trade(id);
    if (!t || t.status !== 'OPEN') return null;
    const side = t.dir > 0 ? 'SELL' : 'BUY';
    const { price } = reason === 'LATE' ? { price: r2(q.last * (1 - t.dir * SLIPPAGE[t.kind])) } : fillExit(t.kind, side, t.qty, q);
    const r = result(t, price, t.day);
    this.store.insert('agent_orders', { at: this.now(), risk_id: t.risk_id, trade_id: id, purpose: reason, key: t.key, side, qty: t.qty, limit_price: null, status: 'FILLED', filled: t.qty, price, note });
    this.store.update('agent_trades', id, { status: 'CLOSED', exit: price, closed_at: this.now(), exit_reason: reason, last: price, ...r });
    const words = { STOP: 'hit its stop', TARGET: 'hit its target', EOD: 'closed at 15:15', CLAUDE: 'closed early by Claude', MANUAL: 'closed by you', LATE: 'closed late, because the app was off at 15:15' };
    this.store.event('EXIT', `${t.label} ${words[reason]} at ${price}. Result after charges ₹${r.net}.`, { trade: id });
    this.notify(t.symbol, `${id}out`, `Paper: ${t.label} ${words[reason]}`, `Result after charges ₹${r.net}`, Math.sign(r.net));
    this.changed();
    return this.store.trade(id);
  }

  notify(symbol, key, title, text, dir) {
    if (this.radar.settings.paper) this.radar.alerts.add(symbol, `agent${key}`, title, text, dir, true);
  }

  /** Closes everything at the next price: the user's button. */
  async closeAll(reason = 'MANUAL', ids = null, note = null) {
    const list = this.store.open().filter(t => !ids || ids.includes(t.id));
    if (!list.length) return 0;
    if (!this.live()) throw bad('Zerodha is not connected, so there is no price to close at. Log in on the Settings page.');
    if (!this.clock().open) throw bad('The market is closed. The position closes at the first price of the next session.');
    let n = 0;
    for (const t of list) {
      const q = await this.quote(t.key);
      if (q && this.exit(t.id, q, reason, note)) n++;
    }
    return n;
  }

  // ------------------------------------------------------------------ new trades

  async think() {
    const s = this.riskState();
    const say = text => {
      if (this.activity === text) return;
      this.activity = text;
      this.changed();
    };
    if (this.blocked) return say(this.blocked);
    if (!s.enabled) return say('Switched off');
    if (!s.live) return say('Waiting for a Zerodha login');
    if (!s.marketOpen) {
      say('Waiting for the market to open');
      return this.report(s);
    }
    if (s.openPositions) {
      say('Watching the open position');
      if (this.now() - Math.max(this.reviewAt, s.open[0].opened_at) >= REVIEW_MS) await this.review(s);
      return undefined;
    }
    if (s.killed) return say('Emergency stop is on');
    if (s.minute < FIRST_ENTRY) return say('Waiting for the first 15 minutes to finish');
    if (s.minute > LAST_ENTRY) return say('No new trades after 14:45');
    if (s.tradesToday >= s.cfg.max_trades) return say(`Done for today: ${s.tradesToday} of ${s.cfg.max_trades} trades used`);
    if (s.lossesInRow >= s.cfg.max_losses) return say(`Stopped for today after ${s.lossesInRow} losses in a row`);
    const bar = Math.floor(this.now() / 300000) * 300; // the candle now forming
    if (bar === this.lastBar || this.now() / 1000 < bar + CANDLE_WAIT) return undefined;
    this.lastBar = bar;
    return this.scan(s, bar);
  }

  /** The setups of the candle that just finished, as tradeable stocks or option contracts. */
  async findTrades(bar) {
    const out = [];
    // built now, not taken from the radar's last scan: that copy can end in a half-finished candle
    const { radar, settings } = this;
    const inputs = [
      ...(settings.stocks ? [...this.service.state.stocksBySymbol.values()].map(x => radar.stockInput(x)) : []),
      ...(settings.options ? [...radar.extras.values()].filter(x => x.kind === 'index').map(x => radar.extraInput(x)) : []),
    ];
    for (const sd of inputs.filter(Boolean)) {
      const candles = sd.candles.filter(c => c.t < bar);
      if (!candles.length || candles[candles.length - 1].t !== bar - 300) continue; // no candle for this moment: the tape is late
      for (const sig of findSignals({ ...sd, candles, oi: 0, oi_base: 0 })) {
        sig.oi = radar.results.get(sd.symbol)?.oi?.label || null;
        if (sd.kind === 'stock') out.push({ ...sig, kind: 'stock', entry: sig.reference, lot: 1, key: `NSE:${sd.symbol}`, label: sd.symbol });
        else {
          const o = await this.optionFor(sig).catch(err => ({ error: err.message }));
          if (o.error) this.store.event('SKIP', `${sig.symbol}: ${o.error}`, { signal: sig.id });
          else out.push(o);
        }
      }
    }
    return out.sort((a, b) => b.score - a.score);
  }

  /** An index setup as one bought option: its stop and target follow from the option's delta. */
  async optionFor(sig) {
    const want = sig.dir > 0 ? 'CE' : 'PE';
    let { expiries, helper: h } = await this.radar.options(sig.symbol);
    if (h && h.days_left < 1 && expiries[1]) ({ helper: h } = await this.radar.options(sig.symbol, expiries[1])); // not on its last day
    const c = h?.side === want && h.candidates.find(x => x.recommended);
    if (!c) return { error: `no ${want === 'CE' ? 'call' : 'put'} fits this setup` };
    const at = p => r2(Math.max(0.05, c.ltp + c.delta * (p - sig.reference)));
    return {
      ...sig, kind: 'option', underlying_dir: sig.dir, dir: 1, underlying: { reference: sig.reference, stop: sig.stop, target: sig.target }, entry: c.ltp, stop: at(sig.stop), target: at(sig.target),
      lot: h.lot_size, key: c.key, label: c.label, delta: c.delta, iv: c.iv, expiry: h.expiry,
      invalidation: `The option at or below ${at(sig.stop)} (${sig.symbol} near ${sig.stop})`,
    };
  }

  async scan(s, bar) {
    const found = await this.findTrades(bar);
    const passed = [];
    for (const setup of found) {
      const t = withMargins(setup, this.settings);
      const r = evaluate(t, s, null);
      this.store.risk(t, 'FIRST', null, r);
      if (r.approved) passed.push({ t, r });
    }
    const time = new Date(this.now()).toLocaleTimeString('en-IN', { timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit', hour12: false });
    this.activity = `Checked at ${time}: ${found.length} setup${found.length === 1 ? '' : 's'}, ${passed.length} within the limits`;
    this.changed();
    if (!passed.length) return;
    const list = passed.slice(0, MAX_SENT);
    const d = await this.consult('ENTRY', s, list);
    if (!d?.output) return;
    const pick = list.find(x => x.t.id === d.output.entry_id);
    if (d.output.entry_id && !pick) return void this.store.event('SKIP', 'Claude named a setup that was not offered. Nothing was traded.', { decision: d.id });
    if (!pick) return void this.store.event('SKIP', `Claude passed: ${d.output.reason}`, { decision: d.id });
    if (d.output.confidence < this.settings.min_confidence) return void this.store.event('SKIP', `Claude chose ${pick.t.label} with confidence ${d.output.confidence}, below your minimum of ${this.settings.min_confidence}`, { decision: d.id });
    await this.enter(pick.t, d);
  }

  context(s) {
    const x = this.radar.xray();
    return {
      time_ist: `${s.day} ${String(Math.floor(s.minute / 60)).padStart(2, '0')}:${String(s.minute % 60).padStart(2, '0')}`,
      indices: ['NIFTY', 'BANKNIFTY'].map(k => this.radar.results.get(k)).filter(Boolean).map(r => ({ symbol: r.symbol, change_pct: r.change_pct, bias: r.bias, strength: r.score })),
      breadth: x.breadth, sectors: x.sectors.map(y => ({ sector: y.sector, avg_change_pct: y.avg_change })),
      account: { equity: s.equity, today_pnl: s.dayPnl, trades_today: s.tradesToday, max_trades: s.cfg.max_trades },
    };
  }

  /** One recorded question to Claude. A failure is recorded too, and means no trade. */
  async consult(kind, s, list = [], system = null, schema = SCHEMA, extra = {}) {
    const since = Date.parse(`${s.day}T00:00:00+05:30`);
    const calls = this.store.all('SELECT COUNT(*) AS n FROM agent_decisions WHERE at >= ?', since)[0].n;
    if (calls >= MAX_CALLS) {
      this.activity = `Claude's limit of ${MAX_CALLS} requests a day is used up`;
      return null;
    }
    const skills = system ? [] : this.skills.texts(this.settings.skills);
    const input = {
      market: this.context(s),
      setups: list.map(({ t, r }) => ({
        id: t.id, instrument: t.label, type: t.kind, side: (t.underlying_dir || t.dir) > 0 ? 'bullish' : 'bearish', strategy: t.strategy, sector: t.sector, entry: t.entry, stop: t.stop, target: t.target,
        reward_to_risk_after_charges: r.rr, strength: t.score, change_pct_today: t.change_pct, volume_vs_usual: t.rvol, trend_15m: agrees(t.m15), trend_1h: agrees(t.h1), futures_positions: t.oi, why: t.reasons,
      })),
      open_positions: s.open.map(t => ({ id: t.id, instrument: t.label, side: t.dir > 0 ? 'long' : 'short', entry: t.entry, now: t.last, stop: t.stop, target: t.target, pnl_after_charges: this.unrealised(t), opened_for: t.why })),
      ...(skills.length ? { skills_in_use: skills.map(k => k.name) } : {}), // so each saved decision shows which it had
      ...extra,
    };
    const model = this.settings.model;
    this.activity = 'Asking Claude';
    this.changed();
    const row = { at: this.now(), kind, model, input: JSON.stringify(input) };
    try {
      const a = await this.ask({ model, system: system || withSkills(skills), schema, input });
      const id = this.store.insert('agent_decisions', { ...row, output: JSON.stringify(a.output), ms: a.ms, tokens: a.tokens });
      this.claudeError = null;
      this.activity = 'Claude answered';
      return { id, output: a.output };
    } catch (err) {
      const id = this.store.insert('agent_decisions', { ...row, error: err.message });
      this.claudeError = err.message;
      this.activity = 'Claude did not answer, so nothing was traded';
      this.store.event('CLAUDE', `${err.message}. Nothing was traded.`, { decision: id });
      return null;
    } finally {
      this.changed();
    }
  }

  async review(s) {
    this.reviewAt = this.now();
    const d = await this.consult('REVIEW', s);
    const ids = (d?.output?.exit_ids || []).filter(id => s.open.some(t => t.id === id));
    if (ids.length) await this.closeAll('CLAUDE', ids, d.output.reason);
  }

  /** The gate again on a fresh quote, with the state as it is NOW: the stop button may have been pressed meanwhile. */
  async enter(chosen, decision) {
    const q = await this.quote(chosen.key).catch(() => null);
    if (!q) return void this.store.event('SKIP', `${chosen.label}: no fresh price, so no order was sent`);
    const t = withMargins(chosen, this.settings, (chosen.dir > 0 ? q.ask : q.bid) || chosen.entry);
    const r = evaluate(t, this.riskState(), q);
    const riskId = this.store.risk(t, 'FINAL', q, r);
    if (!r.approved) return void this.store.event('REFUSED', `${t.label}: ${r.checks.filter(c => !c.ok).map(c => `${c.name.toLowerCase()} (${c.detail})`).join('; ')}`, { risk: riskId });
    return this.order(riskId, t, r, decision);
  }

  async order(riskId, t, r, decision) {
    const approval = this.store.all(`SELECT approved, stage FROM agent_risk WHERE id = ?`, riskId)[0];
    if (!approval?.approved || approval.stage !== 'FINAL') throw new Error('No order without an approved risk check');
    const side = t.dir > 0 ? 'BUY' : 'SELL';
    const limit = r2(r.entry * (1 + t.dir * ENTRY_LIMIT[t.kind]));
    // the unique index on risk_id makes a second entry on the same approval impossible
    const id = this.store.insert('agent_orders', { at: this.now(), risk_id: riskId, purpose: 'ENTRY', key: t.key, side, qty: r.qty, limit_price: limit, status: PENDING });
    await this.sleep(LATENCY_MS);
    const q = await this.quote(t.key).catch(() => null);
    const stopped = this.settings.killed || !this.settings.enabled || this.stopped;
    const f = q && !stopped && this.now() - q.tradedAt <= 120000 ? fill(t.kind, side, r.qty, q, limit, t.lot) : { filled: 0 };
    if (!f.filled || t.dir * (f.price - t.stop) <= 0) {
      const note = stopped ? 'Stopped before it filled' : q ? 'Price moved away or there was nobody to trade with' : 'No price';
      this.store.update('agent_orders', id, { status: 'CANCELLED', note });
      this.store.event('ORDER', `${t.label}: order not filled. ${note}.`, { order: id });
      return null;
    }
    ({ stop: t.stop, target: t.target } = withMargins(t, this.settings, f.price)); // the margins count from the price really paid
    const tradeId = this.store.insert('agent_trades', {
      signal_id: t.id, risk_id: riskId, decision_id: decision.id, symbol: t.symbol, kind: t.kind, key: t.key, label: t.label, strategy: t.strategy, version: t.version, dir: t.dir, qty: f.filled, entry: f.price,
      stop: t.stop, target: t.target, risk: r.risk, day: this.clock().day, opened_at: this.now(), status: 'OPEN', last: q.last, last_at: this.now(), why: decision.output.reason, confidence: decision.output.confidence,
    });
    this.store.update('agent_orders', id, { status: f.filled < r.qty ? 'PARTIAL' : 'FILLED', filled: f.filled, price: f.price, trade_id: tradeId });
    this.reviewAt = this.now();
    const word = side === 'BUY' ? 'Bought' : 'Sold short';
    this.store.event('ENTRY', `${word} ${f.filled} ${t.label} at ${f.price}${f.filled < r.qty ? ` (asked for ${r.qty})` : ''}. Stop ${t.stop}, target ${t.target}.`, { trade: tradeId });
    this.notify(t.symbol, `${tradeId}in`, `Paper: ${word.toLowerCase()} ${t.label}`, `${f.filled} at ${f.price} · stop ${t.stop}, target ${t.target}`, t.dir);
    this.changed();
    return tradeId;
  }

  /** Once after the close, Claude reviews the day's trades. */
  async report(s) {
    if (s.minute < 935 || !s.today.length || s.open.length) return;
    if (this.store.all(`SELECT id FROM agent_events WHERE type = 'REPORT' AND at >= ?`, Date.parse(`${s.day}T00:00:00+05:30`)).length || this.reportTried === s.day) return;
    this.reportTried = s.day;
    const trades = s.today.map(t => ({ instrument: t.label, side: t.dir > 0 ? 'long' : 'short', strategy: t.strategy, entry: t.entry, exit: t.exit, how_it_ended: t.exit_reason, charges: t.charges, net: t.net, reason_to_enter: t.why }));
    const d = await this.consult('REPORT', s, [], 'You review one day of intraday paper trades. Use only the numbers given. In plain words: what happened (summary, up to 3 sentences) and one thing to watch next time (lesson, 1 sentence). A few trades prove nothing, so do not claim a pattern.', REPORT_SCHEMA, { trades });
    if (d?.output) this.store.event('REPORT', `${d.output.summary} ${d.output.lesson}`, { decision: d.id });
  }

  // ------------------------------------------------------------------ what the page reads

  status() {
    const m = getMarketStatus(new Date(this.now()));
    const a = this.account();
    const { closed } = a;
    const wins = closed.filter(t => t.net > 0);
    const sum = (l, k) => r2(l.reduce((x, t) => x + t[k], 0));
    const lost = -sum(closed.filter(t => t.net <= 0), 'net');
    let run = this.settings.capital;
    let peak = run;
    let drawdown = 0;
    const curve = [...closed].sort((x, y) => x.closed_at - y.closed_at).map(t => {
      run = r2(run + t.net);
      peak = Math.max(peak, run);
      drawdown = Math.max(drawdown, ((peak - run) / peak) * 100);
      return { at: t.closed_at, value: run };
    });
    const { day } = this.clock();
    return {
      mode: 'PAPER', blocked: this.blocked, enabled: this.settings.enabled, killed: this.settings.killed, activity: this.activity, claude_error: this.claudeError || null,
      market: { open: m.open, phase: m.phase, next: m.nextEventMs, countdown: m.countdownText, hours: '09:15 to 15:30', entries: '09:30 to 14:45', flat_by: '15:15', holidays: [...NSE_HOLIDAYS].filter(d => d >= day).slice(0, 4) },
      accounts: { claude: this.claudeAccount || null, zerodha: { connected: this.live(), sample: this.radar.sample, funds: this.funds || null } },
      account: { capital: this.settings.capital, equity: a.equity, cash: a.cash, realised: a.realised, unrealised: a.unrealised, day: a.dayPnl, week: a.weekPnl, trades_today: a.tradesToday, losses_in_row: a.lossesInRow },
      stats: { closed: closed.length, win_rate: closed.length ? Math.round((wins.length / closed.length) * 1000) / 10 : null, profit_factor: lost > 0 ? r2(sum(wins, 'net') / lost) : null, charges: sum(closed, 'charges'), expectancy: closed.length ? r2(a.realised / closed.length) : null, drawdown: r2(drawdown), curve },
      limits: { risk: r2((a.equity * this.settings.risk_pct) / 100), day: r2((a.dayStartEquity * this.settings.daily_loss_pct) / 100), week: r2((a.weekStartEquity * this.settings.weekly_loss_pct) / 100) },
      open: a.open.map(t => ({ ...t, pnl: this.unrealised(t) })), orders: this.orders(), settings: this.settings, margin_example: marginExample({ ...this.settings, capital: Math.max(1, a.equity) }, day), models: claude.MODELS, ranges: LIMITS,
    };
  }

  /** The latest paper buys and sells, newest first. A closing order carries its trade's result. */
  orders(limit = 30) {
    return this.store.all(`SELECT o.id, o.at, o.side, o.purpose, o.filled AS qty, o.price, t.symbol, t.label, t.dir, CASE WHEN o.purpose = 'ENTRY' THEN NULL ELSE t.net END AS net
      FROM agent_orders o JOIN agent_trades t ON t.id = o.trade_id WHERE o.filled > 0 ORDER BY o.id DESC LIMIT ?`, limit);
  }

  history() {
    return this.store.trades(`WHERE status = 'CLOSED'`);
  }

  log(limit = 100) {
    const parse = v => (v ? JSON.parse(v) : null);
    return {
      events: this.store.all('SELECT * FROM agent_events ORDER BY id DESC LIMIT ?', limit).map(e => ({ ...e, data: parse(e.data) })),
      decisions: this.store.all('SELECT * FROM agent_decisions ORDER BY id DESC LIMIT ?', 40).map(d => ({ ...d, input: parse(d.input), output: parse(d.output) })),
      checks: this.store.all('SELECT * FROM agent_risk ORDER BY id DESC LIMIT ?', 60).map(r => ({ id: r.id, at: r.at, stage: r.stage, approved: Boolean(r.approved), signal: parse(r.signal), result: parse(r.result) })),
      orders: this.store.all('SELECT * FROM agent_orders ORDER BY id DESC LIMIT ?', 60),
    };
  }

  backtest() {
    try {
      return { ok: true, ...JSON.parse(fs.readFileSync(path.join(this.dir, 'agent-backtest.json'), 'utf8')) };
    } catch {
      return { ok: false };
    }
  }

  save(patch, text) {
    const next = { ...this.settings, ...patch };
    this.service.store.setSetting('agent', next);
    this.settings = next;
    this.store.event('SETTINGS', text, patch);
    this.changed();
    return this.status();
  }

  setEnabled(on) {
    if (on && this.blocked) throw bad(this.blocked);
    this.activity = on ? 'Starting' : 'Switched off';
    return this.save({ enabled: Boolean(on) }, on ? 'Agent switched on (paper)' : 'Agent switched off');
  }

  setKilled(on) {
    return this.save({ killed: Boolean(on) }, on ? 'Emergency stop pressed: no new trades' : 'Emergency stop released');
  }

  updateSettings(body = {}) {
    const next = {};
    for (const [k, [lo, hi]] of Object.entries({ ...LIMITS, min_confidence: [0, 100] })) {
      if (!(k in body)) continue;
      const n = body[k] === '' || body[k] === null ? NaN : Number(body[k]);
      const whole = ['max_trades', 'max_losses', 'min_confidence'].includes(k);
      if (!Number.isFinite(n) || n < lo || n > hi || (whole && !Number.isInteger(n))) throw bad(`${k.replace(/_/g, ' ')} must be ${whole ? 'a whole number ' : ''}between ${lo} and ${hi}`);
      next[k] = n;
    }
    for (const k of ['stocks', 'options']) if (k in body) next[k] = Boolean(body[k]);
    if ('exit_mode' in body) {
      if (!['percent', 'plan'].includes(body.exit_mode)) throw bad('Choose your own margins or the setup\'s own exits');
      next.exit_mode = body.exit_mode;
    }
    const merged = { ...this.settings, ...next };
    if (merged.exit_mode === 'percent' && ['exit_mode', 'profit_pct', 'loss_pct', 'min_rr', 'max_cost_share'].some(k => k in next && next[k] !== this.settings[k])) {
      const { problem } = marginExample(merged, this.clock().day);
      if (problem) throw bad(problem);
    }
    if ('model' in body) {
      if (!Object.hasOwn(claude.MODELS, body.model)) throw bad('Unknown Claude model');
      next.model = body.model;
    }
    if (next.capital !== undefined && next.capital !== this.settings.capital && this.store.open().length) throw bad('Change the starting balance after the open position has closed');
    return this.save(next, 'Settings saved');
  }

  useSkill(name, on) {
    this.skills.original(name); // throws for a name that is not ours
    if (on && !this.skills.texts([name]).length) throw bad('Install the skill first');
    const { skills } = this.settings;
    if (skills.includes(name) === on) return;
    this.save({ skills: on ? [...skills, name] : skills.filter(n => n !== name) }, `Skill ${name} switched ${on ? 'on' : 'off'}`);
  }

  /** Sends Claude the same text a trade decision gets, and asks which skills it can read. Never trades. */
  async checkSkills() {
    this.claudeAccount = await this.readAccount();
    if (!this.claudeAccount.ok) throw bad(this.claudeAccount.note);
    const skills = this.skills.texts(this.settings.skills);
    const schema = { type: 'object', additionalProperties: false, required: ['skills'], properties: { skills: { type: 'array', items: { type: 'string' }, description: 'the name of every skill in your instructions, or empty' } } };
    const a = await this.ask({ model: this.settings.model, system: withSkills(skills), schema, input: { question: 'This is a connection check, not a trade. List the name of every skill in your instructions.' } });
    const sent = skills.map(k => k.name);
    return { sent, missing: sent.filter(n => !a.output.skills.includes(n)), ms: a.ms };
  }

  /** Saves an Anthropic API key once it is known to work, or removes it (''), which goes back to the Claude Code login. */
  async setClaudeKey(value) {
    const key = String(value ?? '').trim();
    if (key) {
      if (!/^sk-ant-(?!admin)[\w-]{20,200}$/.test(key)) throw bad('That is not a Claude API key. It starts with sk-ant- and comes from platform.claude.com, under API keys.');
      await this.checkKey(key, this.settings.model).catch(err => { throw bad(err.message); });
    }
    this.service._saveEnv({ ANTHROPIC_API_KEY: key });
    this.claudeError = null;
    this.store.event('SETTINGS', key ? 'Claude API key saved' : 'Claude API key removed');
    await this.refreshAccounts();
    return this.status();
  }

  /** The second step of the Claude Code login: the code Claude showed. */
  async finishClaudeLogin(code) {
    await this.claudeLogin.finish(code);
    this.claudeError = null;
    this.store.event('SETTINGS', 'Claude Code signed in from the Settings page');
    await this.refreshAccounts();
    return this.status();
  }

  /** A real question to Claude, so the user can see the account works. Never trades. */
  async testClaude() {
    this.claudeAccount = await this.readAccount();
    if (!this.claudeAccount.ok) throw bad(this.claudeAccount.note);
    const a = await this.ask({ model: this.settings.model, system: 'Answer in the given shape.', schema: { type: 'object', additionalProperties: false, required: ['ready'], properties: { ready: { type: 'boolean' } } }, input: { question: 'Are you ready? Answer true.' } });
    this.claudeError = null;
    return { ok: a.output.ready === true, ms: a.ms };
  }
}

module.exports = { TradingAgent, SETTINGS };
