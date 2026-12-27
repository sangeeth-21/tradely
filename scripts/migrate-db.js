'use strict';

/** Backs the database up, then brings its tables up to date. Safe to run while the site is running, and to run twice. */
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { FlowStore } = require('../src/store/db');
const { AgentStore } = require('../src/agent/store');
const { PaperBook } = require('../src/radar/paper');

const KEEP = 14;

function migrate(file, backupDir) {
  let backup = null;
  if (fs.existsSync(file)) {
    fs.mkdirSync(backupDir, { recursive: true, mode: 0o700 });
    backup = path.join(backupDir, `db-${new Date().toISOString().replace(/[:.]/g, '-')}.db`);
    const db = new DatabaseSync(file);
    db.exec('PRAGMA busy_timeout = 10000');
    db.prepare('VACUUM INTO ?').run(backup);
    db.close();
    fs.chmodSync(backup, 0o600);
    const old = fs.readdirSync(backupDir).filter(f => /^db-.*\.db$/.test(f)).sort().slice(0, -KEEP);
    for (const f of old) fs.unlinkSync(path.join(backupDir, f));
  }
  const store = new FlowStore(file);
  new AgentStore(store.db);
  new PaperBook(store.db);
  const check = Object.values(store.db.prepare('PRAGMA integrity_check').get())[0];
  store.db.close();
  if (check !== 'ok') throw new Error(`The database is damaged: ${check}`);
  return backup;
}

if (require.main === module) {
  const file = path.resolve(process.argv[2] || 'data/tredye-alerts.db');
  const backup = migrate(file, path.resolve(process.argv[3] || path.join(path.dirname(file), 'backups')));
  console.log(backup ? `Database backed up to ${path.basename(backup)} and up to date` : 'New database created');
}

module.exports = { migrate };
