'use strict';

/**
 * The /FTT page: practice guesses on whether a price is higher or lower after 5, 15 or 30 minutes.
 * There is no money in it and no way to place an order: this module never touches the AI Trader's broker, wallet or trades.
 */
const fs = require('node:fs');
const path = require('node:path');
const { RULES, KEYS, MINUTES, PAYOUT, BREAK_EVEN, guess } = require('./rules');
const { dayStr, isOpen, mcxCloseMinute } = require('../radar/sessions');
const { parse } = require('../skills');

const RESULTS = require('./results.json');
const SKILLS = ['ftt-basics', 'ftt-rules', 'ftt-honest-guess'];
const SKILL_DIR = path.join(__dirname, '..', '..', '.claude', 'skills');
const WATCHED = ['NIFTY', 'BANKNIFTY', 'GOLD', 'SILVER', 'CRUDEOIL', 'NATURALGAS', 'RELIANCE', 'HDFCBANK', 'ICICIBANK', 'SBIN', 'INFY', 'TCS']; // guessed and scored by themselves
const START = 10000; // practice points
const STAKE = 100;
const MAX_OPEN = 5;
const MAX_CLAUDE = 40; // questions a day
const FRESH_MS = 90000; // an older price is not "now"
const LATE_MS = 180000; // no price this long after the end: the guess does not count
const TICK_MS = 1000;
const bad = (msg, status = 400) => Object.assign(new Error(msg), { status });

const SCHEMA = {
  type: 'object', additionalProperties: false, required: ['call', 'confidence', 'reason', 'against'],
  properties: { call: { type: 'string', enum: ['UP', 'DOWN', 'NONE'] }, confidence: { type: 'integer' }, reason: { type: 'string' }, against: { type: 'string' } },
};

class Ftt {
  constructor(service, { ask } = {}) {
    this.service = service;
    this.ask = ask || (q => service.agent.ask(q));
    this.db = service.store.db;
    this.db.exec(`CREATE TABLE IF NOT EXISTS ftt_guesses (
      id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, source TEXT NOT NULL, symbol TEXT NOT NULL, minutes INTEGER NOT NULL, dir INTEGER NOT NULL,
      entry REAL NOT NULL, due INTEGER NOT NULL, exit REAL, result TEXT, votes TEXT, confidence INTEGER, reason TEXT, against TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_ftt_open ON ftt_guesses(result, due);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_ftt_rules ON ftt_guesses(symbol, minutes, due) WHERE source = 'rules';`);
    this.asking = false;
  }

  get radar() {
    return this.service.radar;
  }

  now() {
    return this.service.now();
  }

  all(sql, ...args) {
    return this.db.prepare(sql).all(...args).map(x => ({ ...x }));
  }

  start() {
    this.timer = setInterval(() => {
      try {
        this.tick();
      } catch (err) {
        this.error = err.message;
      }
    }, TICK_MS);
    this.timer.unref?.();
  }

  stop() {
    clearInterval(this.timer);
  }

  tick() {
    this.settle();
    if (!this.radar.sample) this.record();
  }

  // ------------------------------------------------------------------ prices and candles

  input(symbol) {
    return this.radar.inputs?.get(symbol) || null;
  }

  /** Only candles that are over: a forming one would change the guess after the fact. */
  finished(symbol) {
    return (this.input(symbol)?.candles || []).filter(c => (c.t + 300) * 1000 <= this.now());
  }

  /** The newest price if it is really from now, else null. */
  price(symbol) {
    const p = this.radar.price(symbol);
    return p && this.now() - p.at < FRESH_MS ? p : null;
  }

  /** When this market closes today, in ms. */
  closes(kind) {
    const day = dayStr(this.now() / 1000);
    return Date.parse(`${day}T00:00:00+05:30`) + (kind === 'commodity' ? mcxCloseMinute(day) : 930) * 60000;
  }

  /** Why no guess can start now, or null. */
  shut(symbol, minutes) {
    const kind = this.input(symbol)?.kind;
    if (!kind) return 'No candles for this symbol yet.';
    if (this.radar.sample) return 'These are sample prices. Log in to Zerodha in Settings to practise on live ones.';
    if (!isOpen(kind, new Date(this.now()))) return kind === 'commodity' ? 'MCX is closed now. It trades from 09:00 to late evening, Monday to Friday.' : 'NSE is closed now. It trades from 09:15 to 15:30. In the evening, pick a commodity such as gold or crude oil.';
    if (this.now() + minutes * 60000 > this.closes(kind)) return `The market closes before ${minutes} minutes are over.`;
    if (!this.price(symbol)) return 'No fresh price from Zerodha right now.';
    return null;
  }

  // ------------------------------------------------------------------ guesses

  add(row) {
    const keys = Object.keys(row);
    return Number(this.db.prepare(`INSERT OR IGNORE INTO ftt_guesses (${keys.join(', ')}) VALUES (${keys.map(() => '?').join(', ')})`).run(...Object.values(row)).lastInsertRowid);
  }

