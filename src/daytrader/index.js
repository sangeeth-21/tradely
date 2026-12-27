'use strict';

/**
 * Day Trader page: scans every F&O stock for opening-range breakouts and daily setups, then plans one trade
 * (entry, stop, target, size) and checks it with the Time Machine. It shows plans; it never places an order.
 *
 * Works on about 60 past sessions of 5-minute candles a stock: the saved ones, carried forward each day with the
 * radar's own candles, and fetched from Zerodha only when there is a gap.
 */
const fs = require('node:fs');
const path = require('node:path');
const tm = require('./timemachine');
const { MIN_CLOSES, LAST_SLOT, findSetups, entryState } = require('./setups');
const { News } = require('./news');
const { size, outcome } = require('../agent/risk');
const { istDay } = require('../engine/live-path');
const { dayNo, dayStr } = require('../radar/sessions');

const KEEP = 60; // sessions
const FETCH_DAYS = 88; // calendar days that hold KEEP sessions; Zerodha allows 100 at a time
const RETRY_MS = 5 * 60000;
const DEFAULT = { stop: 'mid', r: 2 };

const bad = (msg, status = 400) => Object.assign(new Error(msg), { status });

/** Older candles plus newer ones. Null when days are missing between them, or a split changed the old prices. */
function join(old, recent) {
  if (!old.length || !recent.length) return recent.length ? null : old;
  const at = old.findIndex(b => b.t >= recent[0].t);
  if (at < 0 || old[at].t !== recent[0].t || Math.abs(old[at].c / recent[0].c - 1) > 0.02) return null;
  return [...old.slice(0, at), ...recent];
}

function lastDays(bars, n) {
  const days = [...new Set(bars.map(b => dayNo(b.t)))].slice(-n);
  return days.length ? bars.filter(b => dayNo(b.t) >= days[0]) : [];
}

class DayTrader {
  constructor(service, { dir, fetchNews } = {}) {
    this.service = service;
    this.dir = dir;
    this.news = new News(fetchNews);
    this.daily = new Map(); // stock -> { to, tags, rsi, record } or { to, short: true }
    this.sims = new Map();
  }

  get radar() {
    return this.service.radar;
  }

  file(sym) {
    return path.join(this.dir, 'day-history', `${encodeURIComponent(sym)}.json`);
  }

  save(sym, to, bars) {
    try {
      const file = this.file(sym);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(`${file}.tmp`, JSON.stringify({ to, bars: bars.map(b => [b.t, b.o, b.h, b.l, b.c, b.v]) }));
      fs.renameSync(`${file}.tmp`, file);
    } catch {
      // read again from the other sources next time
    }
  }

  /** Past sessions of a stock up to the last finished one, from disk and the radar. */
  history(sym) {
    const recent = this.radar.history.get(sym);
    if (!recent || this.radar.sample) return [];
    for (const file of [this.file(sym), path.join(this.dir, 'backtest-cache', '5m', `${sym}.json`)]) {
      let saved;
      try {
        saved = JSON.parse(fs.readFileSync(file, 'utf8'));
      } catch {
        continue; // not saved, or unreadable
      }
      const bars = join(saved.bars.map(([t, o, h, l, c, v]) => ({ t, o, h, l, c, v })), recent.bars);
      if (!bars) continue;
      const kept = lastDays(bars, KEEP);
      if (saved.to < recent.to) this.save(sym, recent.to, kept);
      return kept;
    }
    return recent.bars;
  }

  /** The same, asking Zerodha for the missing days when fewer than `min` whole sessions are saved. */
  async sessions(sym, min) {
    const have = tm.fullSessions(this.history(sym));
    const client = this.radar.client;
    if (have.length >= min || this.radar.sample || !client.isConnected()) return have;
    const token = client.getInstrumentToken(sym);
    const to = this.radar.history.get(sym)?.to;
    if (!token || !to) return have;
    const from = istDay(Date.parse(`${to}T12:00:00+05:30`) - FETCH_DAYS * 86400000);
    const raw = (await client.fetchCandlesRange(token, '5minute', `${from} 09:15:00`, `${to} 15:30:00`)) || [];
    if (!raw.length) return have;
    const bars = lastDays(raw.map(c => ({ t: Math.floor(c.ts / 1000), o: c.o, h: c.h, l: c.l, c: c.c, v: c.v || 0 })), KEEP);
    this.save(sym, to, bars);
    return tm.fullSessions(bars);
  }

  study(sym, to, sessions) {
    const closes = sessions.map(s => s.bars[tm.SLOTS - 1].c);
    const enough = closes.length >= MIN_CLOSES;
    this.daily.set(sym, {
      to, ...(enough ? findSetups(closes) : { short: true }),
      record: Object.fromEntries(['buy', 'sell'].map(side => [side, tm.historyReplay(sessions, side, DEFAULT, LAST_SLOT)])),
    });
  }

  /** Reads every stock's past sessions once a day, a few at a time so the live pages keep moving. */
  async refresh() {
    const todo = [...this.radar.history].filter(([sym, h]) => this.daily.get(sym)?.to !== h.to);
    for (const [sym, h] of todo) {
      this.study(sym, h.to, tm.fullSessions(this.history(sym)));
      await new Promise(setImmediate);
    }
    if (!this.filling && Date.now() > (this.retryAt || 0)) {
      this.filling = this.fill().catch(() => {}).finally(() => {
        this.filling = null;
        this.retryAt = Date.now() + RETRY_MS;
      });
    }
  }

