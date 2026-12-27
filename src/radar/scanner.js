'use strict';

/**
 * Runs the radar: collects several days of 5-minute candles for every F&O stock, NIFTY, BANKNIFTY and the
 * MCX futures, analyses them each minute, and feeds the Board, MCX, Charts, X-Ray and Paper pages.
 *
 * Stocks share the terminal's own data (its price, today's tape, futures OI), so the pages cannot disagree.
 * Everything comes through the one paced Zerodha connection. Before the login the built-in sample is used.
 */
const fs = require('node:fs');
const path = require('node:path');
const { istDay, sessionDay, sessionLive, sessionCloseMs } = require('../engine/live-path');
const { dailyOiSeries } = require('../engine/oi-buildup');
const { analyze, round } = require('./analysis');
const { underlyingPlan } = require('./plan');
const { fillGreeks, buildHelper } = require('./options');
const { INDICES, MCX, MCX_GROUPS } = require('./universe');
const { Contracts } = require('./contracts');
const { Alerts, DEFAULTS } = require('./alerts');
const { PaperBook } = require('./paper');
const { sampleCandles, sampleExpiries, sampleChain, sampleStep } = require('./sample');
const { aggregate, dayNo, dayStr, openMinute, isOpen, mcxCloseMinute, squareOffMinute, hhmm, IST_SEC } = require('./sessions');

const KEEP_SESSIONS = 10;
const HISTORY_DAYS = 18; // calendar days that hold at least KEEP_SESSIONS sessions
const TICK_MS = 10000;
const SCAN_MS = 60000;
const QUOTE_MS = 30000;
const STALE_MS = 3 * 60000; // older prices never fill or stop a paper trade
const STRIKES_EACH_SIDE = 12;
const CARD = ['symbol', 'name', 'sector', 'kind', 'ltp', 'change_pct', 'norm_move', 'score', 'bias', 'zone', 'in_zone', 'support', 'resistance', 'stop_liquidity', 'target_liquidity', 'oi', 'trap', 'rvol', 'efficiency', 'vwap', 'lot_size', 'mtf', 'htf_confluence', 'has_volume'];
const TIMEFRAMES = { 5: 5, 15: 15, 60: 60 };

const bad = (msg, status = 400) => Object.assign(new Error(msg), { status });
const prevSession = day => sessionDay(Date.parse(`${day}T00:01:00+05:30`));
const toBar = c => ({ t: Math.floor(c.ts / 1000), o: c.o, h: c.h, l: c.l, c: c.c, v: c.v || 0, oi: c.oi || 0 });
const by = (a, b) => b.score - a.score || Math.abs(b.change_pct) - Math.abs(a.change_pct);

function lastSessions(bars, n = KEEP_SESSIONS) {
  const days = [...new Set(bars.map(b => dayNo(b.t)))].slice(-n);
  return days.length ? bars.filter(b => dayNo(b.t) >= days[0]) : [];
}

class RadarScanner {
  constructor(service, { dir, contracts, send } = {}) {
    this.service = service;
    this.dir = dir;
    this.historyDir = path.join(dir, 'radar-history');
    this.contracts = contracts || new Contracts(dir);
    this.settings = { ...DEFAULTS, paper_eod: true, ...(service.store.getSetting('radar') || {}) };
    this.paper = new PaperBook(service.store.db, () => service.now());
    this.alerts = new Alerts({ config: () => this.settings, send, now: () => service.now(), onAlert: a => service.broadcast('radar-alert', a) });
    this.results = new Map();
    this.history = new Map(); // stock -> { to: last complete session, bars }
    this.extras = new Map(); // index or commodity -> { bars, quote, oi, oiBase, future, fetchedAt, … }
    this.optionPrices = new Map(); // key -> { ltp, at }
    this.chains = new Map();
    this.updatedAt = 0;
    this.quotesAt = 0;
    this.scanAt = 0;
    this.error = null;
    this.mode = null;
    this.timer = null;
  }

  now() {
    return this.service.now();
  }

