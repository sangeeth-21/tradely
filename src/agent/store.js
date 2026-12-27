'use strict';

/** The agent's tables. Decisions, risk checks and events can be added but never changed or removed. */
class AgentStore {
  constructor(db, now = Date.now) {
    this.db = db;
    this.now = now;
    db.exec(`
      CREATE TABLE IF NOT EXISTS agent_decisions (
        id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, kind TEXT NOT NULL, model TEXT, input TEXT NOT NULL,
        output TEXT, error TEXT, ms INTEGER, tokens INTEGER
      );
      CREATE TABLE IF NOT EXISTS agent_risk (
        id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, signal_id TEXT NOT NULL, stage TEXT NOT NULL,
        approved INTEGER NOT NULL, signal TEXT NOT NULL, quote TEXT, result TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS agent_trades (
        id INTEGER PRIMARY KEY AUTOINCREMENT, signal_id TEXT NOT NULL UNIQUE, risk_id INTEGER NOT NULL UNIQUE REFERENCES agent_risk(id),
        decision_id INTEGER REFERENCES agent_decisions(id), symbol TEXT NOT NULL, kind TEXT NOT NULL, key TEXT NOT NULL, label TEXT NOT NULL,
        strategy TEXT NOT NULL, version TEXT NOT NULL, dir INTEGER NOT NULL, qty INTEGER NOT NULL, entry REAL NOT NULL, stop REAL NOT NULL,
        target REAL NOT NULL, risk REAL NOT NULL, day TEXT NOT NULL, opened_at INTEGER NOT NULL, status TEXT NOT NULL, last REAL,
        last_at INTEGER, exit REAL, closed_at INTEGER, exit_reason TEXT, gross REAL, charges REAL, net REAL, why TEXT, confidence INTEGER
      );
      CREATE TABLE IF NOT EXISTS agent_orders (
        id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, risk_id INTEGER NOT NULL REFERENCES agent_risk(id), trade_id INTEGER,
        purpose TEXT NOT NULL, key TEXT NOT NULL, side TEXT NOT NULL, qty INTEGER NOT NULL, limit_price REAL, status TEXT NOT NULL,
        filled INTEGER NOT NULL DEFAULT 0, price REAL, note TEXT
      );
      CREATE UNIQUE INDEX IF NOT EXISTS idx_agent_entry ON agent_orders(risk_id) WHERE purpose = 'ENTRY';
      CREATE TABLE IF NOT EXISTS agent_events (id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, type TEXT NOT NULL, text TEXT NOT NULL, data TEXT);
      ${['agent_decisions', 'agent_risk', 'agent_events']
        .flatMap(t => ['UPDATE', 'DELETE'].map(op => `CREATE TRIGGER IF NOT EXISTS ${t}_no_${op.toLowerCase()} BEFORE ${op} ON ${t} BEGIN SELECT RAISE(ABORT, 'the audit trail cannot be changed'); END;`))
        .join('\n')}`);
    const has = new Set(db.prepare('PRAGMA table_info(agent_orders)').all().map(c => c.name));
    for (const c of ['tag', 'broker_id']) if (!has.has(c)) db.exec(`ALTER TABLE agent_orders ADD COLUMN ${c} TEXT`);
  }

  insert(table, row) {
    const keys = Object.keys(row);
    return Number(this.db.prepare(`INSERT INTO ${table} (${keys.join(', ')}) VALUES (${keys.map(() => '?').join(', ')})`).run(...Object.values(row)).lastInsertRowid);
  }

  update(table, id, patch) {
    this.db.prepare(`UPDATE ${table} SET ${Object.keys(patch).map(k => `${k} = ?`).join(', ')} WHERE id = ?`).run(...Object.values(patch), id);
  }

  all(sql, ...args) {
    return this.db.prepare(sql).all(...args).map(x => ({ ...x }));
  }

  event(type, text, data) {
    return this.insert('agent_events', { at: this.now(), type, text, data: data ? JSON.stringify(data) : null });
  }

  risk(signal, stage, quote, result) {
    return this.insert('agent_risk', { at: this.now(), signal_id: signal.id, stage, approved: result.approved ? 1 : 0, signal: JSON.stringify(signal), quote: quote ? JSON.stringify(quote) : null, result: JSON.stringify(result) });
  }

  trades(where = '', ...args) {
    return this.all(`SELECT * FROM agent_trades ${where} ORDER BY id DESC`, ...args);
  }

  trade(id) {
    return this.trades('WHERE id = ?', id)[0] || null;
  }

  open() {
    return this.trades(`WHERE status = 'OPEN'`);
  }
}

module.exports = { AgentStore };
