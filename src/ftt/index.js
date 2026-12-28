'use strict';

/**
 * The /FTT page: up or down signals for BTC and ETH with a time to buy and a time the trade ends, and practice trades: the user's own and automatic ones.
 * There is no money in it and no way to place an order: it has its own prices and never touches the AI Trader or any trading platform.
 */
const fs = require('node:fs');
const path = require('node:path');
const { Feed, COINS } = require('./feed');
const { RULES, KEYS, MINUTES, PAYOUT, BREAK_EVEN, guess } = require('./rules');
const { dayStr } = require('../radar/sessions');
const { parse } = require('../skills');

const RESULTS = require('./results.json');
const SKILLS = ['ftt-basics', 'ftt-rules', 'ftt-crypto-timing', 'ftt-honest-guess'];
const SKILL_DIR = path.join(__dirname, '..', '..', '.claude', 'skills');
const SYMBOLS = Object.keys(COINS);
const START = 10000; // practice points
const STAKE = 100;
const MAX_OPEN = 5;
const AUTO = { on: true, amount: 100, minutes: 5 }; // the automatic practice trader
const AMOUNTS = [50, 100, 250, 500];
const MAX_CLAUDE = 40; // questions a day
const ENTER_MS = 20000; // a signal can be followed this long after its minute began
const FRESH_MS = 10000; // an older price is not "now"
const LATE_MS = 180000; // no price this long after the end: the guess does not count
const bad = (msg, status = 400) => Object.assign(new Error(msg), { status });

const SCHEMA = {
  type: 'object', additionalProperties: false, required: ['call', 'confidence', 'reason', 'against'],
  properties: { call: { type: 'string', enum: ['UP', 'DOWN', 'NONE'] }, confidence: { type: 'integer' }, reason: { type: 'string' }, against: { type: 'string' } },
};

class Ftt {
  constructor(service, { ask, feed } = {}) {
    this.service = service;
    this.ask = ask || (q => service.agent.ask(q));
    this.feed = feed || new Feed({ now: () => this.now() });
    this.db = service.store.db;
    this.db.exec(`CREATE TABLE IF NOT EXISTS ftt_guesses (
      id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, source TEXT NOT NULL, symbol TEXT NOT NULL, minutes INTEGER NOT NULL, dir INTEGER NOT NULL,
      entry REAL NOT NULL, due INTEGER NOT NULL, exit REAL, result TEXT, votes TEXT, confidence INTEGER, reason TEXT, against TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_ftt_open ON ftt_guesses(result, due);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_ftt_signal ON ftt_guesses(symbol, minutes, due) WHERE source = 'signal';`);
    if (!this.all('PRAGMA table_info(ftt_guesses)').some(c => c.name === 'amount')) this.db.exec('ALTER TABLE ftt_guesses ADD COLUMN amount INTEGER');
    this.auto = { ...AUTO, ...service.store.getSetting('ftt_auto') };
    this.asking = false;
    this.done = {};
  }

  now() {
    return this.service.now();
  }

  all(sql, ...args) {
    return this.db.prepare(sql).all(...args).map(x => ({ ...x }));
  }

  start() {
    let busy = false;
    this.timer = setInterval(async () => {
      if (busy) return;
      busy = true;
      try {
        await this.tick();
      } catch (err) {
        this.error = err.message;
      }
      busy = false;
    }, 1000);
    this.timer.unref?.();
  }

  stop() {
    clearInterval(this.timer);
  }

  async tick() {
    await this.feed.tick(this.all(`SELECT 1 FROM ftt_guesses WHERE result IS NULL AND source IN ('you', 'claude', 'auto') LIMIT 1`).length > 0);
    this.settle();
    await this.trade(this.record());
  }

  /** The newest price if it is really from now, else null. */
  price(symbol) {
    const p = this.feed.price(symbol);
    return p && this.now() - p.at < FRESH_MS ? p : null;
  }

  // ------------------------------------------------------------------ signals and guesses

  add(row) {
    const keys = Object.keys(row);
    this.db.prepare(`INSERT OR IGNORE INTO ftt_guesses (${keys.join(', ')}) VALUES (${keys.map(() => '?').join(', ')})`).run(...Object.values(row));
  }