  /** The app shows its built-in sample stocks (demo, or not signed in yet). */
  get sample() {
    return !this.service.state.universeSource || this.service.state.universeSource === 'SAMPLE';
  }

  get client() {
    return this.service.getBrokerClient();
  }

  start() {
    const run = () => this.tick().catch(err => {
      this.error = err.message;
    });
    run();
    this.timer = setInterval(run, TICK_MS);
    this.timer.unref?.();
  }

  stop() {
    this.stopped = true;
    clearInterval(this.timer);
  }

  open(kind) {
    return this.sample || isOpen(kind, new Date(this.now()));
  }

  async tick() {
    if (this.busy || this.stopped) return;
    this.busy = true;
    try {
      const mode = this.sample ? 'sample' : 'live';
      if (mode !== this.mode) {
        this.mode = mode;
        this.results = new Map();
        this.extras.clear();
        this.chains.clear();
        this.optionPrices.clear();
        this.alerts.prev.clear();
        this.alerts.prevTop = null;
        this.scanAt = 0;
      }
      if (mode === 'live' && this.client.isConnected()) {
        this.load().catch(err => {
          this.loading = null;
          this.error = err.message;
        });
        await this.refreshQuotes();
      }
      this.updatePaper();
      if (this.dirty || Date.now() - this.scanAt >= SCAN_MS) this.scan();
    } finally {
      this.busy = false;
    }
  }

  // ------------------------------------------------------------------ candles

  historyFile(sym) {
    return path.join(this.historyDir, `${encodeURIComponent(sym)}.json`);
  }

  /** The last session whose candles are final: today's own once it is 10 minutes past the close. */
  completeSession() {
    const now = this.now();
    const day = sessionDay(now);
    return !sessionLive(now) && now > sessionCloseMs(day) + 10 * 60000 ? day : prevSession(day);
  }

  readSaved(sym, need) {
    for (const file of [this.historyFile(sym), path.join(this.dir, 'backtest-cache', '5m', `${sym}.json`)]) {
      try {
        const { to, bars } = JSON.parse(fs.readFileSync(file, 'utf8'));
        if (to >= need && bars.length) return { to, bars: lastSessions(bars.map(([t, o, h, l, c, v]) => ({ t, o, h, l, c, v }))) };
      } catch {
        // not saved, or unreadable: fetched below
      }
    }
    return null;
  }

  /** Past sessions for every stock, one request each and only once a session; then indices and commodities. */
  async load() {
    if (this.loading || this.stopped || Date.now() < (this.loadRetryAt || 0)) return;
    this.loading = { done: 0, total: 0 };
    try {
      try {
        await this.contracts.load(this.now());
      } catch (err) {
        if (!this.contracts.day) this.error = err.message; // yesterday's list still works
      }
      const need = this.completeSession();
      const minimum = prevSession(sessionDay(this.now()));
      const stocks = [...this.service.state.stocksBySymbol.values()].sort((a, b) => Math.abs(b.chg_pct || 0) - Math.abs(a.chg_pct || 0));
      const todo = [];
      for (const { symbol } of stocks) {
        const have = this.history.get(symbol);
        if (have?.to >= need) continue;
        const saved = this.readSaved(symbol, need) || (have ? null : this.readSaved(symbol, minimum));
        if (saved) {
          this.history.set(symbol, saved);
          this.dirty = true;
        }
        if (!(saved?.to >= need)) todo.push(symbol);
      }
      this.loading.total = todo.length;
      await this.loadExtras(); // after the saved candles, so a Zerodha outage cannot hold those back
      const from = istDay(Date.parse(`${need}T12:00:00+05:30`) - HISTORY_DAYS * 86400000);
      for (const sym of todo) {
        if (this.stopped || this.sample || !this.client.isConnected()) break;
        const token = this.client.getInstrumentToken(sym);
        if (token) {
          const bars = lastSessions(((await this.client.fetchCandlesRange(token, '5minute', `${from} 09:15:00`, `${need} 15:30:00`)) || []).map(toBar));
          const entry = { to: need, bars };
          this.history.set(sym, entry);
          this.save(sym, entry);
          this.dirty = true;
        }
        this.loading.done++;
      }
      this.loadRetryAt = 0;
    } catch (err) {
      // a refusal or a dropped connection: go on from here later, keeping what has loaded
      this.loadRetryAt = Math.max(Date.now() + 30000, this.client.rateLimitedUntil || 0);
      if (err.status !== 429) this.error = err.message;
    } finally {
      this.loading = null;
    }
  }

