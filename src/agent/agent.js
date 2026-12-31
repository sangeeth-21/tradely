'use strict';

/**
 * The Claude trader, with real money. Every finished 5-minute candle:
 *   signals.js finds setups -> risk.js drops what may not trade -> Claude picks one or none ->
 *   a fresh quote and the whole risk gate again -> broker.js buys at Zerodha.
 * The stop then waits at Zerodha itself. The target and the 15:15 exit are checked every 2 seconds in plain code and
 * change that same stop order into one that trades now, so a position can never be sold twice.
 * Orders are sent only with LIVE_TRADING_ENABLED=true, after the user switched the trader on for real money and
 * allowed this app's orders on Zerodha's own page.
 */
const fs = require('node:fs');
const path = require('node:path');
const { getMarketStatus, getISTParts, NSE_HOLIDAYS } = require('../market/hours');
const { findSignals, findStrong, strongBuy, FIRST_ENTRY, LAST_ENTRY } = require('./signals');
const { evaluate, outcome, size, slots, riskPct, walletFor, underLimit, ownExits, withMargins, marginExample, DEFAULTS, LIMITS } = require('./risk');
const { KiteConnect } = require('../zerodha/kite-connect');
const { ZerodhaBroker, readQuote, result, toTick, ENTRY_LIMIT } = require('./broker');
const { AgentStore } = require('./store');
const { r2 } = require('./fees');
const { AgentChat } = require('./chat');
const claude = require('./claude');
const { ClaudeLogin } = require('./claude-login');
const { Skills } = require('../skills');

const SETTINGS = { enabled: false, killed: false, real_money: false, stocks: true, options: false, model: 'claude-opus-5-6', min_confidence: 60, skills: [], limits_v: 4, ...DEFAULTS };
const TICK_MS = 5000;
const WATCH_MS = 2000; // while a position is open
const FLAT_BY = 15 * 60 + 15;
const LOGIN_ALERT_FROM = 8 * 60 + 30; // Zerodha ends its login every morning, and only the user can log in again
const CANDLE_WAIT = 12; // seconds after a candle closes, so its last price (quotes come every 10) is in
const MAX_SENT = 5; // setups shown to Claude at once
const MAX_CALLS = 80; // Claude requests a day: every candle of a session can have one
const REVIEW_MS = 15 * 60000; // Claude looks at an open position this often
const ENDED = { STOP: 'hit its stop', TARGET: 'hit its target', EOD: 'closed at 15:15', CLAUDE: 'closed early by Claude', MANUAL: 'closed by you', LATE: 'closed by Zerodha at the end of the day', OUTSIDE: 'closed in Kite, outside this app' };
const LOST_MS = 60000; // an order Zerodha's book does not show after this long never arrived
const HELD_MS = 10000; // how often we ask Zerodha whether the position is still there
const PENDING = 'REQUESTED'; // an entry without a known result
const WAITING = 'WAITING'; // a stop or exit order at Zerodha