  /** Stocks without enough saved sessions, one Zerodha request each, in the background. */
  async fill() {
    for (const [sym, d] of [...this.daily]) {
      if (!d.short || d.asked || this.radar.stopped || !this.radar.client.isConnected()) continue;
      const sessions = await this.sessions(sym, MIN_CLOSES);
      this.study(sym, d.to, sessions);
      this.daily.get(sym).asked = true; // a recent listing has no more to give today
    }
  }

  candles(sym) {
    return this.radar.inputs?.get(sym)?.candles || [];
  }

  entry(sym) {
    return entryState(this.candles(sym), this.radar.sample ? Infinity : this.service.now() / 1000);
  }

  async scan() {
    if (!this.radar.sample) {
      this.refreshing ||= this.refresh().finally(() => (this.refreshing = null));
      await this.refreshing;
    }
    const breakouts = [];
    const daily = [];
    const total = { buy: [0, 0, 0, 0], sell: [0, 0, 0, 0] }; // trades, ahead after costs, sum of R, sum of R after costs
    let past = 0;
    let day = null;
    let studied = 0;
    for (const r of this.radar.ofKind('stock')) {
      const base = { symbol: r.symbol, name: r.name, ltp: r.ltp, change_pct: r.change_pct };
      const e = this.entry(r.symbol);
      if (e) {
        const d = dayStr(e.bars[0]?.t ?? this.service.now() / 1000);
        if (!day || d > day) day = d;
        const { bars, ...rest } = e;
        breakouts.push({ ...base, ...rest, day: d });
      }
      const s = this.radar.sample ? null : this.daily.get(r.symbol);
      if (!s) continue;
      for (const [side, x] of Object.entries(s.record)) {
        past = Math.max(past, x.sessions);
        if (x.n) [x.n, x.green, x.avg_r * x.n, x.avg_net * x.n].forEach((v, i) => (total[side][i] += v));
      }
      if (s.short) continue;
      studied++;
      if (s.tags.length) daily.push({ ...base, tags: s.tags, rsi: Math.round(s.rsi * 10) / 10, to: s.to });
    }
    const rank = { triggered: 0, waiting: 1, forming: 2, expired: 3 };
    const today = breakouts.filter(b => b.day === day); // a stock whose candles lag a day is left out
    today.sort((a, b) => rank[a.state] - rank[b.state] || (a.ago ?? a.away_pct ?? 0) - (b.ago ?? b.away_pct ?? 0) || (b.vol_x || 0) - (a.vol_x || 0));
    daily.sort((a, b) => b.tags.length - a.tags.length || Math.abs(b.change_pct) - Math.abs(a.change_pct));
    return {
      status: this.radar.status(), day, breakouts: today, daily, studied,
      record: past ? { sessions: past, ...Object.fromEntries(Object.entries(total).map(([side, [n, green, r, net]]) => [side, n ? { n, green: green / n, avg_r: r / n, avg_net: net / n } : null])) } : null,
    };
  }

  async stock(sym, opts = DEFAULT) {
    const r = this.radar.results.get(sym);
    if (!r || r.kind !== 'stock') throw bad(`No candles for ${sym} yet`, 404);
    const e = this.entry(sym);
    const base = { status: this.radar.status(), symbol: sym, name: r.name, ltp: r.ltp, change_pct: r.change_pct, ...opts, open: this.radar.open('stock') && Boolean(this.radar.price(sym)) };
    if (!e || e.state === 'forming') return { ...base, state: e?.state || 'none' };
    const { bars, ...entry } = e;
    const out = { ...base, ...entry, day: dayStr(bars[0].t) };
    if (e.state === 'expired') return out;
    // waiting: the plan if price closed at the edge of the range now
    const k = e.state === 'triggered' ? e.k : bars.length - 1;
    const plan = tm.planFor(e.side, e.state === 'triggered' ? e.entry : tm.cents(e.side === 'buy' ? e.high : e.low), e, opts);
    if (!plan) return out;
    out.plan = plan;
    out.k = k;
    if (e.state === 'triggered') out.since = tm.follow(plan, bars, k);
    out.size = this.sizeOf(plan, out.day);
    const past = (await this.sessions(sym, tm.MIN_SESSIONS)).filter(s => s.day < out.day);
    if (past.length < tm.MIN_SESSIONS) return { ...out, need: tm.MIN_SESSIONS, have: past.length };
    const key = JSON.stringify([sym, plan, k, past[past.length - 1].day]);
    if (!this.sims.has(key)) {
      if (this.sims.size > 60) this.sims.delete(this.sims.keys().next().value);
      const mc = tm.simulate(tm.buildPool(past), plan, k);
      this.sims.set(key, { ...mc, verdict: tm.verdict(mc), history: tm.historyReplay(past, plan.side, opts, LAST_SLOT) });
    }
    return { ...out, sim: this.sims.get(key) };
  }

  /** Shares for the Zerodha wallet and the AI Trader's risk limit, charges included. */
  sizeOf(plan, day) {
    const { equity, cash } = this.service.agent.account();
    const cfg = this.service.agent.settings;
    const dir = plan.side === 'buy' ? 1 : -1;
    const { qty, budget } = size({ kind: 'stock', dir, entry: plan.entry, stop: plan.stop, target: plan.target }, { equity, cash, cfg, day });
    return { qty, budget, equity, ...(qty ? outcome('stock', dir, qty, plan.entry, plan.stop, plan.target, day) : {}) };
  }

  async headlines(sym) {
    const r = this.radar.results.get(sym);
    if (!r || r.kind !== 'stock') throw bad(`Unknown stock ${sym}`, 404);
    return { items: await this.news.get(sym, r.name) };
  }
}

module.exports = { DayTrader, join };