  save(sym, { to, bars }) {
    try {
      fs.mkdirSync(this.historyDir, { recursive: true });
      const file = this.historyFile(sym);
      fs.writeFileSync(`${file}.tmp`, JSON.stringify({ to, bars: bars.map(b => [b.t, b.o, b.h, b.l, b.c, b.v]) }));
      fs.renameSync(`${file}.tmp`, file);
    } catch {
      // kept in memory
    }
  }

  extraList() {
    const now = this.now();
    const list = Object.entries(INDICES).map(([symbol, x]) => ({
      symbol, kind: 'index', name: x.name, sector: 'Index', key: x.key, token: this.client.getInstrumentToken?.(x.key.split(':')[1]), futures: this.client.activeFutures?.(symbol, now) || [],
    }));
    for (const [symbol, [group, value, , name]] of Object.entries(MCX)) {
      const f = this.contracts.mcxFuture(symbol, now);
      if (f) list.push({ symbol, kind: 'commodity', name, sector: group, lot: value, key: f.key, token: f.token, future: f, futures: [] });
    }
    return list;
  }

  /** Candles of the indices and MCX futures: re-fetched while they trade, once after the close. */
  async loadExtras() {
    const now = this.now();
    const today = istDay(now);
    const from = istDay(now - HISTORY_DAYS * 86400000);
    for (const x of this.extraList()) {
      if (this.stopped || !x.token) continue;
      const open = isOpen(x.kind, new Date(now));
      const have = this.extras.get(x.symbol);
      const same = have?.key === x.key;
      const age = now - (have?.fetchedAt || 0);
      const due = !same || (open ? age > (x.kind === 'index' ? 5 : 10) * 60000 : have.openAtFetch || age > 12 * 3600000);
      if (!due) continue;
      const raw = await this.client.fetchCandlesRange(x.token, '5minute', `${from} 09:00:00`, `${today} 23:59:59`);
      const bars = lastSessions((raw || []).map(toBar));
      const entry = { ...(same ? have : {}), ...x, bars, fetchedAt: now, openAtFetch: open };
      if (x.kind === 'commodity' && bars.length) {
        const last = dayNo(bars[bars.length - 1].t);
        entry.oiBase = bars.filter(b => dayNo(b.t) < last && b.oi > 0).pop()?.oi || 0;
        entry.oi = entry.oi || bars[bars.length - 1].oi;
      }
      if (x.kind === 'index' && x.futures.length && (!same || have.oiDay !== sessionDay(now))) {
        let base = 0;
        for (const f of x.futures) {
          const days = dailyOiSeries((await this.client.fetchDailyCandlesByKey(f.key, from, today)) || []).filter(d => d.d < sessionDay(now));
          base = days.length && base !== null ? base + days[days.length - 1].oi : null;
        }
        entry.oiBase = base || 0;
        entry.oiDay = sessionDay(now);
      }
      this.extras.set(x.symbol, entry);
      this.dirty = true;
    }
  }

  // ------------------------------------------------------------------ prices

