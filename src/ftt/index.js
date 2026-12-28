'use strict';

/**
 * The /FTT page: 5-minute up or down predictions for Bitcoin and Ethereum. Several bots read each coin and trade on their own; the best
 * tested one that has a trade gives the coin's signal, one at a time, with a time to buy, a time it ends and a log of how it turned out. Practice only: it has its own prices, places no order and knows no trading platform.
 */
const fs = require('node:fs');
const path = require('node:path');
const { Feed, COINS } = require('./feed');
const { RULES, KEYS, BOTS, BOT_KEYS, PAYOUT, BREAK_EVEN, side, guess } = require('./rules');
const { dayStr } = require('../radar/sessions');
const { parse } = require('../skills');

const RESULTS = require('./results.json');
const SKILLS = ['ftt-basics', 'ftt-rules', 'ftt-crypto-timing', 'ftt-honest-guess'];
const SKILL_DIR = path.join(__dirname, '..', '..', '.claude', 'skills');
const MINE = `source = ? AND symbol = ? AND minutes = 5`; // source: 'signal' for the coin's signal, 'bot:<key>' for a bot's own trades. Rows of other lengths are old and unused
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
  constructor(service, { ask, get } = {}) {
    this.service = service;
    this.ask = ask || (q => service.agent.ask(q));
    this.feeds = Object.fromEntries(Object.keys(COINS).map(coin => [coin, new Feed({ coin, now: () => this.now(), get })]));
    this.db = service.store.db;
    this.db.exec(`CREATE TABLE IF NOT EXISTS ftt_guesses (
      id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, source TEXT NOT NULL, symbol TEXT NOT NULL, minutes INTEGER NOT NULL, dir INTEGER NOT NULL,
      entry REAL NOT NULL, due INTEGER NOT NULL, exit REAL, result TEXT, votes TEXT, confidence INTEGER, reason TEXT, against TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_ftt_open ON ftt_guesses(result, due);
    CREATE INDEX IF NOT EXISTS idx_ftt_mine ON ftt_guesses(source, symbol, id);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_ftt_signal ON ftt_guesses(symbol, minutes, due) WHERE source = 'signal';`);
    this.asking = false;
    this.done = {}; // the minute already looked at, for each coin
    this.rev = Date.now(); // goes up with every change of the log
    this.sums = new Map(); // the bots' totals at that rev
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
    await Promise.all(Object.keys(COINS).map(async coin => {
      await this.feeds[coin].tick(Boolean(this.running(coin)));
      this.settle(coin);
      this.predict(coin);
    }));
  }

  /** The newest price if it is really from now, else null. */
  price(coin) {
    const { price: p } = this.feeds[coin];
    return p && this.now() - p.at < FRESH_MS ? p.ltp : null;
  }

  // ------------------------------------------------------------------ predictions

  add(row) {
    const keys = Object.keys(row);
    this.db.prepare(`INSERT OR IGNORE INTO ftt_guesses (${keys.join(', ')}) VALUES (${keys.map(() => '?').join(', ')})`).run(...Object.values(row));
    this.rev++;
  }

  /** The trade that is on now: the coin's signal, or one bot's own. */
  running(coin, source = 'signal') {
    const g = this.all(`SELECT id, at, due, dir, entry, confidence, reason AS bot FROM ftt_guesses WHERE ${MINE} ORDER BY id DESC LIMIT 1`, source, coin)[0];
    return g && g.due > this.now() ? g : null;
  }

  /** At each new minute: a trade for every bot that has one and is free, and the coin's signal from the leading bot, at the live price a person would get. */
  predict(coin) {
    const feed = this.feeds[coin];
    const bar = Math.floor(this.now() / 60000) * 60000;
    if (this.done[coin] === bar || !feed.current()) return;
    this.done[coin] = bar;
    if (this.now() - bar > ENTER_MS) return; // too late for anybody to follow
    const g = guess(feed.finished(), coin);
    if (!g) return;
    const test = RESULTS.coins[coin];
    const buy = (source, bot, dir, confidence) => {
      if (dir && !this.running(coin, source)) this.add({ at: bar, source, symbol: coin, minutes: MINUTES, dir, entry: this.price(coin) ?? g.price, due: bar + LENGTH, confidence, reason: bot });
    };
    buy('signal', g.lead, g.dir, test.team.right);
    for (const k of BOT_KEYS) buy(`bot:${k}`, k, side(g.pulls[k]), test.bots[k].right);
  }

  /** Every trade ends on a full minute, so the candle that closed there gives the exit price, also after an outage. */
  settle(coin) {
    const feed = this.feeds[coin];
    for (const g of this.all(`SELECT * FROM ftt_guesses WHERE result IS NULL AND due <= ? AND symbol = ?`, Math.min(this.now(), feed.sureAt), coin)) {
      const exit = feed.finished().find(c => (c.t + 60) * 1000 === g.due)?.c ?? null;
      const move = exit === null ? 0 : Math.sign(exit - g.entry);
      const result = exit === null ? 'VOID' : !g.dir ? 'PASS' : !move ? 'TIE' : move === g.dir ? 'WIN' : 'LOSS';
      this.db.prepare('UPDATE ftt_guesses SET exit = ?, result = ? WHERE id = ?').run(exit, result, g.id);
      this.rev++;
    }
  }

  /** One question to Claude. Its answer is saved and scored too, but it is not one of the bot's trades. */
  async consult(coin) {
    if (!this.price(coin)) throw bad('No fresh price from Binance right now. Try again in a moment.');
    if (this.asking) throw bad('Claude is still answering the last question.', 409);
    const midnight = Date.parse(`${dayStr(this.now() / 1000)}T00:00:00+05:30`);
    if (this.all(`SELECT COUNT(*) AS n FROM ftt_guesses WHERE source = 'claude' AND at >= ?`, midnight)[0].n >= MAX_CLAUDE) throw bad(`Claude's ${MAX_CLAUDE} answers for today are used up. The AI Trader has its own share.`, 429);
    const candles = this.feeds[coin].finished();
    const g = guess(candles, coin);
    if (!g) throw bad('Not enough candles yet. Try again in a moment.');
    this.asking = true;
    try {
      const { output } = await this.ask({
        model: this.service.agent.settings.model, schema: SCHEMA,
        system: `You judge one practice-only up/down guess on a crypto price. No money is involved. Follow these instructions.\n\n${this.skills().map(s => `<skill name="${s.name}">\n${s.text}\n</skill>`).join('\n\n')}\n\nKeep "reason" and "against" to one plain sentence each, without jargon.`,
        input: {
          coin: COINS[coin], minutes: MINUTES, payout: PAYOUT, break_even_percent: BREAK_EVEN, price_now: this.price(coin), india_time: new Date(this.now() + 19800000).toISOString().slice(11, 16),
          signal: ['down', 'none', 'up'][g.dir + 1], rsi: g.rsi,
          bots: BOT_KEYS.map(k => ({ bot: BOTS[k].name, says: `${Math.min(100, Math.round(Math.abs(g.pulls[k]) * 100))}% of the way to ${g.pulls[k] > 0 ? 'an Up' : 'a Down'} trade`, right_in_past_test_percent: RESULTS.coins[coin].bots[k].right, may_lead: RESULTS.coins[coin].bots[k].leads })),
          rule_votes: Object.fromEntries(KEYS.map(k => [RULES[k].name, ['down', 'pass', 'up'][g.votes[k] + 1]])), adx: g.adx, usual_candle_range: Math.round(g.atr * 100) / 100,
          last_1_minute_candles_oldest_first: candles.slice(-30).map(c => [new Date((c.t + 19800) * 1000).toISOString().slice(11, 16), c.o, c.h, c.l, c.c]),
        },
      });
      const entry = this.price(coin);
      if (!entry) throw bad('The price stopped updating while Claude was answering. Try again.');
      const at = this.now();
      this.add({ at, source: 'claude', symbol: coin, minutes: MINUTES, dir: { UP: 1, DOWN: -1, NONE: 0 }[output.call] ?? 0, entry, due: Math.ceil((at + LENGTH) / 60000) * 60000, confidence: Math.max(50, Math.min(58, Math.round(output.confidence) || 50)), reason: String(output.reason).slice(0, 400), against: String(output.against).slice(0, 400) });
    } finally {
      this.asking = false;
    }
    return this.view(coin);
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

  /** Every second: one coin's price, candles, signal and bots, and in short how the other coin stands. */
  view(coin) {
    const now = this.now();
    const coins = Object.keys(COINS).map(c => {
      const feed = this.feeds[c];
      feed.seen = now;
      const price = this.price(c);
      const forming = feed.candles.at(-1)?.t * 1000 === Math.floor(now / 60000) * 60000;
      const g = price && forming ? guess(feed.candles, c) : null; // what the bots would do if this minute ended now
      return { coin: c, name: COINS[c], price, error: feed.error || null, rate: RESULTS.coins[c].team.right, lead: g?.lead || null, pulls: g?.pulls || null, call: this.running(c) };
    });
    return {
      now, enter_ms: ENTER_MS, length_ms: LENGTH, rev: this.rev, coin, coins, asking: this.asking,
      bots: BOT_KEYS.map(k => ({ key: k, name: BOTS[k].name, leads: RESULTS.coins[coin].bots[k].leads, call: this.running(coin, `bot:${k}`) })),
      candles: this.feeds[coin].candles.slice(-CANDLES).map(c => [c.t, c.o, c.h, c.l, c.c]),
      claude: this.all(`SELECT at, due, dir, confidence, reason, result FROM ftt_guesses WHERE source = 'claude' AND symbol = ? AND at > ? ORDER BY id DESC LIMIT 1`, coin, now - 1800000)[0] || null,
    };
  }

  /** How one coin's signals, or one bot's trades, did today and in all. */
  sum(coin, source) {
    const midnight = Date.parse(`${dayStr(this.now() / 1000)}T00:00:00+05:30`);
    const key = `${coin} ${source} ${midnight}`;
    const kept = this.sums.get(key);
    if (kept?.rev === this.rev) return kept;
    const [r] = this.all(`SELECT SUM(result = 'WIN') AS won, SUM(result = 'LOSS') AS lost, SUM(result = 'WIN' AND due >= ?1) AS won_today, SUM(result = 'LOSS' AND due >= ?1) AS lost_today FROM ftt_guesses WHERE source = ?2 AND symbol = ?3 AND minutes = 5`, midnight, source, coin);
    const rate = (won, lost) => ({ won: won || 0, lost: lost || 0, right: won || lost ? Math.round((1000 * won) / (won + lost)) / 10 : null });
    if (this.sums.size > 100) this.sums.clear();
    this.sums.set(key, { rev: this.rev, today: rate(r.won_today, r.lost_today), all: rate(r.won, r.lost) });
    return this.sums.get(key);
  }

  /** A coin's signals, or the trades of one of its bots, newest first, and how all of them did. */
  log(coin, bot, before) {
    const source = BOT_KEYS.includes(bot) ? `bot:${bot}` : 'signal';
    const list = this.all(`SELECT id, at, due, dir, confidence, entry, exit, result, reason AS bot FROM ftt_guesses WHERE ${MINE} AND id < ? ORDER BY id DESC LIMIT ?`, source, coin, Number.isInteger(before) && before > 0 ? before : Number.MAX_SAFE_INTEGER, PAGE + 1);
    const { coins, ...test } = RESULTS;
    return {
      ...this.sum(coin, 'signal'), more: list.length > PAGE, list: list.slice(0, PAGE), test: { ...test, team: coins[coin].team },
      bots: BOT_KEYS.map(k => ({ key: k, name: BOTS[k].name, how: BOTS[k].how, test: coins[coin].bots[k], today: this.sum(coin, `bot:${k}`).today, all: this.sum(coin, `bot:${k}`).all })),
    };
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
  const coin = v => (v === 'ETH' ? 'ETH' : 'BTC');
  app.get('/api/ftt/now', wrap(req => ftt.view(coin(req.query.coin))));
  app.get('/api/ftt/log', wrap(req => ftt.log(coin(req.query.coin), String(req.query.bot || ''), Number(req.query.before))));
  app.post('/api/ftt/claude', wrap(req => ftt.consult(coin(req.body?.coin))));
}

module.exports = { Ftt, mountFtt, SKILLS };