  /** At each new minute: a signal where the rule fires, one at a time per coin and length, exactly as the past test counts them. */
  record() {
    const bar = Math.floor(this.now() / 60000) * 60000;
    const found = [];
    for (const symbol of SYMBOLS) {
      if (this.done[symbol] === bar || !this.feed.current(symbol)) continue;
      this.done[symbol] = bar;
      if (this.now() - bar > ENTER_MS) continue; // too late for anybody to follow
      const candles = this.feed.finished(symbol);
      for (const minutes of MINUTES) {
        const g = guess(candles, minutes);
        if (!g?.dir || this.all(`SELECT 1 FROM ftt_guesses WHERE source = 'signal' AND symbol = ? AND minutes = ? AND due > ? LIMIT 1`, symbol, minutes, bar).length) continue;
        this.add({ at: bar, source: 'signal', symbol, minutes, dir: g.dir, entry: g.price, due: bar + minutes * 60000 });
        found.push({ symbol, minutes, dir: g.dir, due: bar + minutes * 60000 });
      }
    }
    return found;
  }

  /** The automatic practice trader: it follows each signal of its length, at the live price a person would get and not the candle's. */
  async trade(signals) {
    const mine = this.auto.on ? signals.filter(s => s.minutes === this.auto.minutes) : [];
    if (!mine.length) return;
    await this.feed.loadPrices();
    for (const s of mine) {
      const p = this.price(s.symbol);
      if (p && this.account().balance >= this.auto.amount) this.add({ at: this.now(), source: 'auto', ...s, entry: p.ltp, amount: this.auto.amount });
    }
  }

  setAuto({ on, amount, minutes } = {}) {
    if (typeof on !== 'boolean') throw bad('Choose on or off.');
    if (!AMOUNTS.includes(amount)) throw bad(`Choose an amount: ${AMOUNTS.join(', ')}.`);
    if (!MINUTES.includes(minutes)) throw bad('Choose 1, 5 or 15 minutes.');
    this.auto = { on, amount, minutes };
    this.service.store.setSetting('ftt_auto', this.auto);
    return this.trades();
  }

  account() {
    const midnight = Date.parse(`${dayStr(this.now() / 1000)}T00:00:00+05:30`);
    const net = `CASE result WHEN 'WIN' THEN amount * ${PAYOUT} WHEN 'LOSS' THEN -amount ELSE 0 END`;
    const [a] = this.all(`SELECT COUNT(*) AS n, SUM(result = 'WIN') AS won, SUM(result = 'LOSS') AS lost, SUM(${net}) AS net, SUM(CASE WHEN due >= ? THEN ${net} ELSE 0 END) AS today, SUM(CASE WHEN result IS NULL THEN amount ELSE 0 END) AS held FROM ftt_guesses WHERE source = 'auto'`, midnight);
    const r = v => Math.round((v || 0) * 100) / 100;
    return { ...this.auto, n: a.n, won: a.won || 0, lost: a.lost || 0, net: r(a.net), today: r(a.today), balance: r(START + (a.net || 0) - (a.held || 0)), start: START };
  }

  /** The automatic trades, newest first, with what each one gained or lost. */
  trades() {
    return { ...this.account(), amounts: AMOUNTS, list: this.all(`SELECT id, at, due, symbol, minutes, dir, entry, exit, result, amount FROM ftt_guesses WHERE source = 'auto' ORDER BY id DESC LIMIT 100`).map(t => ({ ...t, net: { WIN: t.amount * PAYOUT, LOSS: -t.amount }[t.result] ?? 0 })) };
  }

  settle() {
    for (const g of this.all('SELECT * FROM ftt_guesses WHERE result IS NULL AND due <= ? ORDER BY due LIMIT 200', this.now())) {
      let exit = null;
      if (g.source === 'signal') { // candle close against candle close
        if (this.feed.sureAt?.[g.symbol] >= g.due) exit = this.feed.finished(g.symbol).find(c => (c.t + 60) * 1000 === g.due)?.c ?? null;
      } else {
        const p = this.feed.price(g.symbol);
        if (p && p.at >= g.due && p.at < g.due + LATE_MS) exit = p.ltp;
      }
      if (exit === null && this.now() - g.due < LATE_MS) continue;
      const move = exit === null ? 0 : Math.sign(exit - g.entry);
      const result = exit === null ? 'VOID' : !g.dir ? 'PASS' : !move ? 'TIE' : move === g.dir ? 'WIN' : 'LOSS';
      this.db.prepare('UPDATE ftt_guesses SET exit = ?, result = ? WHERE id = ? AND result IS NULL').run(exit, result, g.id);
    }
  }