  /** One request for the indices, their futures, the MCX futures and any option held on paper. */
  async refreshQuotes(force = false) {
    const now = Date.now();
    if (!this.extras.size && !this.paper.watchKeys().size) return;
    const trading = isOpen('stock', new Date(this.now())) || isOpen('commodity', new Date(this.now()));
    if (!force && now - this.quotesAt < (trading ? QUOTE_MS : 30 * 60000)) return;
    const keys = new Set(this.paper.active().filter(r => !r.sample && r.instrument === 'OPTION').map(r => r.price_key));
    for (const x of this.extras.values()) for (const k of [x.key, ...x.futures.map(f => f.key)]) keys.add(k);
    this.quotesAt = now;
    let q;
    try {
      q = await this.client.fetchQuotesByKeys([...keys]);
    } catch (err) {
      if (err.status !== 429) this.error = err.message;
      return;
    }
    for (const [key, v] of Object.entries(q)) this.optionPrices.set(key, { ...this.optionPrices.get(key), ltp: Number(v.last_price) || 0, at: now });
    for (const x of this.extras.values()) {
      const v = q[x.key];
      if (!(v?.last_price > 0)) continue;
      const futs = x.kind === 'commodity' ? [v] : x.futures.map(f => q[f.key]);
      if (futs.length && futs.every(f => f?.oi > 0)) x.oi = futs.reduce((a, f) => a + f.oi, 0);
      const traded = Date.parse(v.last_trade_time) || 0;
      x.trading = isOpen(x.kind, new Date(this.now())) && (x.kind === 'index' || this.now() - traded < 10 * 60000);
      x.quote = { ltp: v.last_price, prev: Number(v.ohlc?.close) || 0, volume: v.volume || 0, at: now };
      if (x.trading) this.extend(x);
    }
    this.error = null;
    if (trading) this.dirty = true;
  }

  /** Carries an index's or commodity's last candle forward with the live price between candle requests. */
  extend(x) {
    const t = Math.floor(this.now() / 300000) * 300;
    const p = x.quote.ltp;
    const last = x.bars[x.bars.length - 1];
    if (!last || t > last.t) x.bars.push({ t, o: p, h: p, l: p, c: p, v: 0, oi: x.oi || 0 });
    else if (t === last.t) Object.assign(last, { h: Math.max(last.h, p), l: Math.min(last.l, p), c: p });
    const bar = x.bars[x.bars.length - 1];
    if (x.lastVolume > 0 && x.quote.volume > x.lastVolume) bar.v += x.quote.volume - x.lastVolume;
    x.lastVolume = x.quote.volume;
  }

  // ------------------------------------------------------------------ analysis

  stockInput(s) {
    const h = this.history.get(s.symbol);
    if (!h) return null;
    const now = this.now();
    const day = sessionDay(now);
    let bars = h.bars;
    if (h.to < day) {
      // today's tape counts only once its earlier candles are loaded: half a day would misread the session
      if (!this.service.livePaths.isSeeded(s.symbol, now)) return null;
      const today = this.service.livePaths.candles(s.symbol, now, 5).map(([t, o, hi, l, c, v]) => ({ t, o, h: hi, l, c, v }));
      if (!today.length) return null;
      bars = [...bars, ...today];
    }
    return {
      symbol: s.symbol, name: s.name || s.symbol, sector: s.sector || 'Other', kind: 'stock', candles: bars, ltp: s.ltp, prev_close: s.prev,
      oi: s.fut_oi || 0, oi_base: s.fut_prev_oi || 0, lot_size: this.client.activeFutures?.(s.symbol, now)[0]?.lot || 0,
    };
  }

  extraInput(x) {
    if (!x.bars?.length) return null;
    const last = x.bars[x.bars.length - 1];
    const live = x.trading && x.quote;
    // out of hours the quote's previous close can already be the last close: the candles know better
    return {
      symbol: x.symbol, name: x.name, sector: x.sector, kind: x.kind, candles: x.bars, ltp: live ? x.quote.ltp : last.c, prev_close: live ? x.quote.prev : 0,
      oi: x.oi || 0, oi_base: x.oiBase || 0, lot_size: x.lot || x.futures[0]?.lot || 0,
    };
  }

