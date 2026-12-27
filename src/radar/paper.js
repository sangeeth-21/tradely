'use strict';

/**
 * Paper trades: simulated orders on the underlying or on an option. Entry, stop and target are levels of
 * the UNDERLYING, so an option trade exits when the stock reaches the level, at the option's price then.
 * Ported from BlockRadar's paper.py (MIT).
 */
const { round } = require('./analysis');

const bad = msg => Object.assign(new Error(msg), { status: 400 });
const COLS = ['created_at', 'symbol', 'kind', 'instrument', 'label', 'price_key', 'direction', 'qty', 'order_type', 'u_entry', 'u_stop', 'u_target', 'status', 'fill_price', 'fill_at', 'last_price', 'sample'];

class PaperBook {
  constructor(db, now = Date.now) {
    this.db = db;
    this.now = now;
    db.exec(`
      CREATE TABLE IF NOT EXISTS paper_trades (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        created_at INTEGER NOT NULL, symbol TEXT NOT NULL, kind TEXT NOT NULL, instrument TEXT NOT NULL,
        label TEXT NOT NULL, price_key TEXT, direction TEXT NOT NULL, qty REAL NOT NULL, order_type TEXT NOT NULL,
        u_entry REAL NOT NULL, u_stop REAL NOT NULL, u_target REAL NOT NULL, status TEXT NOT NULL,
        fill_price REAL, fill_at INTEGER, exit_price REAL, exit_at INTEGER, exit_reason TEXT, last_price REAL,
        sample INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS idx_paper_status ON paper_trades(status);`);
  }

  rows(where = '', ...args) {
    return this.db.prepare(`SELECT * FROM paper_trades ${where} ORDER BY id DESC`).all(...args).map(x => {
      const r = { ...x, sample: Boolean(x.sample), side: x.instrument === 'OPTION' || x.direction === 'bull' ? 'LONG' : 'SHORT' };
      const px = r.status === 'CLOSED' ? r.exit_price : r.status === 'OPEN' ? r.last_price : null;
      r.pnl = px === null ? null : round((px - r.fill_price) * r.qty * (r.side === 'LONG' ? 1 : -1));
      return r;
    });
  }

  get(id) {
    return this.rows('WHERE id = ?', id)[0] || null;
  }

  active() {
    return this.rows(`WHERE status IN ('PENDING', 'OPEN')`);
  }

  watchKeys() {
    return new Set(this.active().filter(r => r.instrument === 'OPTION').map(r => r.price_key));
  }

  summary() {
    const rows = this.rows();
    const closed = rows.filter(r => r.status === 'CLOSED').reverse().sort((a, b) => a.exit_at - b.exit_at);
    const sum = l => round(l.reduce((a, r) => a + r.pnl, 0));
    const wins = closed.filter(r => r.pnl > 0);
    const losses = closed.filter(r => r.pnl < 0);
    let run = 0;
    const exits = {};
    for (const r of closed) exits[r.exit_reason] = (exits[r.exit_reason] || 0) + 1;
    return {
      rows,
      stats: {
        closed: closed.length, realised: sum(closed), unrealised: sum(rows.filter(r => r.status === 'OPEN')),
        win_rate: closed.length ? round((wins.length / closed.length) * 100, 1) : null,
        profit_factor: losses.length ? round(sum(wins) / -sum(losses)) : null,
        exits, curve: closed.map(r => ({ at: r.exit_at, value: (run = round(run + r.pnl)) })),
      },
    };
  }

