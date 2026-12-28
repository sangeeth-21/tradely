'use strict';

/**
 * The /FTT page: 5-minute up or down predictions for BTC and ETH, with a time to buy, a time the trade ends and a log of
 * how every one turned out. Practice only: it has its own prices, places no order and knows no trading platform.
 */
const fs = require('node:fs');
const path = require('node:path');
const { Feed, COINS } = require('./feed');
const { RULES, KEYS, PAYOUT, BREAK_EVEN, guess } = require('./rules');
const { dayStr } = require('../radar/sessions');
const { parse } = require('../skills');

const RESULTS = require('./results.json');
const SKILLS = ['ftt-basics', 'ftt-rules', 'ftt-crypto-timing', 'ftt-honest-guess'];
const SKILL_DIR = path.join(__dirname, '..', '..', '.claude', 'skills');
const SYMBOLS = Object.keys(COINS);
const MINUTES = 5;
const LENGTH = MINUTES * 60000;
const PAGE = 30; // log lines at a time
const MAX_CLAUDE = 40; // questions a day
const ENTER_MS = 20000; // a prediction can be followed this long after its minute began
const FRESH_MS = 10000; // an older price is not "now"
const LATE_MS = 180000; // no price this long after the end: the trade does not count
const bad = (msg, status = 400) => Object.assign(new Error(msg), { status });
const tested = (tier, symbol) => RESULTS.signal.find(r => r.tier === tier && (r.coin === symbol || r.coin === 'both')).right;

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
    if (!this.all('PRAGMA table_info(ftt_guesses)').some(c => c.name === 'tier')) this.db.exec('ALTER TABLE ftt_guesses ADD COLUMN tier TEXT');
    this.asking = null;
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
    await this.feed.tick(this.all('SELECT 1 FROM ftt_guesses WHERE result IS NULL LIMIT 1').length > 0);
    this.settle();
    await this.predict();
  }

  /** The newest price if it is really from now, else null. */
  price(symbol) {
    const p = this.feed.price(symbol);
    return p && this.now() - p.at < FRESH_MS ? p.ltp : null;
  }

  // ------------------------------------------------------------------ predictions

  add(row) {
    const keys = Object.keys(row);
    this.db.prepare(`INSERT OR IGNORE INTO ftt_guesses (${keys.join(', ')}) VALUES (${keys.map(() => '?').join(', ')})`).run(...Object.values(row));
  }

  /** The prediction that runs now; a strong one goes first. */
  running(symbol) {
    return this.all(`SELECT * FROM ftt_guesses WHERE source = 'signal' AND minutes = ? AND symbol = ? AND due > ? ORDER BY tier = 'strong' DESC, at DESC LIMIT 1`, MINUTES, symbol, this.now())[0] || null;
  }

  /** At each new minute: a prediction where the rule fires, logged at the live price a person would get. */
  async predict() {
    const bar = Math.floor(this.now() / 60000) * 60000;
    const found = [];
    for (const symbol of SYMBOLS) {
      if (this.done[symbol] === bar || !this.feed.current(symbol)) continue;
      this.done[symbol] = bar;
      if (this.now() - bar > ENTER_MS) continue; // too late for anybody to follow
      const g = guess(this.feed.finished(symbol), MINUTES);
      const run = this.running(symbol);
      if (!g?.dir || (run && (run.tier === 'strong' || !g.strong))) continue;
      const tier = g.strong ? 'strong' : 'normal';
      found.push({ at: bar, source: 'signal', symbol, minutes: MINUTES, dir: g.dir, entry: g.price, due: bar + LENGTH, tier, confidence: tested(tier, symbol) });
    }
    if (!found.length) return;
    await this.feed.loadPrices().catch(() => {}); // without it the candle's price is used, a few seconds old
    for (const row of found) this.add({ ...row, entry: this.price(row.symbol) ?? row.entry });
  }

  settle() {
    for (const g of this.all('SELECT * FROM ftt_guesses WHERE result IS NULL AND due <= ? ORDER BY due LIMIT 200', this.now())) {
      const p = this.feed.price(g.symbol);
      let exit = p && p.at >= g.due && p.at < g.due + FRESH_MS ? p.ltp : null;
      if (exit === null && this.now() - g.due > FRESH_MS && this.feed.sureAt?.[g.symbol] >= g.due) exit = this.feed.finished(g.symbol).find(c => (c.t + 60) * 1000 === g.due)?.c ?? null;
      if (exit === null && this.now() - g.due < LATE_MS) continue;
      const move = exit === null ? 0 : Math.sign(exit - g.entry);
      const result = exit === null ? 'VOID' : !g.dir ? 'PASS' : !move ? 'TIE' : move === g.dir ? 'WIN' : 'LOSS';
      this.db.prepare('UPDATE ftt_guesses SET exit = ?, result = ? WHERE id = ? AND result IS NULL').run(exit, result, g.id);
    }
  }

  /** One question to Claude about one coin. Its answer is saved and scored too. */
  async consult({ symbol } = {}) {
    if (!SYMBOLS.includes(symbol)) throw bad('Choose BTC or ETH.');
    if (!this.price(symbol)) throw bad('No fresh price from Binance right now. Try again in a moment.');
    if (this.asking) throw bad('Claude is still answering the last question.', 409);
    const midnight = Date.parse(`${dayStr(this.now() / 1000)}T00:00:00+05:30`);
    if (this.all(`SELECT COUNT(*) AS n FROM ftt_guesses WHERE source = 'claude' AND at >= ?`, midnight)[0].n >= MAX_CLAUDE) throw bad(`Claude's ${MAX_CLAUDE} answers for today are used up. The AI Trader has its own share.`, 429);
    const candles = this.feed.finished(symbol);
    const g = guess(candles, MINUTES);
    if (!g) throw bad('Not enough candles yet. Try again in a moment.');
    this.asking = symbol;
    try {
      const { output } = await this.ask({
        model: this.service.agent.settings.model, schema: SCHEMA,
        system: `You judge one practice-only up/down guess on a crypto price. No money is involved. Follow these instructions.\n\n${this.skills().map(s => `<skill name="${s.name}">\n${s.text}\n</skill>`).join('\n\n')}\n\nKeep "reason" and "against" to one plain sentence each, without jargon.`,
        input: {
          coin: COINS[symbol].name, minutes: MINUTES, payout: PAYOUT, break_even_percent: BREAK_EVEN, price_now: this.price(symbol), india_time: new Date(this.now() + 19800000).toISOString().slice(11, 16),
          signal: ['down', 'none', 'up'][g.dir + 1], signal_strength: !g.dir ? 'none' : g.strong ? 'strong' : 'normal', rsi: g.rsi, model_chance_up_percent: g.up, rule_votes: Object.fromEntries(KEYS.map(k => [RULES[k].name, ['down', 'pass', 'up'][g.votes[k] + 1]])), adx: g.adx, usual_candle_range: Math.round(g.atr * 100) / 100,
          last_1_minute_candles_oldest_first: candles.slice(-30).map(c => [new Date((c.t + 19800) * 1000).toISOString().slice(11, 16), c.o, c.h, c.l, c.c]),
        },
      });
      const entry = this.price(symbol);
      if (!entry) throw bad('The price stopped updating while Claude was answering. Try again.');
      const at = this.now();
      this.add({ at, source: 'claude', symbol, minutes: MINUTES, dir: { UP: 1, DOWN: -1, NONE: 0 }[output.call] ?? 0, entry, due: at + LENGTH, confidence: Math.max(50, Math.min(61, Math.round(output.confidence) || 50)), reason: String(output.reason).slice(0, 400), against: String(output.against).slice(0, 400) });
    } finally {
      this.asking = null;
    }
    return this.view();
  }

  skills() {
    return SKILLS.map(name => {
      try {
        const s = parse(fs.readFileSync(path.join(SKILL_DIR, name, 'SKILL.md'), 'utf8'));
        return { name, text: s.body };
      } catch {
        return null;
      }
    }).filter(Boolean);
  }

  // ------------------------------------------------------------------ what the page reads

  /** Every second: price, prediction and next possible one for each coin. */
  view() {
    this.feed.seen = this.now();
    return {
      now: this.now(), enter_ms: ENTER_MS, length_ms: LENGTH, error: this.feed.error || null, last: this.all(`SELECT COUNT(*) AS n, COUNT(result) AS done FROM ftt_guesses WHERE source = 'signal' AND minutes = ?`, MINUTES)[0],
      coins: SYMBOLS.map(symbol => {
        const g = guess(this.feed.finished(symbol), MINUTES);
        return {
          symbol, name: COINS[symbol].name, price: this.price(symbol), levels: g?.levels || null, minute: g ? (g.t + 60) * 1000 : null, confidence: tested('normal', symbol), call: this.running(symbol), asking: this.asking === symbol,
          claude: this.all(`SELECT at, due, dir, confidence, reason, against, result FROM ftt_guesses WHERE source = 'claude' AND symbol = ? AND minutes = ? AND at > ? ORDER BY id DESC LIMIT 1`, symbol, MINUTES, this.now() - 1800000)[0] || null,
        };
      }),
    };
  }

  /** Every prediction, newest first, and how they did. */
  log(before) {
    const midnight = Date.parse(`${dayStr(this.now() / 1000)}T00:00:00+05:30`);
    const mine = `source = 'signal' AND minutes = ${MINUTES}`;
    const sum = (where, ...args) => {
      const [r] = this.all(`SELECT SUM(result = 'WIN') AS won, SUM(result = 'LOSS') AS lost FROM ftt_guesses WHERE ${mine} AND ${where}`, ...args);
      const [won, lost] = [r.won || 0, r.lost || 0];
      return { won, lost, right: won + lost ? Math.round((1000 * won) / (won + lost)) / 10 : null };
    };
    const list = this.all(`SELECT id, at, due, symbol, dir, tier, confidence, entry, exit, result FROM ftt_guesses WHERE ${mine} AND id < ? ORDER BY id DESC LIMIT ?`, Number.isInteger(before) && before > 0 ? before : Number.MAX_SAFE_INTEGER, PAGE + 1);
    return { today: sum('due >= ?', midnight), all: sum('1'), strong: sum(`tier = 'strong'`), more: list.length > PAGE, list: list.slice(0, PAGE), test: { from: RESULTS.from, half: RESULTS.half, to: RESULTS.to, break_even: BREAK_EVEN, signal: RESULTS.signal } };
  }
}

/** The page's data, under /api/ftt. */
function mountFtt(app, ftt) {
  const wrap = fn => async (req, res, next) => {
    try {
      const out = await fn(req);
      res.set('Cache-Control', 'no-store').json(out);
    } catch (err) {
      next(err);
    }
  };
  app.get('/api/ftt/now', wrap(() => ftt.view()));
  app.get('/api/ftt/log', wrap(req => ftt.log(Number(req.query.before))));
  app.post('/api/ftt/claude', wrap(req => ftt.consult(req.body)));
}

module.exports = { Ftt, mountFtt, SKILLS };