  sampleInputs() {
    if (this.sampleCache?.day === istDay(this.now())) return this.sampleCache.list;
    // always a finished session: the sample does not trade
    const at = Date.parse(`${istDay(this.now())}T00:01:00+05:30`);
    const make = (symbol, name, sector, kind, last, prev, lot) => ({
      symbol, name, sector, kind, candles: sampleCandles(symbol, kind, last, prev, at), ltp: last, prev_close: prev, oi: 1e6, oi_base: 1e6 * (1 - ((symbol.length % 5) - 1) / 60), lot_size: lot,
    });
    const swing = s => 1 + (((s.charCodeAt(1) * 7 + s.length * 13) % 41) - 20) / 1000;
    const list = [...this.service.state.stocksBySymbol.values()].map(s => make(s.symbol, s.name, s.sector || 'Other', 'stock', s.ltp, s.prev || s.ltp, 100));
    for (const [s, x] of Object.entries(INDICES)) list.push(make(s, x.name, 'Index', 'index', round(x.sample * swing(s)), x.sample, x.lot));
    for (const [s, x] of Object.entries(MCX)) list.push(make(s, x[3], x[0], 'commodity', round(x[2] * swing(s)), x[2], x[1]));
    this.sampleCache = { day: istDay(this.now()), list };
    return list;
  }

  scan() {
    const stocks = [...this.service.state.stocksBySymbol.values()];
    if (!stocks.length) return;
    const inputs = this.sample ? this.sampleInputs() : [...stocks.map(s => this.stockInput(s)), ...[...this.extras.values()].map(x => this.extraInput(x))];
    const next = new Map();
    this.inputs = new Map();
    for (const sd of inputs) {
      const r = sd && analyze(sd);
      if (!r) continue;
      next.set(sd.symbol, r);
      this.inputs.set(sd.symbol, sd);
    }
    this.results = next;
    this.scanAt = this.updatedAt = Date.now();
    this.dirty = false;
    if (!this.sample) this.alerts.evaluate(next, kind => isOpen(kind, new Date(this.now())));
    this.service.broadcast('radar', { updated: this.updatedAt });
  }

  // ------------------------------------------------------------------ paper trades

  updatePaper() {
    const d = new Date(this.now() + IST_SEC * 1000);
    const minute = d.getUTCHours() * 60 + d.getUTCMinutes();
    const events = this.paper.update(r => {
      if (r.sample !== this.sample) return null; // sample prices never touch live trades, nor the reverse
      if (this.sample) return { underlying: this.price(r.symbol)?.ltp, option: r.last_price, squareOff: false };
      const p = this.price(r.symbol);
      if (!isOpen(r.kind, new Date(this.now())) || !p || Date.now() - p.at > STALE_MS) return null;
      const o = this.optionPrices.get(r.price_key);
      return { underlying: p.ltp, option: o && Date.now() - o.at < STALE_MS ? o.ltp : null, squareOff: this.settings.paper_eod && minute >= squareOffMinute(r.kind, dayStr(this.now() / 1000)) };
    });
    if (!this.settings.paper) return;
    const word = { FILLED: 'filled', TARGET: 'hit its target', STOP: 'hit its stop', EOD: 'squared off', CANCELLED: 'cancelled' };
    for (const { event, row } of events) {
      const text = event === 'FILLED' ? `At ${row.fill_price} · stop ${row.u_stop}, target ${row.u_target} on ${row.symbol}`
        : event === 'CANCELLED' ? row.exit_reason : `Closed at ${row.exit_price} · P&L ₹${row.pnl}`;
      this.alerts.add(row.symbol, `paper${row.id}${event}`, `Paper: ${row.label} ${word[event]}`, text, event === 'STOP' ? -1 : event === 'TARGET' || event === 'FILLED' ? 1 : 0, true);
    }
  }

  /** The newest price of a symbol and when it arrived. */
  price(sym) {
    if (this.sample) return this.results.has(sym) ? { ltp: this.results.get(sym).ltp, at: Date.now() } : null;
    const x = this.extras.get(sym);
    if (x) return x.quote && x.trading ? { ltp: x.quote.ltp, at: x.quote.at } : null;
    const s = this.service.state.stocksBySymbol.get(sym);
    return s?.ltp > 0 ? { ltp: s.ltp, at: this.client.lastTickAt || 0 } : null;
  }