  /** After each finished candle: one guess per watched symbol and time, so the rules get a live record nobody picked by hand. */
  record() {
    const bar = Math.floor(this.now() / 300000) * 300000;
    if (this.recorded === bar || this.radar.scanAt < bar + 10000) return; // the scan must have seen the candle end
    this.recorded = bar;
    for (const symbol of WATCHED) {
      const kind = this.input(symbol)?.kind;
      if (!kind || !isOpen(kind, new Date(this.now())) || !this.price(symbol)) continue;
      const candles = this.finished(symbol);
      if (!candles.length || (candles[candles.length - 1].t + 300) * 1000 !== bar) continue;
      for (const minutes of MINUTES) {
        if (bar + minutes * 60000 > this.closes(kind)) continue;
        const g = guess(candles, minutes);
        if (g) this.add({ at: this.now(), source: 'rules', symbol, minutes, dir: g.dir, entry: g.price, due: bar + minutes * 60000, votes: JSON.stringify(g.votes) });
      }
    }
  }

  settle() {
    for (const g of this.all('SELECT * FROM ftt_guesses WHERE result IS NULL AND due <= ? ORDER BY due LIMIT 200', this.now())) {
      let exit = null;
      if (g.source === 'rules') { // candle close against candle close
        if (this.radar.scanAt >= g.due + 10000) exit = (this.input(g.symbol)?.candles || []).find(c => (c.t + 300) * 1000 === g.due)?.c ?? null;
      } else {
        const p = this.radar.price(g.symbol);
        if (p && p.at >= g.due && p.at < g.due + LATE_MS) exit = p.ltp;
      }
      if (exit === null && this.now() - g.due < LATE_MS) continue;
      const move = exit === null ? 0 : Math.sign(exit - g.entry);
      const result = exit === null ? 'VOID' : !g.dir ? 'PASS' : !move ? 'TIE' : move === g.dir ? 'WIN' : 'LOSS';
      this.db.prepare('UPDATE ftt_guesses SET exit = ?, result = ? WHERE id = ? AND result IS NULL').run(exit, result, g.id);
      this.tally = null;
    }
  }

  /** The user's own practice guess. */
  play({ symbol, minutes, dir } = {}) {
    if (typeof symbol !== 'string' || !this.input(symbol)) throw bad('Choose a symbol from the list.');
    if (!MINUTES.includes(minutes)) throw bad('Choose 5, 15 or 30 minutes.');
    if (dir !== 1 && dir !== -1) throw bad('Choose Up or Down.');
    const shut = this.shut(symbol, minutes);
    if (shut) throw bad(shut);
    if (this.open('you').length >= MAX_OPEN) throw bad(`Up to ${MAX_OPEN} practice guesses can run at once.`);
    const at = this.now();
    this.add({ at, source: 'you', symbol, minutes, dir, entry: this.price(symbol).ltp, due: at + minutes * 60000 });
    return this.mine();
  }