  check({ symbol, minutes } = {}) {
    if (!SYMBOLS.includes(symbol)) throw bad('Choose BTC or ETH.');
    if (!MINUTES.includes(minutes)) throw bad('Choose 1, 5 or 15 minutes.');
    if (!this.price(symbol)) throw bad('No fresh price from Binance right now. Try again in a moment.');
  }

  /** The user's own practice guess. */
  play({ symbol, minutes, dir } = {}) {
    if (dir !== 1 && dir !== -1) throw bad('Choose Up or Down.');
    this.check({ symbol, minutes });
    if (this.open().length >= MAX_OPEN) throw bad(`Up to ${MAX_OPEN} practice guesses can run at once.`);
    const at = this.now();
    this.add({ at, source: 'you', symbol, minutes, dir, entry: this.price(symbol).ltp, due: at + minutes * 60000 });
    return this.mine(symbol, minutes);
  }

  /** One question to Claude about one coin. Its answer is saved and scored like every other guess. */
  async consult({ symbol, minutes } = {}) {
    this.check({ symbol, minutes });
    if (this.asking) throw bad('Claude is still answering the last question.', 409);
    const midnight = Date.parse(`${dayStr(this.now() / 1000)}T00:00:00+05:30`);
    if (this.all(`SELECT COUNT(*) AS n FROM ftt_guesses WHERE source = 'claude' AND at >= ?`, midnight)[0].n >= MAX_CLAUDE) throw bad(`Claude's ${MAX_CLAUDE} answers for today are used up. The AI Trader has its own share.`, 429);
    const candles = this.feed.finished(symbol);
    const g = guess(candles, minutes);
    if (!g) throw bad('Not enough candles yet. Try again in a moment.');
    this.asking = true;
    try {
      const { output } = await this.ask({
        model: this.service.agent.settings.model, schema: SCHEMA,
        system: `You judge one practice-only up/down guess on a crypto price. No money is involved. Follow these instructions.\n\n${this.skills().map(s => `<skill name="${s.name}">\n${s.text}\n</skill>`).join('\n\n')}\n\nKeep "reason" and "against" to one plain sentence each, without jargon.`,
        input: {
          coin: COINS[symbol].name, minutes, payout: PAYOUT, break_even_percent: BREAK_EVEN, price_now: this.price(symbol).ltp, india_time: new Date(this.now() + 19800000).toISOString().slice(11, 16),
          signal: ['down', 'none', 'up'][g.dir + 1], rsi: g.rsi, model_chance_up_percent: g.up, rule_votes: Object.fromEntries(KEYS.map(k => [RULES[k].name, ['down', 'pass', 'up'][g.votes[k] + 1]])), adx: g.adx, usual_candle_range: Math.round(g.atr * 100) / 100,
          last_1_minute_candles_oldest_first: candles.slice(-30).map(c => [new Date((c.t + 19800) * 1000).toISOString().slice(11, 16), c.o, c.h, c.l, c.c]),
        },
      });
      const p = this.price(symbol);
      if (!p) throw bad('The price stopped updating while Claude was answering. Try again.');
      const at = this.now();
      const confidence = Math.max(50, Math.min(58, Math.round(output.confidence) || 50));
      this.add({ at, source: 'claude', symbol, minutes, dir: { UP: 1, DOWN: -1, NONE: 0 }[output.call] ?? 0, entry: p.ltp, due: at + minutes * 60000, confidence, reason: String(output.reason).slice(0, 400), against: String(output.against).slice(0, 400) });
    } finally {
      this.asking = false;
    }
    return this.view(symbol, minutes);
  }

  skills() {
    return SKILLS.map(name => {
      try {
        const s = parse(fs.readFileSync(path.join(SKILL_DIR, name, 'SKILL.md'), 'utf8'));
        return { name, description: s.description, text: s.body };
      } catch {
        return null;
      }
    }).filter(Boolean);
  }

  // ------------------------------------------------------------------ what the page reads

  open() {
    return this.all(`SELECT * FROM ftt_guesses WHERE source = 'you' AND symbol IN ('BTC', 'ETH') AND result IS NULL ORDER BY due`);
  }