  async openPaper(body = {}) {
    const sym = String(body.symbol || '').toUpperCase();
    const r = this.results.get(sym);
    if (!r) throw bad('Unknown symbol');
    const option = body.instrument === 'OPTION';
    const market = body.order_type !== 'LIMIT';
    if (option && !market) throw bad('Options can only be bought at the current price');
    const tradingNow = this.sample || (isOpen(r.kind, new Date(this.now())) && Boolean(this.price(sym)));
    if (market && !tradingNow) throw bad(`${r.kind === 'commodity' ? 'MCX' : 'NSE'} is closed. Place a limit order at the zone instead; it waits for the next session.`);
    let price = this.price(sym)?.ltp || null;
    let label = sym;
    const key = option ? String(body.price_key || '') : null;
    if (option) {
      const o = this.optionPrices.get(key);
      if (!o || Date.now() - o.at > STALE_MS || !(o.ltp > 0) || !o.label || o.symbol !== sym) throw bad('This option has no fresh price. Reload the options table and try again.');
      price = o.ltp;
      label = o.label;
    }
    if (!Number.isInteger(Number(body.qty))) throw bad('Quantity must be a whole number');
    const units = option || r.kind === 'commodity' ? r.lot_size || 1 : 1; // lots for options and commodities, shares otherwise
    const id = this.paper.open({
      symbol: sym, kind: r.kind, instrument: option ? 'OPTION' : 'UNDERLYING', label, price_key: key, direction: body.direction,
      qty: Number(body.qty) * units, order_type: market ? 'MARKET' : 'LIMIT', u_entry: body.u_entry, u_stop: body.u_stop, u_target: body.u_target, sample: this.sample,
    }, price);
    this.dirty = true;
    return id;
  }

  closePaper(id) {
    const r = this.paper.get(id);
    if (!r) return null;
    if (r.status === 'OPEN' && r.sample !== this.sample) throw bad(`This trade was opened on ${r.sample ? 'sample' : 'live'} prices, which are not showing now`);
    const px = r.instrument === 'OPTION' ? this.optionPrices.get(r.price_key)?.ltp : this.price(r.symbol)?.ltp;
    return this.paper.close(id, px || null);
  }

  // ------------------------------------------------------------------ what the pages read

  card(r) {
    const out = Object.fromEntries(CARD.map(k => [k, r[k]]));
    // the terminal's own order-flow reading of the same stock: a second, independent opinion
    const f = r.kind === 'stock' ? this.service.state.flowBySymbol?.[r.symbol] : null;
    out.flow = f ? { side: f.side, agree: f.agree, checks: f.n } : null;
    out.both = Boolean(f && ((r.bias === 'bullish' && f.side === 'BULL') || (r.bias === 'bearish' && f.side === 'BEAR')));
    return out;
  }

  ofKind(kind) {
    return [...this.results.values()].filter(r => r.kind === kind);
  }

  status() {
    const now = new Date(this.now());
    const st = this.service.state;
    const close = mcxCloseMinute(dayStr(now / 1000));
    const mcxTrading = [...this.extras.values()].some(x => x.kind === 'commodity' && x.trading);
    return {
      sample: this.sample, connected: this.sample ? false : this.client.isConnected(), updated: this.updatedAt, error: this.error,
      ready: this.ofKind('stock').length, total: st.stocksBySymbol.size, loading: this.loading?.total ? { ...this.loading } : null,
      session: sessionDay(this.now()), nse_open: isOpen('stock', now), mcx_open: isOpen('commodity', now) && mcxTrading, mcx_hours: `09:00–${hhmm(close)}`,
      last_alert: this.alerts.nextId - 1, paper_active: this.paper.active().length,
    };
  }

  board() {
    const stocks = this.ofKind('stock');
    const side = b => stocks.filter(r => r.bias === b).sort(by).map(r => this.card(r));
    return {
      status: this.status(), indices: Object.keys(INDICES).map(s => this.results.get(s)).filter(Boolean).map(r => this.card(r)),
      bullish: side('bullish'), bearish: side('bearish'), choppy: stocks.filter(r => r.bias === 'choppy').length,
    };
  }