  /** One question to Claude about one symbol. Its answer is saved and scored like every other guess. */
  async consult({ symbol, minutes } = {}) {
    if (typeof symbol !== 'string' || !this.input(symbol)) throw bad('Choose a symbol from the list.');
    if (!MINUTES.includes(minutes)) throw bad('Choose 5, 15 or 30 minutes.');
    const shut = this.shut(symbol, minutes);
    if (shut) throw bad(shut);
    if (this.asking) throw bad('Claude is still answering the last question.', 409);
    const midnight = Date.parse(`${dayStr(this.now() / 1000)}T00:00:00+05:30`);
    if (this.all(`SELECT COUNT(*) AS n FROM ftt_guesses WHERE source = 'claude' AND at >= ?`, midnight)[0].n >= MAX_CLAUDE) throw bad(`Claude's ${MAX_CLAUDE} answers for today are used up. The AI Trader has its own share.`, 429);
    const candles = this.finished(symbol);
    const g = guess(candles, minutes);
    if (!g) throw bad('Not enough candles for this symbol yet.');
    const sd = this.input(symbol);
    const skills = this.skills();
    this.asking = true;
    try {
      const { output } = await this.ask({
        model: this.service.agent.settings.model, schema: SCHEMA,
        system: `You judge one practice-only up/down guess on an Indian market. No money is involved. Follow these instructions.\n\n${skills.map(s => `<skill name="${s.name}">\n${s.text}\n</skill>`).join('\n\n')}\n\nKeep "reason" and "against" to one plain sentence each, without jargon.`,
        input: {
          symbol, name: sd.name, kind: sd.kind, minutes, payout: PAYOUT, break_even_percent: BREAK_EVEN, price_now: this.price(symbol).ltp,
          model_chance_up_percent: g.up, rule_votes: Object.fromEntries(KEYS.map(k => [RULES[k].name, ['down', 'pass', 'up'][g.votes[k] + 1]])), rsi: g.rsi, adx: g.adx, usual_candle_range: Math.round(g.atr * 100) / 100,
          last_candles_oldest_first: candles.slice(-24).map(c => [new Date((c.t + 19800) * 1000).toISOString().slice(11, 16), c.o, c.h, c.l, c.c]),
        },
      });
      const p = this.price(symbol);
      if (!p || this.shut(symbol, minutes)) throw bad('The price stopped updating while Claude was answering. Try again.');
      const at = this.now();
      const confidence = Math.max(50, Math.min(58, Math.round(output.confidence) || 50));
      this.add({ at, source: 'claude', symbol, minutes, dir: { UP: 1, DOWN: -1, NONE: 0 }[output.call] ?? 0, entry: p.ltp, due: at + minutes * 60000, confidence, reason: String(output.reason).slice(0, 400), against: String(output.against).slice(0, 400) });
      return this.view(symbol, minutes);
    } finally {
      this.asking = false;
    }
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

  open(source) {
    return this.all('SELECT * FROM ftt_guesses WHERE source = ? AND result IS NULL ORDER BY due', source);
  }

  view(symbol, minutes = 15) {
    const sd = this.input(symbol);
    if (!sd) return null;
    const m = MINUTES.includes(minutes) ? minutes : 15;
    const candles = sd.candles.slice(-150);
    return {
      symbol, name: sd.name, kind: sd.kind, minutes: m, sample: this.radar.sample, shut: this.shut(symbol, m), price: this.price(symbol)?.ltp ?? candles.at(-1)?.c ?? null,
      guess: guess(this.finished(symbol), m), candles: candles.map(c => [c.t, c.o, c.h, c.l, c.c]),
      claude: this.all(`SELECT * FROM ftt_guesses WHERE source = 'claude' AND symbol = ? AND minutes = ? ORDER BY id DESC LIMIT 1`, symbol, m)[0] || null, asking: this.asking,
    };
  }

  /** Every second: the price and the user's running guesses. */
  mine(symbol) {
    const sum = this.all(`SELECT result, COUNT(*) AS n FROM ftt_guesses WHERE source = 'you' AND result IS NOT NULL GROUP BY result`);
    const n = r => sum.find(x => x.result === r)?.n || 0;
    const running = this.open('you').map(g => ({ ...g, price: this.price(g.symbol)?.ltp ?? null }));
    return {
      now: this.now(), price: symbol ? this.price(symbol)?.ltp ?? null : null, open: running, won: n('WIN'), lost: n('LOSS'), tied: n('TIE') + n('VOID'),
      points: Math.round(START + n('WIN') * STAKE * PAYOUT - n('LOSS') * STAKE - running.length * STAKE), stake: STAKE, start: START,
      recent: this.all(`SELECT * FROM ftt_guesses WHERE source = 'you' AND result IS NOT NULL ORDER BY due DESC LIMIT 12`),
    };
  }

  /** The live record of the model, of each rule and of Claude, next to the past test. */
  score() {
    if (this.tally) return this.tally;
    const rows = this.all(`SELECT source, minutes, dir, entry, exit, votes FROM ftt_guesses WHERE source != 'you' AND exit IS NOT NULL AND exit != entry`);
    const out = {};
    const count = (k, m, dir, move) => {
      if (!dir) return;
      for (const key of [`${k}|${m}`, `${k}|all`]) (out[key] ||= [0, 0])[dir === move ? 0 : 1]++;
    };
    for (const r of rows) {
      const move = Math.sign(r.exit - r.entry);
      if (r.source === 'claude') count('claude', r.minutes, r.dir, move);
      else for (const [k, v] of Object.entries(JSON.parse(r.votes || '{}'))) count(k, r.minutes, v, move);
    }
    this.tally = Object.fromEntries(Object.entries(out).map(([k, [w, l]]) => [k, { n: w + l, right: Math.round((1000 * w) / (w + l)) / 10 }]));
    return this.tally;
  }

  about() {
    return { rules: RULES, minutes: MINUTES, payout: PAYOUT, break_even: BREAK_EVEN, watched: WATCHED, test: RESULTS, live: this.score(), skills: this.skills().map(({ name, description }) => ({ name, description })), model: this.service.agent.settings.model };
  }
}

/** The page's data and buttons, under /api/ftt. */
function mountFtt(app, ftt) {
  const wrap = fn => async (req, res, next) => {
    try {
      const out = await fn(req);
      res.set('Cache-Control', 'no-store');
      if (out === null) res.status(404).json({ error: 'No candles for this symbol yet.' });
      else res.json(out);
    } catch (err) {
      next(err);
    }
  };
  app.get('/api/ftt/about', wrap(() => ftt.about()));
  app.get('/api/ftt/view/:symbol', wrap(req => ftt.view(req.params.symbol, Number(req.query.m))));
  app.get('/api/ftt/mine', wrap(req => ftt.mine(typeof req.query.s === 'string' ? req.query.s : null)));
  app.post('/api/ftt/guess', wrap(req => ftt.play(req.body)));
  app.post('/api/ftt/claude', wrap(req => ftt.consult(req.body)));
}

module.exports = { Ftt, mountFtt, SKILLS, WATCHED };