  /** Once a minute: candles, the reading and Claude's last answer. */
  view(symbol, minutes = 5) {
    if (!SYMBOLS.includes(symbol)) return null;
    this.feed.seen = this.now();
    const m = MINUTES.includes(minutes) ? minutes : 5;
    const candles = this.feed.candles[symbol].slice(-180);
    return {
      symbol, name: COINS[symbol].name, minutes: m, guess: guess(this.feed.finished(symbol), m), candles: candles.map(c => [c.t, c.o, c.h, c.l, c.c]), asking: this.asking,
      claude: this.all(`SELECT * FROM ftt_guesses WHERE source = 'claude' AND symbol = ? AND minutes = ? ORDER BY id DESC LIMIT 1`, symbol, m)[0] || null,
    };
  }

  /** Every second: prices, signals and the user's running guesses. */
  mine(symbol, minutes = 5) {
    this.feed.seen = this.now();
    const sum = this.all(`SELECT result, COUNT(*) AS n FROM ftt_guesses WHERE source = 'you' AND symbol IN ('BTC', 'ETH') AND result IS NOT NULL GROUP BY result`);
    const n = r => sum.find(x => x.result === r)?.n || 0;
    const running = this.open().map(g => ({ ...g, price: this.price(g.symbol)?.ltp ?? null }));
    return {
      now: this.now(), enter_ms: ENTER_MS, prices: Object.fromEntries(SYMBOLS.map(s => [s, this.price(s)?.ltp ?? null])), bar: this.feed.finished(symbol).at(-1)?.t ?? null, error: this.feed.error || null,
      signals: this.all(`SELECT id, at, due, dir, entry, exit, result FROM ftt_guesses WHERE source = 'signal' AND symbol = ? AND minutes = ? ORDER BY at DESC LIMIT 12`, symbol ?? '', minutes),
      calls: Object.fromEntries(SYMBOLS.map(s => [s, this.all(`SELECT at, due, dir FROM ftt_guesses WHERE source = 'signal' AND symbol = ? AND minutes = ? AND due > ? LIMIT 1`, s, minutes, this.now())[0] || null])),
      auto: this.account(), open: running, won: n('WIN'), lost: n('LOSS'), points: Math.round(START + n('WIN') * STAKE * PAYOUT - n('LOSS') * STAKE - running.length * STAKE), stake: STAKE,
      recent: this.all(`SELECT * FROM ftt_guesses WHERE source = 'you' AND symbol IN ('BTC', 'ETH') AND result IS NOT NULL ORDER BY due DESC LIMIT 10`),
    };
  }

  /** The live record of the signals and of Claude, next to the past test. */
  score() {
    const out = {};
    for (const r of this.all(`SELECT source, symbol, minutes, SUM(result = 'WIN') AS w, SUM(result = 'LOSS') AS l FROM ftt_guesses WHERE source IN ('signal', 'claude') AND symbol IN ('BTC', 'ETH') AND result IN ('WIN', 'LOSS') GROUP BY 1, 2, 3`)) {
      for (const key of [`${r.source}|${r.symbol}|${r.minutes}`, `${r.source}|all`]) { const x = (out[key] ||= [0, 0]); x[0] += r.w; x[1] += r.l; }
    }
    return Object.fromEntries(Object.entries(out).map(([k, [w, l]]) => [k, { n: w + l, right: Math.round((1000 * w) / (w + l)) / 10 }]));
  }

  about() {
    return { rules: RULES, minutes: MINUTES, payout: PAYOUT, break_even: BREAK_EVEN, test: RESULTS, live: this.score(), skills: this.skills().map(({ name, description }) => ({ name, description })) };
  }
}

/** The page's data and buttons, under /api/ftt. */
function mountFtt(app, ftt) {
  const wrap = fn => async (req, res, next) => {
    try {
      const out = await fn(req);
      res.set('Cache-Control', 'no-store');
      if (out === null) res.status(404).json({ error: 'Choose BTC or ETH.' });
      else res.json(out);
    } catch (err) {
      next(err);
    }
  };
  app.get('/api/ftt/about', wrap(() => ftt.about()));
  app.get('/api/ftt/view/:symbol', wrap(req => ftt.view(req.params.symbol, Number(req.query.m))));
  app.get('/api/ftt/mine', wrap(req => ftt.mine(String(req.query.s || ''), Number(req.query.m) || 5)));
  app.get('/api/ftt/auto', wrap(() => ftt.trades()));
  app.post('/api/ftt/auto', wrap(req => ftt.setAuto(req.body)));
  app.post('/api/ftt/guess', wrap(req => ftt.play(req.body)));
  app.post('/api/ftt/claude', wrap(req => ftt.consult(req.body)));
}

module.exports = { Ftt, mountFtt, SKILLS };