  mcx() {
    const rows = this.ofKind('commodity').sort(by).map(r => ({ ...this.card(r), main: MCX[r.symbol][4], contract: this.contractOf(r.symbol) }));
    return { status: this.status(), groups: MCX_GROUPS, count: rows.length, bullish: rows.filter(r => r.bias === 'bullish'), bearish: rows.filter(r => r.bias === 'bearish'), choppy: rows.filter(r => r.bias === 'choppy') };
  }

  contractOf(sym) {
    return this.sample ? `${sym} (sample)` : this.extras.get(sym)?.future?.label || null;
  }

  symbols() {
    const pick = kind => this.ofKind(kind).map(r => ({ symbol: r.symbol, name: r.name, change_pct: r.change_pct, bias: r.bias, score: r.score })).sort((a, b) => a.symbol.localeCompare(b.symbol));
    return { index: pick('index'), stock: pick('stock'), commodity: pick('commodity') };
  }

  chart(symbol, { sessions = 2, tf = '5' } = {}) {
    const sym = String(symbol).toUpperCase();
    const r = this.results.get(sym);
    if (!r) return null;
    const mins = TIMEFRAMES[tf] || 5;
    const n = Math.max(1, Math.min(KEEP_SESSIONS, Math.round(Number(sessions)) || 2), mins === 60 ? 5 : 1);
    const candles = aggregate(lastSessions(this.inputs.get(sym).candles, n), mins, openMinute(r.kind));
    const t0 = candles[0]?.t || 0;
    const blocks = mins === 5 ? r.order_blocks : r.mtf_obs[mins === 15 ? '15m' : '1h'];
    return {
      ...this.card(r), status: this.status(), tf: String(mins), contract: r.kind === 'commodity' ? this.contractOf(sym) : null,
      open: this.sample || (this.open(r.kind) && Boolean(this.price(sym))),
      atr: r.atr, adr_pct: r.adr_pct, structure: r.structure, prev_close: r.prev_close, plan: r.bias === 'choppy' ? null : underlyingPlan(r),
      candles: candles.map(c => [c.t, c.o, c.h, c.l, c.c, c.v]),
      order_blocks: blocks.filter(o => o.status !== 'broken' || o.broken_t >= t0),
      liquidity: r.liquidity.filter(l => l.swept_idx === null).sort((a, b) => Math.abs(a.price - r.ltp) - Math.abs(b.price - r.ltp)).slice(0, 6),
    };
  }

  xray() {
    const rows = this.ofKind('stock');
    const sectors = new Map();
    for (const r of rows) {
      const s = sectors.get(r.sector) || { sector: r.sector, n: 0, sum: 0, bullish: 0, bearish: 0, choppy: 0 };
      s.n++;
      s.sum += r.change_pct;
      s[r.bias]++;
      sectors.set(r.sector, s);
    }
    const count = f => rows.filter(f).length;
    return {
      status: this.status(),
      points: rows.map(r => ({ symbol: r.symbol, sector: r.sector, change_pct: r.change_pct, score: r.score, bias: r.bias })),
      sectors: [...sectors.values()].map(({ sum, ...s }) => ({ ...s, avg_change: round(sum / s.n) })).sort((a, b) => b.avg_change - a.avg_change),
      breadth: { advancing: count(r => r.change_pct > 0), declining: count(r => r.change_pct < 0), bullish: count(r => r.bias === 'bullish'), bearish: count(r => r.bias === 'bearish'), choppy: count(r => r.bias === 'choppy') },
    };
  }