  /** t: symbol, kind, instrument, label, price_key, direction, qty, order_type, u_entry, u_stop, u_target, sample. */
  open(t, price) {
    const n = v => (v === null || v === '' ? NaN : Number(v));
    const [entry, stop, target, qty] = [t.u_entry, t.u_stop, t.u_target, t.qty].map(n);
    if (t.direction !== 'bull' && t.direction !== 'bear') throw bad('The trade needs a direction');
    if (![entry, stop, target].every(v => Number.isFinite(v) && v > 0)) throw bad('Entry, stop and target must be prices above 0');
    if (!(qty > 0) || qty > 1e7) throw bad('Quantity must be a number above 0');
    if (t.direction === 'bull' ? !(stop < entry && entry < target) : !(stop > entry && entry > target)) {
      throw bad(`For a ${t.direction === 'bull' ? 'long' : 'short'}, the entry must sit between the stop and the target`);
    }
    const market = t.order_type !== 'LIMIT';
    if (market && !(price > 0)) throw bad('No live price for this instrument yet. Try again in a minute.');
    const now = this.now();
    const row = {
      ...t, created_at: now, price_key: t.price_key || null, qty, order_type: market ? 'MARKET' : 'LIMIT', u_entry: entry, u_stop: stop, u_target: target,
      status: market ? 'OPEN' : 'PENDING', fill_price: market ? price : null, fill_at: market ? now : null, last_price: price || null, sample: t.sample ? 1 : 0,
    };
    const res = this.db.prepare(`INSERT INTO paper_trades (${COLS.join(', ')}) VALUES (${COLS.map(() => '?').join(', ')})`).run(...COLS.map(c => row[c]));
    return Number(res.lastInsertRowid);
  }

  _set(id, patch) {
    const keys = Object.keys(patch);
    this.db.prepare(`UPDATE paper_trades SET ${keys.map(k => `${k} = ?`).join(', ')} WHERE id = ?`).run(...Object.values(patch), id);
  }

  /** Closes an open trade at `price` (else its last known price), or cancels one still waiting. */
  close(id, price, reason = 'MANUAL') {
    const r = this.get(id);
    if (!r) return null;
    if (r.status === 'PENDING') this._set(id, { status: 'CANCELLED', exit_reason: reason, exit_at: this.now() });
    if (r.status === 'OPEN') {
      const px = price > 0 ? price : r.last_price;
      this._set(id, { status: 'CLOSED', exit_price: px, last_price: px, exit_reason: reason, exit_at: this.now() });
    }
    return this.get(id);
  }

  remove(id) {
    return this.db.prepare(`DELETE FROM paper_trades WHERE id = ? AND status IN ('CLOSED', 'CANCELLED')`).run(id).changes > 0;
  }

  /**
   * Moves every active trade along. at(row) gives { underlying, option, squareOff }, or null while there
   * is no fresh price for it (exchange closed, feed down): then the trade is left alone.
   * Returns [{ event: FILLED | TARGET | STOP | EOD | CANCELLED, row }].
   */
  update(at) {
    const events = [];
    const done = (id, event) => events.push({ event, row: this.get(id) });
    for (const r of this.active()) {
      const q = at(r);
      if (!q || !(q.underlying > 0)) continue;
      const px = r.instrument === 'OPTION' ? q.option : q.underlying;
      const bull = r.direction === 'bull';
      const stopped = bull ? q.underlying <= r.u_stop : q.underlying >= r.u_stop;
      if (r.status === 'PENDING') {
        if (q.squareOff || stopped) {
          this.close(r.id, null, q.squareOff ? 'Not filled by the close' : 'Zone broke before the fill');
          done(r.id, 'CANCELLED');
        } else if (px > 0 && (bull ? q.underlying <= r.u_entry : q.underlying >= r.u_entry)) {
          this._set(r.id, { status: 'OPEN', fill_price: px, fill_at: this.now(), last_price: px });
          done(r.id, 'FILLED');
        }
        continue;
      }
      if (!(px > 0)) continue;
      if (px !== r.last_price) this._set(r.id, { last_price: px });
      const hit = bull ? q.underlying >= r.u_target : q.underlying <= r.u_target;
      const reason = stopped ? 'STOP' : hit ? 'TARGET' : q.squareOff ? 'EOD' : null;
      if (reason) {
        this.close(r.id, px, reason);
        done(r.id, reason);
      }
    }
    return events;
  }
}

module.exports = { PaperBook };