const SYSTEM = `You review intraday trades with real money on India's NSE for a small account. Code has already found the setups and checked the risk limits; the numbers you get are the only facts you have.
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
  constructor(service, { dir, ask = claude.ask, account = claude.account, checkKey = claude.checkKey, skills = new Skills(), claudeLogin = new ClaudeLogin(), sleep = ms => new Promise(r => setTimeout(r, ms)), live = process.env.LIVE_TRADING_ENABLED, kite } = {}) {
    this.service = service;
    this.dir = dir;
    this.ask = ask;
    this.readAccount = () => account(this.settings.model);
    this.checkKey = checkKey;
    this.skills = skills;
    this.claudeLogin = claudeLogin;
    this.sleep = sleep;
    this.store = new AgentStore(service.store.db, () => this.now());
    const { capital, ...saved } = service.store.getSetting('agent') || {};
    // once: the old default of 2 losses in a row becomes 5. Setting it back to 2 afterwards stays
    const raise = saved.limits_v === undefined && saved.max_losses === 2;
    if (raise) {
      Object.assign(saved, { max_losses: DEFAULTS.max_losses, limits_v: 2 });
      this.store.event('SETTINGS', `“Stop after losses in a row” changed from 2 to ${DEFAULTS.max_losses}. The daily and weekly loss limits are unchanged`);
    }
    // once: the owner asked for at least 7 trades a day. A rule chosen in the settings stays
    if (Object.keys(saved).length && (saved.limits_v || 0) < 3) {
      const more = {};
      if (!saved.buy_rule || saved.buy_rule === 'strength') more.buy_rule = 'mix';
      if (!saved.max_open || saved.max_open === 5) more.max_open = DEFAULTS.max_open;
      if (saved.max_trades < 7) more.max_trades = DEFAULTS.max_trades;
      Object.assign(saved, more, { limits_v: 3 });
      service.store.setSetting('agent', saved);
      if (Object.keys(more).length) this.store.event('SETTINGS', 'For more trades a day: it buys breakouts as well as rising stocks, holds up to 7 stocks and takes fewer shares when little is left under the loss limit', more);
    }
    // once: the owner asked for the most stock the wallet can buy, whatever the share price
    if (Object.keys(saved).length && saved.limits_v < 4) {
      const more = { full_wallet: true, prefer: 'strong', max_price: DEFAULTS.max_price, daily_loss_pct: Math.max(saved.daily_loss_pct || 0, DEFAULTS.daily_loss_pct) };
      Object.assign(saved, more, { limits_v: 4 });
      service.store.setSetting('agent', saved);
      this.store.event('SETTINGS', `It now puts the whole wallet in one stock at a time, the strongest first, at any share price the wallet can pay. The daily loss limit is ${more.daily_loss_pct}%, so that one such trade fits`, more);
    }
    // switched on in the days of paper money is not switched on for real money
    this.settings = { ...SETTINGS, ...saved, options: false, enabled: Boolean(saved.enabled && saved.real_money) };
    // a limit saved for the older exits can make every trade with today's margins impossible, and the trader would never buy
    const { min_rr } = this.settings;
    if (min_rr > DEFAULTS.min_rr && this.impossible() && !this.impossible({ ...this.settings, min_rr: DEFAULTS.min_rr })) {
      this.settings.min_rr = DEFAULTS.min_rr;
      service.store.setSetting('agent', { ...saved, min_rr: DEFAULTS.min_rr });
      this.store.event('SETTINGS', `“Least reward for ₹1 of risk” changed from ${min_rr} to ${DEFAULTS.min_rr}: with your margins of +${this.settings.profit_pct}% and −${this.settings.loss_pct}% no trade could ever pass the old value`);
    }
    // fail closed: without this switch no order can leave this computer
    const canOrder = String(live || '').trim().toLowerCase() === 'true';
    this.blocked = canOrder ? null : 'Real orders are switched off on this computer, so the AI Trader does not run here.';
    this.kite = kite || new KiteConnect({ file: path.join(dir, 'kite-connect.json') });
    // with developer keys saved, orders go that way only
    this.broker = new ZerodhaBroker(() => (this.kite.configured ? this.kite : this.radar.client), () => canOrder, () => this.radar.client);
    this.closing = new Set();
    this.lastBar = 0;
    this.reviewAt = 0;
    this.tracks = new Map(); // trade id -> what the watcher remembers about it
    this.activity = 'Starting';
    this.chat = new AgentChat(this);
  }

  now() {
    return this.service.now();
  }

  get radar() {
    return this.service.radar;
  }

  /** Why these margins and limits could never let a trade through, or null. */
  impossible(cfg = this.settings) {
    return !ownExits(cfg) ? marginExample(cfg, this.clock().day).problem : null;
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

  /** After a restart open positions carry on at once, and an order without a known result is looked up at Zerodha. */
  reconcile() {
    const open = this.store.open();
    if (open.length) this.store.event('RESTART', `Back with ${open.length} open position${open.length === 1 ? '' : 's'}: ${open.map(t => t.label).join(', ')}`);
    // the alert list lives in memory: put today's buys and sells back, without ringing or sending them again
    if (!this.radar.settings.trades) return;
    const { day } = this.clock();
    const { alerts } = this.radar;
    const past = this.store.trades().filter(t => t.day === day).flatMap(t => [{ t: t.opened_at, ...this.boughtNote(t) }, ...(t.status === 'CLOSED' ? [{ t: t.closed_at, ...this.soldNote(t) }] : [])]);
    for (const a of past.sort((x, y) => x.t - y.t)) alerts.items.push({ id: alerts.nextId++, ...a });
  }

  boughtNote(t) {
    return { symbol: t.symbol, type: `agent${t.id}in`, title: `${t.dir > 0 ? 'Bought' : 'Sold short'} ${t.label}`, text: `${t.qty} at ${t.entry} · stop ${t.stop}, target ${t.target}`, dir: t.dir };
  }

  soldNote(t) {
    return { symbol: t.symbol, type: `agent${t.id}out`, title: `${t.label} ${ENDED[t.exit_reason]}`, text: `${t.qty} at ${t.exit} · ${t.net < 0 ? 'loss' : 'profit'} ₹${Math.abs(t.net).toFixed(2)} after charges`, dir: Math.sign(t.net) };
  }

  /** Today in rupees. profit + loss - charges = net: finished trades only. What is still held stands apart. */
  today(a) {
    const { day } = this.clock();
    const done = a.closed.filter(t => getISTParts(new Date(t.closed_at)).dateStr === day);
    const sum = (l, k) => r2(l.reduce((x, t) => x + t[k], 0));
    const [won, lost] = [done.filter(t => t.gross > 0), done.filter(t => t.gross < 0)];
    return { trades: a.tradesToday, finished: done.length, won: won.length, lost: lost.length, profit: sum(won, 'gross'), loss: sum(lost, 'gross'), charges: sum(done, 'charges'), net: sum(done, 'net'), held: a.open.length, held_pnl: a.unrealised };
  }

  async refreshAccounts() {
    this.accountsAt = Date.now();
    this.claudeAccount = await this.readAccount().catch(err => ({ ok: false, note: err.message }));
    await this.refreshFunds();
    this.ordersAllowed = this.live() ? await this.broker.permitted().catch(() => this.ordersAllowed || false) : false;
    this.changed();
  }

  /** The wallet. While nothing is held it is also what the risk limits count from. */
  async refreshFunds() {
    this.funds = this.live() ? await this.radar.client.fetchFunds().then(f => f && { ...f, at: this.now() }).catch(() => this.funds || null) : null;
    if (!this.funds) return;
    if (!this.store.open().length && !this.pending().length) this.base = this.funds.net;
    else this.base ??= r2(this.funds.net + (this.funds.used || 0) + Math.min(0, this.account().day0)); // after a restart: free money plus what the open stocks tie up. The opening balance would miss money added today
  }

  pending() {
    return this.store.all('SELECT * FROM agent_orders WHERE status = ? ORDER BY id', PENDING);
  }

  async tick() {
    if (this.stopped || this.busy) return;
    this.busy = true;
    try {
      await this.watch();
    } finally {
      this.busy = false;
    }
    if (Date.now() - (this.accountsAt || 0) > (this.funds && this.claudeAccount?.ok && this.ordersAllowed ? 5 : 1) * 60000) this.refreshAccounts().catch(() => {});
    this.remindLogin();
    if (this.thinking) return;
    this.thinking = true; // Claude can take seconds; the stops above keep running meanwhile
    this.think().catch(err => this.fault(err)).finally(() => (this.thinking = false));
  }

  /** Once a trading day, from 08:30: switched on, but without a Zerodha login it cannot trade. */
  remindLogin() {
    const { day, minute } = this.clock();
    if (this.remindedOn === day || !this.settings.enabled || this.blocked || (this.live() && (!this.kite.configured || this.kite.connected))) return;
    const weekday = new Date(day).getUTCDay();
    if (weekday % 6 === 0 || NSE_HOLIDAYS.has(day) || minute < LOGIN_ALERT_FROM || minute > LAST_ENTRY) return;
    this.remindedOn = day;
    if (this.store.all(`SELECT id FROM agent_events WHERE type = 'LOGIN' AND at >= ?`, Date.parse(`${day}T00:00:00+05:30`)).length) return; // told before a restart
    const text = this.live() ? 'Log in with Zerodha developer in Settings. The AI Trader cannot send orders today without it.' : 'Log in to Zerodha in Settings. The AI Trader needs live prices and cannot trade today without it.';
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
    const cash = r2(this.base || 0); // what the wallet holds without the open positions' results
    const worst = open.reduce((a, t) => a + Math.min(this.unrealised(t), -outcome(t.kind, t.dir, t.qty, t.entry, t.stop, t.target, t.day).loss), 0);
    return {
      equity: r2(cash + floating), cash: r2(cash - open.reduce((a, t) => a + t.entry * t.qty, 0)), realised, unrealised: floating,
      day0, dayWorst: r2(day0 + worst), weekWorst: r2(week0 + worst), dayPnl: r2(day0 + floating), weekPnl: r2(week0 + floating), dayStartEquity: r2(cash - day0), weekStartEquity: r2(cash - week0),
      tradesToday: today.length, lossesInRow: losses, open, closed, today,
    };
  }

  riskState() {
    const a = this.account();
    const c = this.clock();
    return {
      ...a, cfg: this.settings, day: c.day, minute: c.minute, marketOpen: c.open, live: this.live(), enabled: this.settings.enabled && !this.blocked, killed: this.settings.killed,
      firstEntry: FIRST_ENTRY, lastEntry: LAST_ENTRY, openPositions: a.open.length, busySymbols: new Set([...a.open, ...(this.settings.retrade ? [] : a.today)].map(t => t.symbol)),
      usedSignals: new Set(a.today.map(t => t.signal_id)), failed: this.failedToday(c.day), now: this.now(),
    };
  }

  /** Entry orders today that bought nothing, by instrument: after two, the stock is left alone for the day. */
  failedToday(day) {
    const rows = this.store.all(`SELECT key, COUNT(*) AS n FROM agent_orders WHERE purpose = 'ENTRY' AND status = 'CANCELLED' AND at >= ? GROUP BY key`, Date.parse(`${day}T00:00:00+05:30`));
    return new Map(rows.map(r => [r.key, r.n]));
  }

  // ------------------------------------------------------------------ open positions

  async quote(key) {
    const raw = (await this.radar.client.fetchQuotesByKeys([key]))[key];
    return readQuote(raw, this.now());
  }

  track(id) {
    if (!this.tracks.has(id)) this.tracks.set(id, { quoteFailures: 0 });
    return this.tracks.get(id);
  }

  async watch() {
    if (!this.live() || (!this.store.open().length && !this.pending().length)) return;
    const book = await this.broker.book().catch(() => null);
    if (book && !this.sending) for (const row of this.pending()) await this.settleEntry(row, book); // while sending, order() does this itself
    const open = this.store.open();
    if (open.length) {
      // one request each for all of them, so ten stocks are looked at as often as one
      const quotes = this.clock().open ? await this.radar.client.fetchQuotesByKeys(open.map(t => t.key)).catch(() => ({})) : {};
      let held;
      const positions = () => (held ??= this.broker.positions().catch(() => null));
      for (const t of open) await this.follow(t, book, quotes[t.key], positions).catch(err => this.fault(err)); // trouble with one stock never leaves the others unwatched
    }
    this.changed();
  }

  find(row, book) {
    const o = book.find(x => (row.broker_id ? x.id === row.broker_id : x.tag === row.tag));
    if (o && !row.broker_id) this.store.update('agent_orders', row.id, { broker_id: (row.broker_id = o.id) });
    return o;
  }

  /** The stop or exit order now at Zerodha for this trade. There is never more than one. */
  exitOrder(t) {
    return this.store.all(`SELECT * FROM agent_orders WHERE trade_id = ? AND status = ? ORDER BY id DESC LIMIT 1`, t.id, WAITING)[0] || null;
  }

  exits(t) {
    return this.store.all(`SELECT * FROM agent_orders WHERE trade_id = ? AND purpose != 'ENTRY' AND filled > 0 ORDER BY id`, t.id);
  }

  left(t) {
    return t.qty - this.exits(t).reduce((a, o) => a + o.filled, 0);
  }

  /** One look at an open position: what Zerodha says about its orders, then the price. */
  async follow(t, book, raw, positions) {
    const k = this.track(t.id);
    const { day, minute, open: marketOpen } = this.clock();
    const late = t.day < day || minute >= 930; // the app was off at 15:15; Zerodha closes intraday positions itself
    if (!marketOpen && !late) return;
    let row = this.exitOrder(t);
    let gone = false;
    if (row && book) {
      const o = this.find(row, book);
      if (o?.done) {
        this.store.update('agent_orders', row.id, { status: o.status === 'COMPLETE' ? 'FILLED' : o.filled ? 'PARTIAL' : o.status, filled: o.filled, price: o.price || null, ...(o.note ? { note: o.note } : {}) });
        if (this.left(t) <= 0) return void this.finish(t, row.purpose);
        if (o.status !== 'COMPLETE') this.store.event('ORDER', `${t.label}: the ${row.purpose === 'STOP' ? 'stop' : 'sell'} order was ${o.status.toLowerCase()} at Zerodha. ${o.note || ''}`.trim());
        [row, gone] = [null, true];
      } else if (!o && (this.now() - row.at > LOST_MS || t.day < day)) {
        this.store.update('agent_orders', row.id, { status: 'CANCELLED', note: 'Not in Zerodha’s order book' });
        [row, gone] = [null, true];
      }
    }
    if (late || gone || this.now() - (k.heldAt || 0) >= HELD_MS) {
      const held = await positions();
      if (held) {
        k.heldAt = this.now();
        const mine = Math.max(0, (held.get(t.symbol) || 0) * t.dir);
        if (mine < this.left(t)) return void (await this.closedOutside(t, late, mine));
      }
      if (late || (gone && !held)) return; // never sell what we cannot see
    }
    if (!marketOpen) return;
    const q = raw ? readQuote(raw, this.now()) : null;
    if (!q) {
      if (++k.quoteFailures === 6) this.store.event('FEED', `No price for ${t.label}. Its stop order at Zerodha still protects it; the profit margin cannot be checked until prices return.`);
      if (book && minute >= FLAT_BY) await this.exit(t.id, 'EOD'); // a market order needs no price from us, and nothing may stay open
      return;
    }
    k.quoteFailures = 0;
    this.store.update('agent_trades', t.id, { last: q.last, last_at: this.now() });
    if (!book) return; // without the order book we could sell twice
    const s = t.dir;
    const near = s > 0 ? q.bid : q.ask;
    const past = s * (q.last - t.stop) <= 0;
    k.pastStopAt = past ? k.pastStopAt || this.now() : 0;
    const reason = past && (!row || this.now() - k.pastStopAt >= 10000) ? 'STOP' : near > 0 && s * (near - t.target) >= 0 ? 'TARGET' : minute >= FLAT_BY ? 'EOD' : null;
    if (reason) await this.exit(t.id, reason);
    else if (!row && this.now() - (k.stopTriedAt || 0) >= 30000) await this.sendExit(t, 'STOP', t.stop);
  }

  /** Asks Zerodha to close the position now. The result arrives with a later look at the order book. */
  async exit(id, reason, note = null) {
    const t = this.store.trade(id);
    if (!t || t.status !== 'OPEN') return false;
    const row = this.exitOrder(t);
    if (!row) {
      const k = this.track(id);
      if (this.now() - (k.exitTriedAt || 0) < 5000) return false;
      k.exitTriedAt = this.now();
      return this.sendExit(t, reason, null, note);
    }
    if (!row.broker_id) return false; // its answer got lost: the order book tells first
    if (this.closing.has(row.id)) return true; // already told to trade now
    this.closing.add(row.id);
    try {
      await this.broker.sellNow(row.broker_id, this.left(t));
      this.store.update('agent_orders', row.id, { purpose: reason, note, limit_price: null });
      return true;
    } catch (err) {
      this.closing.delete(row.id); // asking again is safe: it is still one order
      this.trouble(t, err);
      return false;
    }
  }

  /** A stop order that waits at Zerodha (trigger given), or a market order when there is none to change. */
  async sendExit(t, purpose, trigger = null, note = null) {
    const side = t.dir > 0 ? 'SELL' : 'BUY';
    const qty = this.left(t);
    if (trigger) this.track(t.id).stopTriedAt = this.now();
    const row = this.store.insert('agent_orders', { at: this.now(), risk_id: t.risk_id, trade_id: t.id, purpose, key: t.key, side, qty, limit_price: trigger, status: WAITING, note });
    const tag = this.tag(row);
    try {
      this.store.update('agent_orders', row, { broker_id: await this.broker.place({ symbol: t.symbol, side, qty, type: trigger ? 'SL-M' : 'MARKET', trigger, tag }) });
      if (!trigger) this.closing.add(row);
      this.track(t.id).troubled = false;
      return true;
    } catch (err) {
      if (err.refused) this.store.update('agent_orders', row, { status: 'CANCELLED', note: err.message.slice(0, 200) });
      this.trouble(t, err);
      return false;
    }
  }

  tag(row) {
    const tag = `TR${this.now().toString(36)}${row.toString(36)}`.slice(0, 20);
    this.store.update('agent_orders', row, { tag });
    return tag;
  }

  /** Zerodha did not take a stop or exit order. The user has to know at once; we keep trying. */
  trouble(t, err) {
    const k = this.track(t.id);
    if (k.troubled) return;
    k.troubled = true;
    this.approvalUrl = err.approvalUrl || null;
    const text = `Zerodha did not take the ${t.dir > 0 ? 'sell' : 'buy-back'} order for ${t.label}: ${err.message}. Trying again. Open Kite and close it yourself if this goes on.`;
    this.store.event('ERROR', text);
    this.radar.alerts.add(t.symbol, `trouble${t.id}`, `Check ${t.label} in Kite`, text, -1, true);
  }

  /** Every share is out: the trade's result. */
  finish(t, reason) {
    const out = this.exits(t);
    const n = out.reduce((a, o) => a + o.filled, 0);
    const price = r2(out.reduce((a, o) => a + o.filled * o.price, 0) / n);
    const r = result(t, price, t.day);
    this.store.update('agent_trades', t.id, { status: 'CLOSED', exit: price, closed_at: this.now(), exit_reason: reason, last: price, ...r });
    this.base = r2((this.base || 0) + r.net);
    this.tracks.delete(t.id);
    this.store.event('EXIT', `${t.label} ${ENDED[reason]} at ${price}. Result after estimated charges ₹${r.net}.`, { trade: t.id });
    this.notify(this.soldNote(this.store.trade(t.id)));
    this.accountsAt = 0; // read the wallet again
    this.changed();
  }

  /** Zerodha holds fewer shares than we think. Our stop must not stay as it is: it would sell what is not there. */
  async closedOutside(t, late, mine) {
    const book = await this.broker.book().catch(() => null);
    if (!book) return;
    const row = this.exitOrder(t);
    const o = row && this.find(row, book);
    if (o?.filled) return; // our own order did it: the next look records that
    if (o && !o.done) {
      try {
        await this.broker.cancel(o.id);
      } catch (err) {
        this.trouble(t, err);
        return;
      }
    }
    if (row) this.store.update('agent_orders', row.id, { status: 'CANCELLED', note: 'The position was already closed' });
    const gone = this.left(t) - mine;
    const side = t.dir > 0 ? 'SELL' : 'BUY';
    const ours = new Set(this.store.all('SELECT broker_id FROM agent_orders').map(x => x.broker_id)); // an earlier trade in this stock today is ours too
    const other = book.filter(x => x.symbol === t.symbol && x.side === side && x.filled && !ours.has(x.id)).pop();
    const reason = late ? 'LATE' : 'OUTSIDE';
    this.store.insert('agent_orders', { at: this.now(), risk_id: t.risk_id, trade_id: t.id, purpose: reason, key: t.key, side, qty: gone, limit_price: null, status: 'FILLED', filled: gone, price: other?.price || t.last || t.entry, note: other ? 'Closed outside this app' : 'Price estimated: Zerodha’s order book no longer shows it' });
    if (mine) this.track(t.id).stopTriedAt = 0; // the rest gets a new stop at the next look
    else this.finish(t, reason);
  }

  notify(n) {
    if (this.radar.settings.trades) this.radar.alerts.add(n.symbol, n.type, n.title, n.text, n.dir, true);
  }

  /** Closes everything now: the user's button, or Claude. */
  async closeAll(reason = 'MANUAL', ids = null, note = null) {
    const list = this.store.open().filter(t => !ids || ids.includes(t.id));
    if (!list.length) return 0;
    if (!this.live()) throw bad('Zerodha is not connected, so nothing can be sold from here. Log in on the Settings page.');
    if (!this.clock().open) throw bad('The market is closed. Zerodha closes intraday positions itself.');
    let n = 0;
    for (const t of list) {
      if (await this.exit(t.id, reason, note)) n++;
    }
    return n;
  }

  /** The Sell now button of one stock. */
  async sellOne(id) {
    if (!Number.isInteger(id)) throw bad('Choose a stock to sell.'); // never read as "all of them"
    if (!this.store.open().some(t => t.id === id)) throw bad('This stock is already sold.');
    if (!await this.closeAll('MANUAL', [id])) throw bad('Zerodha did not take the sell order. Try again, or sell it in Kite.');
    return { ok: true };
  }

  // ------------------------------------------------------------------ new trades

  async think() {
    let s = this.riskState();
    const say = reason => {
      const text = s.openPositions ? `Watching ${s.openPositions} stock${s.openPositions === 1 ? '' : 's'}. ${reason}` : reason;
      if (this.activity === text) return;
      this.activity = text;
      this.changed();
    };
    if (!s.openPositions && (this.blocked || !s.enabled)) return say(this.blocked || 'Switched off');
    if (!s.live) return say('Waiting for a Zerodha login');
    if (!s.marketOpen) {
      say('Waiting for the market to open');
      return this.report(s);
    }
    if (s.openPositions && this.now() - Math.max(this.reviewAt, Math.min(...s.open.map(t => t.opened_at))) >= REVIEW_MS) {
      await this.review(s);
      s = this.riskState(); // Claude took seconds, and may have sold something
    }
    if (!s.enabled) return say(this.blocked || 'Switched off, so no new buys');
    if (this.pending().length) return say('Waiting for Zerodha to confirm an order');
    if (s.killed) return say('Emergency stop is on');
    if (this.impossible()) return say(this.impossible());
    if (!this.ordersAllowed) return say(this.kite.configured ? 'Waiting for the Zerodha developer login' : 'Waiting for you to allow orders at Zerodha');
    if (s.minute < FIRST_ENTRY) return say('Waiting for the first 15 minutes to finish');
    if (s.minute > LAST_ENTRY) return say('No new trades after 14:45');
    if (s.tradesToday >= s.cfg.max_trades) return say(`Done for today: ${s.tradesToday} of ${s.cfg.max_trades} trades used`);
    if (s.lossesInRow >= s.cfg.max_losses) return say(`Stopped for today after ${s.lossesInRow} losses in a row`);
    if (s.openPositions >= slots(s.cfg, s.equity)) return say(`It holds ${s.cfg.full_wallet ? 'one stock with the whole wallet' : `${s.openPositions} of ${slots(s.cfg, s.equity)} stocks`}, so it buys again after a sale`);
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
      const mix = settings.buy_rule.startsWith('mix');
      if (mix || settings.buy_rule === 'strength') { // futures positions count here, as in the strength the pages show
        const strong = findStrong({ ...sd, candles }, settings.min_strength);
        if (strong) out.push(strong);
        if (!mix) continue;
      }
      for (const sig of findSignals({ ...sd, candles, oi: 0, oi_base: 0 })) {
        if (settings.buy_rule !== 'claude' && sig.strategy !== 'breakout') continue;
        if (settings.buy_rule === 'mix' && sig.dir < 0) continue; // selling short is the owner's own choice
        sig.oi = radar.results.get(sd.symbol)?.oi?.label || null;
        if (sd.kind === 'stock') out.push({ ...sig, kind: 'stock', entry: sig.reference, lot: 1, key: `NSE:${sd.symbol}`, label: sd.symbol });
        else {
          const o = await this.optionFor(sig).catch(err => ({ error: err.message }));
          if (o.error) this.store.event('SKIP', `${sig.symbol}: ${o.error}`, { signal: sig.id });
          else out.push(o);
        }
      }
    }
    const cheap = settings.buy_rule !== 'claude' && settings.prefer === 'cheap';
    return out.sort((a, b) => (cheap ? a.entry - b.entry : 0) || b.score - a.score);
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
    const blockers = {}; // what stopped each one first
    for (const setup of found) {
      const t = withMargins(setup, this.settings);
      const r = evaluate(t, s, null);
      this.store.risk(t, 'FIRST', null, r);
      if (r.approved) passed.push({ t, r });
      else (n => (blockers[n] = (blockers[n] || 0) + 1))(r.checks.find(c => !c.ok).name);
    }
    const time = new Date(this.now()).toLocaleTimeString('en-IN', { timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit', hour12: false });
    const strength = this.settings.buy_rule === 'strength';
    const top = passed.length ? null : Object.entries(blockers).sort((a, b) => b[1] - a[1])[0]?.[0];
    this.activity = `Checked at ${time}: ${found.length} ${strength ? `rising stock${found.length === 1 ? '' : 's'} over strength ${this.settings.min_strength}` : `setup${found.length === 1 ? '' : 's'}`}, ${passed.length} within the limits${top ? `. Mostly stopped by: ${top.toLowerCase()}` : ''}`;
    this.changed();
    if (!passed.length) return;
    if (this.settings.buy_rule !== 'claude') {
      let failed = 0;
      for (const { t } of passed) { // first in line first, until the stocks, the money or a limit is used up
        if (this.pending().length || failed === 3) return;
        if (!evaluate(t, this.riskState(), null).approved) continue; // the buys before it changed what still fits
        if (!(await this.enter(t))) failed++;
      }
      return;
    }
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

  /** One buy at a time: the trader and the Buy button must not both spend the same money. */
  async enter(chosen, decision) {
    if (this.entering) return undefined;
    this.entering = true;
    try {
      return await this.checkAndOrder(chosen, decision);
    } finally {
      this.entering = false;
    }
  }

  /** The gate again on a fresh quote, with the state as it is NOW: the stop button may have been pressed meanwhile. */
  async checkAndOrder(chosen, decision) {
    const problem = await this.preflight(chosen).catch(err => `Zerodha did not answer (${err.message})`);
    if (problem) return void this.store.event('SKIP', `${chosen.label}: ${problem}, so no order was sent`);
    const q = await this.quote(chosen.key).catch(() => null);
    if (!q) return void this.store.event('SKIP', `${chosen.label}: no fresh price, so no order was sent`);
    const t = withMargins(chosen, this.settings, (chosen.dir > 0 ? q.ask : q.bid) || chosen.entry);
    const r = evaluate(t, this.riskState(), q);
    const riskId = this.store.risk(t, 'FINAL', q, r);
    if (!r.approved) return void this.store.event('REFUSED', `${t.label}: ${r.checks.filter(c => !c.ok).map(c => `${c.name.toLowerCase()} (${c.detail})`).join('; ')}`, { risk: riskId });
    return this.order(riskId, t, r, decision);
  }

  /** What must be true at Zerodha before a buy. Returns the problem, or null. */
  async preflight(t) {
    await this.refreshFunds();
    if (!this.funds) return 'the wallet could not be read';
    // without this permission a sell could wait for an approval while the price falls
    this.ordersAllowed = await this.broker.permitted();
    if (!this.ordersAllowed) return this.kite.configured ? 'the Zerodha developer login has ended' : 'you have not allowed this app’s orders at Zerodha';
    await this.broker.tick(t.symbol);
    const mine = new Map(this.store.open().map(o => [o.symbol, this.left(o) * o.dir])); // before asking: a sale may happen meanwhile
    const [held, book] = [await this.broker.positions(), await this.broker.book()];
    for (const [symbol, n] of held) if (n && (Math.sign(n) !== Math.sign(mine.get(symbol) || 0) || Math.abs(n) > Math.abs(mine.get(symbol)))) return 'Zerodha already holds an intraday position that this app did not open';
    const ours = new Set(this.store.all('SELECT broker_id, tag FROM agent_orders WHERE trade_id IS NOT NULL').flatMap(o => [o.broker_id, o.tag]).filter(Boolean));
    if (book.some(o => !o.done && (o.symbol === t.symbol || (o.product === 'MIS' && !ours.has(o.id) && !ours.has(o.tag))))) return 'another order is still open at Zerodha';
    return null;
  }

  async order(riskId, t, r, decision) {
    const approval = this.store.all(`SELECT approved, stage FROM agent_risk WHERE id = ?`, riskId)[0];
    if (!approval?.approved || approval.stage !== 'FINAL') throw new Error('No order without an approved risk check');
    const side = t.dir > 0 ? 'BUY' : 'SELL';
    const tick = await this.broker.tick(t.symbol);
    const limit = toTick(r.entry * (1 + t.dir * ENTRY_LIMIT[t.kind]), tick, t.dir);
    // the unique index on risk_id makes a second entry on the same approval impossible
    const id = this.store.insert('agent_orders', { at: this.now(), risk_id: riskId, purpose: 'ENTRY', key: t.key, side, qty: r.qty, limit_price: limit, status: PENDING });
    const tag = this.tag(id);
    const drop = note => {
      this.store.update('agent_orders', id, { status: 'CANCELLED', note });
      this.store.event('ORDER', `${t.label}: nothing was bought. ${note}.`, { order: id });
      return null;
    };
    if (this.settings.killed || !this.settings.enabled || this.stopped || this.blocked) return drop('Stopped before the order was sent');
    this.sending = true; // the watcher leaves this order alone meanwhile
    try {
      try {
        // IOC: fills at this price or better at once, and Zerodha cancels the rest
        const broker = await this.broker.place({ symbol: t.symbol, side, qty: r.qty, type: 'LIMIT', price: limit, validity: 'IOC', tag });
        this.store.update('agent_orders', id, { broker_id: broker });
      } catch (err) {
        if (err.refused) return drop(err.message);
        this.store.event('ORDER', `${t.label}: ${err.message}. Looking for the order in Zerodha’s order book.`, { order: id });
      }
      for (let i = 0; i < 10; i++) {
        await this.sleep(1000);
        const book = await this.broker.book().catch(() => null);
        const row = this.pending().find(x => x.id === id);
        const trade = book && (await this.settleEntry(row, book));
        if (trade || !this.pending().some(x => x.id === id)) return trade || null;
      }
      return null; // still open: the watcher keeps looking
    } finally {
      this.sending = false;
    }
  }

  /** An entry order whose result may now be known. Returns the trade's id once it filled. */
  async settleEntry(row, book) {
    const o = this.find(row, book);
    const drop = note => {
      this.store.update('agent_orders', row.id, { status: 'CANCELLED', note });
      this.store.event('ORDER', `${row.key.split(':')[1]}: nothing was bought. ${note}.`, { order: row.id });
      return null;
    };
    if (!o) return this.now() - row.at > LOST_MS ? drop(getISTParts(new Date(row.at)).dateStr === this.clock().day ? 'Zerodha never received the order' : 'Zerodha gave no answer that day, so check that day in Kite') : null;
    if (!o.done) return null;
    if (!o.filled) return drop(o.note || 'The price moved away before it filled');
    return this.opened(row, o);
  }

  /** Zerodha filled the entry: record the trade and put its stop order there. */
  async opened(row, o) {
    const saved = this.store.all('SELECT signal, result FROM agent_risk WHERE id = ?', row.risk_id)[0];
    const signal = JSON.parse(saved.signal);
    const { risk } = JSON.parse(saved.result);
    const d = this.store.all(`SELECT id, output FROM agent_decisions WHERE kind = 'ENTRY' AND output IS NOT NULL AND at <= ? ORDER BY id DESC LIMIT 1`, row.at)[0];
    const byUser = signal.strategy === 'manual';
    const byRule = byUser || signal.strategy === 'strength' || this.settings.buy_rule !== 'claude'; // Claude had no part in this one
    const said = byUser ? { reason: signal.reasons[0] } : byRule ? { reason: signal.strategy === 'strength' ? `${signal.reasons[0]}, over your minimum` : signal.reasons[0] } : d ? JSON.parse(d.output) : {};
    const t = withMargins(signal, this.settings, o.price); // the margins count from the price really paid
    const tick = await this.broker.tick(t.symbol).catch(() => 0.05);
    const [stop, target] = [t.stop, t.target].map(p => toTick(p, tick, t.dir));
    const tradeId = this.store.insert('agent_trades', {
      signal_id: t.id, risk_id: row.risk_id, decision_id: byRule ? null : d?.id ?? null, symbol: t.symbol, kind: t.kind, key: t.key, label: t.label, strategy: t.strategy, version: t.version, dir: t.dir, qty: o.filled, entry: o.price,
      stop, target, risk: risk ?? 0, day: getISTParts(new Date(row.at)).dateStr, opened_at: row.at, status: 'OPEN', last: o.price, last_at: this.now(), why: said.reason ?? null, confidence: said.confidence ?? null,
    });
    this.store.update('agent_orders', row.id, { status: o.filled < row.qty ? 'PARTIAL' : 'FILLED', filled: o.filled, price: o.price, trade_id: tradeId });
    this.track(tradeId).heldAt = this.now(); // Zerodha's position list can lag behind a fresh buy
    const word = t.dir > 0 ? 'Bought' : 'Sold short';
    this.store.event('ENTRY', `${word} ${o.filled} ${t.label} at ${o.price}${o.filled < row.qty ? ` (asked for ${row.qty})` : ''}. Stop ${stop}, target ${target}.`, { trade: tradeId });
    this.notify(this.boughtNote(this.store.trade(tradeId)));
    await this.sendExit(this.store.trade(tradeId), 'STOP', stop);
    this.changed();
    return tradeId;
  }

  /** Once after the close, Claude reviews the day's trades. */
  async report(s) {
    if (s.minute < 935 || !s.today.length || s.open.length) return;
    if (this.store.all(`SELECT id FROM agent_events WHERE type = 'REPORT' AND at >= ?`, Date.parse(`${s.day}T00:00:00+05:30`)).length || this.reportTried === s.day) return;
    this.reportTried = s.day;
    const trades = s.today.map(t => ({ instrument: t.label, side: t.dir > 0 ? 'long' : 'short', strategy: t.strategy, entry: t.entry, exit: t.exit, how_it_ended: t.exit_reason, charges: t.charges, net: t.net, reason_to_enter: t.why }));
    const d = await this.consult('REPORT', s, [], 'You review one day of intraday trades. Use only the numbers given. In plain words: what happened (summary, up to 3 sentences) and one thing to watch next time (lesson, 1 sentence). A few trades prove nothing, so do not claim a pattern.', REPORT_SCHEMA, { trades });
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
    const start = r2(a.equity - a.realised - a.unrealised);
    let run = start;
    let peak = run;
    let drawdown = 0;
    const curve = [...closed].sort((x, y) => x.closed_at - y.closed_at).map(t => {
      run = r2(run + t.net);
      peak = Math.max(peak, run);
      drawdown = Math.max(drawdown, peak > 0 ? ((peak - run) / peak) * 100 : 0);
      return { at: t.closed_at, value: run };
    });
    const { day } = this.clock();
    return {
      mode: 'REAL', blocked: this.blocked, enabled: this.settings.enabled, killed: this.settings.killed, activity: this.activity, claude_error: this.claudeError || null,
      market: { open: m.open, phase: m.phase, next: m.nextEventMs, countdown: m.countdownText, hours: '09:15 to 15:30', entries: '09:30 to 14:45', flat_by: '15:15', holidays: [...NSE_HOLIDAYS].filter(d => d >= day).slice(0, 4) },
      accounts: { claude: this.claudeAccount || null, zerodha: { connected: this.live(), sample: this.radar.sample, funds: this.funds || null, orders_allowed: Boolean(this.ordersAllowed), developer: { configured: this.kite.configured, connected: this.kite.connected, user: this.kite.connected ? this.kite.session.name : null, ip: process.env.KITE_STATIC_IP || null }, approval_url: this.approvalUrl || null } },
      account: { capital: start, equity: a.equity, cash: a.cash, realised: a.realised, unrealised: a.unrealised, day: a.dayPnl, week: a.weekPnl, trades_today: a.tradesToday, losses_in_row: a.lossesInRow },
      today: this.today(a),
      stats: { closed: closed.length, win_rate: closed.length ? Math.round((wins.length / closed.length) * 1000) / 10 : null, profit_factor: lost > 0 ? r2(sum(wins, 'net') / lost) : null, charges: sum(closed, 'charges'), expectancy: closed.length ? r2(a.realised / closed.length) : null, drawdown: r2(drawdown), curve },
      limits: { risk: r2((a.equity * riskPct(this.settings)) / 100), day: r2((a.dayStartEquity * this.settings.daily_loss_pct) / 100), week: r2((a.weekStartEquity * this.settings.weekly_loss_pct) / 100) },
      open: a.open.map(t => ({ ...t, pnl: this.unrealised(t), selling: this.closing.has(this.exitOrder(t)?.id) })), orders: this.orders(), settings: this.settings, margin_example: marginExample(this.settings, day, a.equity), models: claude.MODELS, ranges: LIMITS,
    };
  }

  /** The latest buys and sells, newest first. A closing order carries its trade's result. */
  orders(limit = 30) {
    return this.store.all(`SELECT o.id, o.at, o.side, o.purpose, o.filled AS qty, o.price, t.symbol, t.label, t.dir, t.strategy, CASE WHEN o.purpose = 'ENTRY' THEN NULL ELSE t.net END AS net
      FROM agent_orders o JOIN agent_trades t ON t.id = o.trade_id WHERE o.filled > 0 ORDER BY o.id DESC LIMIT ?`, limit);
  }

  /** Why nothing at all can be bought now, in plain words. */
  waits(s) {
    const { cfg } = s;
    const dayLimit = (s.dayStartEquity * cfg.daily_loss_pct) / 100;
    const weekLimit = (s.weekStartEquity * cfg.weekly_loss_pct) / 100;
    return [
      this.blocked, !this.blocked && !cfg.enabled && 'The AI Trader is switched off', cfg.killed && 'The emergency stop is on', this.impossible()?.replace(/\.$/, ''),
      !s.live && 'Zerodha is not logged in', s.live && !this.ordersAllowed && 'Zerodha does not take orders yet: the developer login is missing',
      !s.marketOpen ? 'The market is closed' : s.minute < FIRST_ENTRY ? 'Buying starts at 09:30' : s.minute > LAST_ENTRY && 'No new buys after 14:45',
      s.openPositions >= slots(cfg, s.equity) && `It holds ${cfg.full_wallet ? 'one stock with the whole wallet' : `${s.openPositions} of ${slots(cfg, s.equity)} stocks`}, so it buys again after a sale`, this.pending().length > 0 && 'It waits for Zerodha to confirm an order',
      s.tradesToday >= cfg.max_trades && `Today’s ${cfg.max_trades} trades are used up`, s.lossesInRow >= cfg.max_losses && `It stops after ${cfg.max_losses} losses in a row`,
      -s.dayPnl >= dayLimit && s.dayPnl < 0 && 'The daily loss limit is reached', -s.weekPnl >= weekLimit && s.weekPnl < 0 && 'The weekly loss limit is reached',
    ].filter(Boolean);
  }

  /** One stock as a buy: how many shares fit, and what stands against it. byUser: picked on the Board, so the strength rule does not apply. */
  offer(r, s, waiting, byUser = false) {
    const { cfg } = s;
    const rs = v => `₹${Math.round(v).toLocaleString('en-IN')}`;
    const row0 = (r, price, qty, t, why) => ({ symbol: r.symbol, name: r.name, price, score: r.score, change_pct: r.change_pct, qty, cost: r2(qty * price), stop: t.stop, target: t.target, why });
    const price = this.radar.price(r.symbol)?.ltp || r.ltp;
    const t = withMargins(strongBuy(r, r, price, 0), cfg);
    const { qty, checks } = evaluate(t, s, null);
    const failed = new Set(checks.filter(c => !c.ok).map(c => c.name));
    const why = [];
    if (!byUser && r.score <= cfg.min_strength) why.push(`Strength ${r.score} is not over ${cfg.min_strength}`);
    const have = s.open.some(o => o.symbol === r.symbol);
    if (have) why.push('You hold it now');
    else if (s.busySymbols.has(r.symbol)) why.push('Already traded today');
    if (failed.has('Orders accepted')) why.push('Two orders today bought nothing');
    const dear = !byUser && !underLimit(price, cfg);
    if (dear) why.push(`Over your price limit: it buys only stocks under ${rs(cfg.max_price)}`);
    if (have || dear) return row0(r, price, qty, t, why);
    if (!qty) {
      const fitsWallet = size(t, { ...s, cash: s.equity }).qty > 0; // with nothing held and nothing lost today
      why.push(!fitsWallet ? `Too expensive: one share is ${rs(price)}, which needs a wallet of about ${rs(walletFor(t, cfg, s.day))}`
        : failed.has('Daily loss limit') ? 'Even one share could pass your daily loss limit' : failed.has('Weekly loss limit') ? 'Even one share could pass your weekly loss limit'
          : `Not enough free money: one share is ${rs(price)}, and ${rs(Math.max(0, s.cash))} is free while it holds other stocks`);
    } else {
      if (failed.has('Charges are small enough')) why.push('Charges would eat too much of it');
      if (failed.has('Reward for the risk')) why.push('The profit is too small for the risk after charges');
      if ((failed.has('Daily loss limit') || failed.has('Weekly loss limit')) && !waiting.length) why.push('A loss here would pass your loss limit');
    }
    return row0(r, price, qty, t, why);
  }

  /** Every rising stock with its share count, for the Buy buttons on the Board. */
  offers() {
    const s = this.riskState();
    const waiting = this.waits(s);
    const rising = [...this.radar.results.values()].filter(r => r.kind === 'stock' && r.bias === 'bullish');
    return {
      waiting, low: s.equity > 0 ? r2(s.equity / slots(s.cfg, s.equity)) : 100, // one stock's share of the wallet
      stocks: Object.fromEntries(rising.map(r => this.offer(r, s, waiting, true)).map(({ symbol, qty, price, cost, stop, target, why }) => [symbol, { qty, price, cost, stop, target, why }])),
    };
  }

  /** The Buy button of one stock. The user picks the stock; the limits, the share count and the exits stay the trader's. */
  async buyOne(symbol) {
    const r = typeof symbol === 'string' ? this.radar.results.get(symbol) : null;
    if (r?.kind !== 'stock') throw bad('Choose a stock to buy.');
    if (r.bias !== 'bullish') throw bad(`${symbol} is not rising now, so it cannot be bought here.`);
    const s = this.riskState();
    const waiting = this.waits(s);
    const { price, why } = this.offer(r, s, waiting, true);
    if (waiting.length || why.length) throw bad(`Not bought: ${[...waiting, ...why].join('. ')}.`);
    if (this.entering) throw bad('Another buy is being sent. Try again in a moment.');
    const last = this.store.all('SELECT MAX(id) AS id FROM agent_events')[0].id || 0;
    const id = await this.enter({ ...strongBuy(r, r, price, 0), id: `${symbol}-manual-${this.now()}`, strategy: 'manual', reasons: ['You bought it on the Board'] });
    if (!id) throw bad(this.store.all(`SELECT text FROM agent_events WHERE id > ? AND type IN ('SKIP', 'REFUSED', 'ORDER') ORDER BY id DESC LIMIT 1`, last)[0]?.text || 'Zerodha has not confirmed the order yet. Check the AI Trader page.');
    const t = this.store.trade(id);
    return { ok: true, qty: t.qty, entry: t.entry, stop: t.stop, target: t.target };
  }

  /** What the trader would buy next, and for every strong stock why it does not buy it. Uses the strength the pages show. */
  nextBuys() {
    const s = this.riskState();
    const { cfg } = s;
    const stocks = [...this.radar.results.values()].filter(r => r.kind === 'stock' && r.score > 0);
    const rising = stocks.filter(r => r.bias === 'bullish').sort((a, b) => b.score - a.score);
    const over = rising.filter(r => r.score > cfg.min_strength);
    if (cfg.prefer === 'cheap') over.sort((a, b) => a.ltp - b.ltp || b.score - a.score);
    const waiting = this.waits(s);
    const rs = v => `₹${Math.round(v).toLocaleString('en-IN')}`;
    const row = r => this.offer(r, s, waiting);
    const list = [...over.slice(0, 25), ...rising.filter(r => r.score <= cfg.min_strength).slice(0, 5)].map(row);
    // one sentence for why nothing is in line
    const strong = list.filter(x => x.score > cfg.min_strength);
    const count = re => strong.filter(x => x.why.some(y => re.test(y))).length;
    const parts = [[count(/^Over your price limit/), `not under ${rs(cfg.max_price)}`], [count(/^Too expensive/), 'too expensive'], [count(/^Not enough free/), 'waiting for free money'], [count(/^You hold/), 'held now'], [strong.filter(x => x.why.includes('Already traded today')).length, 'already traded today']].filter(([k]) => k);
    const each = !cfg.full_wallet && cfg.prefer === 'cheap' && cfg.max_open > 1 ? ` Each of up to ${slots(cfg, s.equity)} stocks gets about ${rs(s.equity / slots(cfg, s.equity))} of your ${rs(s.equity)}, so a share must cost less than that.` : '';
    const why_none = !strong.length ? `No rising stock is over strength ${cfg.min_strength} now.` : `${strong.length} rising stock${strong.length === 1 ? ' is' : 's are'} over strength ${cfg.min_strength}: ${parts.map(p => p.join(' ')).join(', ') || 'none fits your limits'}.${count(/^Too expensive/) ? each : ''}`;
    return { why_none, rule: cfg.buy_rule, prefer: cfg.prefer, min: cfg.min_strength, max_price: cfg.max_price, full_wallet: cfg.full_wallet, wallet: s.equity, free: Math.max(0, s.cash), held: s.openPositions, max_open: slots(cfg, s.equity), waiting, next: list.find(x => !x.why.length) || null, list, over: over.length, falling: stocks.filter(r => r.bias === 'bearish' && r.score > cfg.min_strength).length, updated: this.radar.updatedAt || null };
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

  /** The first time needs `real`: the user's own yes to trading with real money. */
  setEnabled(on, real = false) {
    if (on && this.blocked) throw bad(this.blocked);
    if (on && !real && !this.settings.real_money) throw bad('Switch the AI Trader on from Home the first time, and confirm there that it trades with real money.');
    this.activity = on ? 'Starting' : 'Switched off';
    return this.save({ enabled: Boolean(on), ...(on ? { real_money: true } : {}) }, on ? 'Switched on with real money' : 'Switched off');
  }

  /**
   * Gets the link to Zerodha's page where the user allows this app's orders. Zerodha shows that page only for an
   * order, so this asks for one that cannot trade: one share, 5% below the price, cancelled at once if not filled.
   */
  async askPermission() {
    if (this.blocked) throw bad(this.blocked);
    if (!this.live()) throw bad('Log in with Zerodha first.');
    if (this.kite.configured) return { allowed: this.kite.connected, url: this.kite.connected ? null : this.kite.start() };
    if (!(this.ordersAllowed = await this.broker.permitted())) {
      try {
        await this.broker.place({ ...(await this.harmless()), ask: true });
      } catch (err) {
        if (!err.approvalUrl) throw bad(`Zerodha did not send its approval page: ${err.message}`);
        this.store.event('SETTINGS', 'Opened Zerodha’s page for allowing orders');
        return { allowed: false, url: err.approvalUrl };
      }
      this.ordersAllowed = await this.broker.permitted();
    }
    this.changed();
    return { allowed: this.ordersAllowed, url: null };
  }

  /** One share, 5% below the price, cancelled at once if not filled: an order that should never trade. */
  async harmless() {
    const s = [...this.service.state.stocksBySymbol.values()].filter(x => x.ltp > 0).sort((a, b) => a.ltp - b.ltp)[0];
    if (!s) throw bad('Prices have not loaded yet. Try again in a minute.');
    return { symbol: s.symbol, side: 'BUY', qty: 1, type: 'LIMIT', price: toTick(s.ltp * 0.95, await this.broker.tick(s.symbol), -1), validity: 'IOC', tag: 'TRPERMISSION' };
  }

  // ------------------------------------------------------------------ the developer login (Kite Connect)

  saveKite({ key, secret } = {}) {
    const [k, v] = [key, secret].map(x => String(x ?? '').trim());
    if (this.store.open().length || this.pending().length) throw bad('A position or order is open. Change the connection after it closes.');
    if ((k || v) && ![k, v].every(x => /^[A-Za-z0-9]{8,64}$/.test(x))) throw bad('Copy the API key and the API secret exactly as developers.kite.trade shows them.');
    this.kite.forget();
    this.service._saveEnv({ KITE_CONNECT_API_KEY: k, KITE_CONNECT_API_SECRET: v });
    this.ordersAllowed = false;
    this.accountsAt = 0;
    this.store.event('SETTINGS', k ? 'Zerodha developer keys saved' : 'Zerodha developer keys removed');
    this.changed();
    return this.status();
  }

  async finishKite(query) {
    const s = await this.kite.finish(query);
    const prices = this.radar.client.getStatus?.().user?.userId;
    if (prices && s.user && prices !== s.user) {
      this.kite.forget();
      throw bad('This is a different Zerodha account from the one that shows prices and the wallet. Use the same account for both.');
    }
    this.store.event('SETTINGS', 'Zerodha developer login done');
    await this.refreshAccounts();
    return s;
  }

  /** The user's own check that Zerodha takes orders from this server, before a real trade depends on it. */
  async testOrder() {
    if (this.blocked) throw bad(this.blocked);
    if (!this.kite.connected) throw bad('Log in with Zerodha developer first.');
    if (this.store.open().length || this.pending().length || this.sending) throw bad('The AI Trader has an open position or order. Test after it closes.');
    if (!this.clock().open) throw bad('The market is closed. Send the test order between 09:15 and 15:30 on a trading day.');
    const o = await this.harmless();
    const what = `one ${o.symbol} at ${o.price}`;
    let id;
    try {
      id = await this.broker.place(o);
    } catch (err) {
      this.store.event('ORDER', `Test order (${what}) failed: ${err.message}`);
      throw bad(err.refused ? `Zerodha refused the test order: ${err.message}` : `No clear answer from Zerodha: ${err.message}. Look at your orders in Kite.`);
    }
    let row;
    for (let i = 0; i < 6 && !row?.done; i++) {
      await this.sleep(1000);
      row = (await this.broker.book().catch(() => [])).find(x => x.id === id);
    }
    const text = row?.filled ? `The test order for ${what} was filled. Sell that share in Kite.`
      : row?.status === 'REJECTED' ? `Zerodha took the test order but then rejected it: ${row.note || 'no reason given'}`
        : row?.done ? `It works. Zerodha took the test order (${what}) and cancelled it, and nothing was bought.` : `Zerodha took the test order (${what}). Check in Kite that it was cancelled.`;
    this.store.event('ORDER', text);
    return { ok: Boolean(row?.done && !row.filled && row.status !== 'REJECTED'), text };
  }

  setKilled(on) {
    return this.save({ killed: Boolean(on) }, on ? 'Emergency stop pressed: no new trades' : 'Emergency stop released');
  }

  updateSettings(body = {}) {
    const next = {};
    for (const [k, [lo, hi]] of Object.entries({ ...LIMITS, min_confidence: [0, 100] })) {
      if (!(k in body)) continue;
      const n = body[k] === '' || body[k] === null ? NaN : Number(body[k]);
      const whole = ['max_trades', 'max_open', 'max_losses', 'min_confidence', 'min_strength'].includes(k);
      if (!Number.isFinite(n) || n < lo || n > hi || (whole && !Number.isInteger(n))) throw bad(`${k.replace(/_/g, ' ')} must be ${whole ? 'a whole number ' : ''}between ${lo} and ${hi}`);
      next[k] = n;
    }
    if ('exit_mode' in body) {
      if (!['percent', 'plan'].includes(body.exit_mode)) throw bad('Choose your own margins or the setup\'s own exits');
      next.exit_mode = body.exit_mode;
    }
    if ('buy_rule' in body) {
      if (!['mix', 'mixshort', 'strength', 'breakout', 'claude'].includes(body.buy_rule)) throw bad('Choose the strength rule, breakouts or Claude');
      next.buy_rule = body.buy_rule;
    }
    if ('retrade' in body) {
      if (![true, false, 'true', 'false'].includes(body.retrade)) throw bad('Choose whether to buy the same stock again');
      next.retrade = String(body.retrade) === 'true';
    }
    if ('full_wallet' in body) {
      if (![true, false, 'true', 'false'].includes(body.full_wallet)) throw bad('Choose the whole wallet or a shared one');
      next.full_wallet = String(body.full_wallet) === 'true';
    }
    if ('prefer' in body) {
      if (!['cheap', 'strong'].includes(body.prefer)) throw bad('Choose the cheapest or the strongest first');
      next.prefer = body.prefer;
    }
    const merged = { ...this.settings, ...next };
    if (!ownExits(merged) && ['buy_rule', 'exit_mode', 'profit_pct', 'loss_pct', 'min_rr', 'max_cost_share'].some(k => k in next && next[k] !== this.settings[k])) {
      const { problem } = marginExample(merged, this.clock().day);
      if (problem) throw bad(problem);
    }
    if ('model' in body) {
      if (!Object.hasOwn(claude.MODELS, body.model)) throw bad('Unknown Claude model');
      next.model = body.model;
    }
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
