'use strict';

/**
 * The /FTT page: 5-minute up or down predictions for Bitcoin, one trade at a time, with a time to buy, a time the trade ends and a log of
 * how every one turned out. Practice only: it has its own prices, places no order and knows no trading platform.
 */
const fs = require('node:fs');
const path = require('node:path');
const { Feed } = require('./feed');
const { RULES, KEYS, PAYOUT, BREAK_EVEN, guess } = require('./rules');
const { dayStr } = require('../radar/sessions');
const { parse } = require('../skills');

const RESULTS = require('./results.json');
const SKILLS = ['ftt-basics', 'ftt-rules', 'ftt-crypto-timing', 'ftt-honest-guess'];
const SKILL_DIR = path.join(__dirname, '..', '..', '.claude', 'skills');
const MINE = `source = 'signal' AND symbol = 'BTC' AND minutes = 5`; // older rows of other coins and lengths stay in the table, unused
const MINUTES = 5;
const LENGTH = MINUTES * 60000;
const CANDLES = 90; // on the chart
const PAGE = 30; // log lines at a time
const MAX_CLAUDE = 40; // questions a day
const ENTER_MS = 20000; // a prediction can be followed this long after its minute began
const FRESH_MS = 10000; // an older price is not "now"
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
    this.asking = false;
    this.done = 0; // the minute already looked at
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
    await this.feed.tick(this.all(`SELECT 1 FROM ftt_guesses WHERE result IS NULL AND symbol = 'BTC' LIMIT 1`).length > 0);
    this.settle();
    await this.predict();
  }

  /** The newest price if it is really from now, else null. */
  price() {
    const { price: p } = this.feed;
    return p && this.now() - p.at < FRESH_MS ? p.ltp : null;
  }

  // ------------------------------------------------------------------ predictions

  add(row) {
    const keys = Object.keys(row);
    this.db.prepare(`INSERT OR IGNORE INTO ftt_guesses (${keys.join(', ')}) VALUES (${keys.map(() => '?').join(', ')})`).run(...Object.values(row));
  }

  running() {
    return this.all(`SELECT id, at, due, dir, entry, confidence FROM ftt_guesses WHERE ${MINE} AND due > ? ORDER BY id DESC LIMIT 1`, this.now())[0] || null;
  }

  /** At each new minute: a trade where the signal fires and none is running, logged at the live price a person would get. */
  async predict() {
    const bar = Math.floor(this.now() / 60000) * 60000;
    if (this.done === bar || !this.feed.current()) return;
    this.done = bar;
    if (this.now() - bar > ENTER_MS || this.running()) return; // too late for anybody to follow, or one is running
    const g = guess(this.feed.finished());
    if (g?.dir) this.add({ at: bar, source: 'signal', symbol: 'BTC', minutes: MINUTES, dir: g.dir, entry: this.price() ?? g.price, due: bar + LENGTH, confidence: RESULTS.signal.right });
  }

  /** Every trade ends on a full minute, so the candle that closed there gives the exit price, also after an outage. */
  settle() {
    for (const g of this.all(`SELECT * FROM ftt_guesses WHERE result IS NULL AND symbol = 'BTC' AND due <= ?`, Math.min(this.now(), this.feed.sureAt))) {
      const exit = this.feed.finished().find(c => (c.t + 60) * 1000 === g.due)?.c ?? null;
      const move = exit === null ? 0 : Math.sign(exit - g.entry);
      const result = exit === null ? 'VOID' : !g.dir ? 'PASS' : !move ? 'TIE' : move === g.dir ? 'WIN' : 'LOSS';
      this.db.prepare('UPDATE ftt_guesses SET exit = ?, result = ? WHERE id = ?').run(exit, result, g.id);
    }
  }

  /** One question to Claude. Its answer is saved and scored too, but it is not one of the bot's trades. */
  async consult() {
    if (!this.price()) throw bad('No fresh price from Binance right now. Try again in a moment.');
    if (this.asking) throw bad('Claude is still answering the last question.', 409);
    const midnight = Date.parse(`${dayStr(this.now() / 1000)}T00:00:00+05:30`);
    if (this.all(`SELECT COUNT(*) AS n FROM ftt_guesses WHERE source = 'claude' AND at >= ?`, midnight)[0].n >= MAX_CLAUDE) throw bad(`Claude's ${MAX_CLAUDE} answers for today are used up. The AI Trader has its own share.`, 429);
    const candles = this.feed.finished();
    const g = guess(candles);
    if (!g) throw bad('Not enough candles yet. Try again in a moment.');
    this.asking = true;
    try {
      const { output } = await this.ask({
        model: this.service.agent.settings.model, schema: SCHEMA,
        system: `You judge one practice-only up/down guess on a crypto price. No money is involved. Follow these instructions.\n\n${this.skills().map(s => `<skill name="${s.name}">\n${s.text}\n</skill>`).join('\n\n')}\n\nKeep "reason" and "against" to one plain sentence each, without jargon.`,
        input: {
          coin: 'Bitcoin', minutes: MINUTES, payout: PAYOUT, break_even_percent: BREAK_EVEN, price_now: this.price(), india_time: new Date(this.now() + 19800000).toISOString().slice(11, 16),
          signal: ['down', 'none', 'up'][g.dir + 1], rsi: g.rsi, all_strategies_combined: `${Math.round(Math.abs(g.push) * 100)}% of the way to a${g.push > 0 ? 'n Up' : ' Down'} trade`, rule_votes: Object.fromEntries(KEYS.map(k => [RULES[k].name, ['down', 'pass', 'up'][g.votes[k] + 1]])), adx: g.adx, usual_candle_range: Math.round(g.atr * 100) / 100,
          last_1_minute_candles_oldest_first: candles.slice(-30).map(c => [new Date((c.t + 19800) * 1000).toISOString().slice(11, 16), c.o, c.h, c.l, c.c]),
        },
      });
      const entry = this.price();
      if (!entry) throw bad('The price stopped updating while Claude was answering. Try again.');
      const at = this.now();
      this.add({ at, source: 'claude', symbol: 'BTC', minutes: MINUTES, dir: { UP: 1, DOWN: -1, NONE: 0 }[output.call] ?? 0, entry, due: Math.ceil((at + LENGTH) / 60000) * 60000, confidence: Math.max(50, Math.min(57, Math.round(output.confidence) || 50)), reason: String(output.reason).slice(0, 400), against: String(output.against).slice(0, 400) });
    } finally {
      this.asking = false;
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

  /** Every second: the price, its candles, the running trade and what would start the next one. */
  view() {
    this.feed.seen = this.now();
    const price = this.price();
    const forming = this.feed.candles.at(-1)?.t * 1000 === Math.floor(this.now() / 60000) * 60000;
    const g = price && forming ? guess(this.feed.candles) : null; // what the bot would do if this minute ended now
    return {
      now: this.now(), enter_ms: ENTER_MS, length_ms: LENGTH, rate: RESULTS.signal.right, error: this.feed.error || null, last: this.all(`SELECT COUNT(*) AS n, COUNT(result) AS done FROM ftt_guesses WHERE ${MINE}`)[0],
      price, push: g?.push ?? null, votes: g?.votes || null, call: this.running(), candles: this.feed.candles.slice(-CANDLES).map(c => [c.t, c.o, c.h, c.l, c.c]), asking: this.asking,
      claude: this.all(`SELECT at, due, dir, confidence, reason, result FROM ftt_guesses WHERE source = 'claude' AND symbol = 'BTC' AND at > ? ORDER BY id DESC LIMIT 1`, this.now() - 1800000)[0] || null,
    };
  }

  /** Every trade, newest first, and how they did. */
  log(before) {
    const midnight = Date.parse(`${dayStr(this.now() / 1000)}T00:00:00+05:30`);
    const sum = (where, ...args) => {
      const [r] = this.all(`SELECT SUM(result = 'WIN') AS won, SUM(result = 'LOSS') AS lost FROM ftt_guesses WHERE ${MINE} AND ${where}`, ...args);
      const [won, lost] = [r.won || 0, r.lost || 0];
      return { won, lost, right: won + lost ? Math.round((1000 * won) / (won + lost)) / 10 : null };
    };
    const list = this.all(`SELECT id, at, due, dir, confidence, entry, exit, result FROM ftt_guesses WHERE ${MINE} AND id < ? ORDER BY id DESC LIMIT ?`, Number.isInteger(before) && before > 0 ? before : Number.MAX_SAFE_INTEGER, PAGE + 1);
    return { today: sum('due >= ?', midnight), all: sum('1'), more: list.length > PAGE, list: list.slice(0, PAGE), test: { ...RESULTS, rules: RULES } };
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
  app.post('/api/ftt/claude', wrap(req => ftt.consult()));
}

module.exports = { Ftt, mountFtt, SKILLS };