  async options(symbol, expiry = '') {
    const sym = String(symbol).toUpperCase();
    const r = this.results.get(sym);
    if (!r) throw bad(`No data for ${sym}`, 404);
    const now = this.now();
    const com = r.kind === 'commodity';
    const step = com ? MCX[sym][5] : INDICES[sym]?.step || sampleStep(r.ltp);
    const expiries = this.sample ? (com && !step ? [] : sampleExpiries(now)) : this.contracts.expiries(sym, now);
    if (!expiries.length) return { expiries: [], helper: null, note: this.sample || this.contracts.day ? `${sym} has no options.` : 'The option list is still loading.' };
    const exp = expiries.includes(expiry) ? expiry : expiries[0];
    const id = `${sym}|${exp}`;
    let chain = this.chains.get(id);
    if (!chain || Date.now() - chain.at > 20000) {
      chain = this.sample ? sampleChain(sym, r.ltp, exp, step, com, now) : await this.fetchChain(sym, r, exp);
      chain.at = Date.now();
      fillGreeks(chain, now, com);
      this.chains.set(id, chain);
      if (this.chains.size > 40) this.chains.delete(this.chains.keys().next().value);
      for (const row of chain.rows) {
        for (const cp of ['CE', 'PE']) {
          if (row[cp]) this.optionPrices.set(row[cp].key, { ltp: row[cp].ltp, at: Date.now(), symbol: sym, label: `${sym} ${exp} ${row.strike} ${cp}` });
        }
      }
    }
    return { expiries, helper: buildHelper(r, chain, r.lot_size || 1, now) };
  }

  async fetchChain(sym, r, expiry) {
    if (!this.client.isConnected()) throw bad('Zerodha is not connected. Log in on the Settings page.', 409);
    const list = this.contracts.options(sym, expiry);
    const strikes = [...new Set(list.map(o => o[0]))].sort((a, b) => Math.abs(a - r.ltp) - Math.abs(b - r.ltp)).slice(0, STRIKES_EACH_SIDE * 2 + 1);
    const near = list.filter(o => strikes.includes(o[0]));
    const q = await this.client.fetchQuotesByKeys(near.map(o => o[2]));
    const rows = new Map();
    for (const [strike, cp, key] of near) {
      const v = q[key];
      if (!rows.has(strike)) rows.set(strike, { strike });
      rows.get(strike)[cp] = { key, ltp: Number(v?.last_price) || 0, oi: v?.oi || 0, volume: v?.volume || 0 };
    }
    return { expiry, spot: r.ltp, rows: [...rows.values()] };
  }

  paperSummary() {
    const out = this.paper.summary();
    for (const r of out.rows) if (r.status === 'OPEN' || r.status === 'PENDING') r.u_ltp = r.sample === this.sample ? this.results.get(r.symbol)?.ltp ?? null : null;
    return { ...out, status: this.status(), eod: this.settings.paper_eod };
  }

  // ------------------------------------------------------------------ settings

  publicSettings() {
    const { telegram_token: token, ...rest } = this.settings;
    return { ...rest, telegram_saved: Boolean(token), telegram_status: this.alerts.telegramStatus };
  }

  updateSettings(body = {}) {
    const next = { ...this.settings };
    for (const k of ['zone', 'trap', 'top', 'paper', 'mcx', 'paper_eod']) if (k in body) next[k] = Boolean(body[k]);
    for (const [k, max] of [['min_score', 100], ['cooldown_min', 240]]) {
      if (!(k in body)) continue;
      const n = body[k] === '' || body[k] === null ? NaN : Number(body[k]);
      if (!Number.isFinite(n) || n < 0 || n > max) throw bad(`${k === 'min_score' ? 'Minimum strength' : 'Repeat gap'} must be between 0 and ${max}`);
      next[k] = Math.round(n);
    }
    if ('telegram_chat' in body) {
      next.telegram_chat = String(body.telegram_chat || '').trim();
      if (next.telegram_chat && !/^(-?\d{1,20}|@\w{3,64})$/.test(next.telegram_chat)) throw bad('The chat ID is a number, or a channel name starting with @');
    }
    if (body.telegram_clear) next.telegram_token = '';
    else if (body.telegram_token) {
      const t = String(body.telegram_token).trim();
      if (!/^\d+:[\w-]{20,}$/.test(t)) throw bad('That does not look like a bot token from @BotFather');
      next.telegram_token = t;
    }
    this.service.store.setSetting('radar', next);
    this.settings = next;
    return this.publicSettings();
  }
}

module.exports = { RadarScanner };
