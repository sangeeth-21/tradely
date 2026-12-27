'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { TredyeFlowService } = require('../src/service/flow-service');
const { createDashboardServer } = require('../src/server/server');
const { migrate } = require('../scripts/migrate-db');

const tmp = t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ob-public-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};

// the signed cookie of a login made up for this test
const LOGIN = JSON.stringify({ user: 'me', salt: 's', hash: 'h', secret: 'k' });
const UNTIL = Date.now() + 1e6;
const Cookie = `tradely_session=${UNTIL}.${crypto.createHmac('sha256', 'k').update(`me|${UNTIL}`).digest('hex')}`;

async function start(t, publicUrl) {
  const dir = tmp(t);
  const svc = new TredyeFlowService({
    zerodhaOnly: true, demo: true, dbPath: path.join(dir, 'flow.db'), envPath: path.join(dir, 'none.env'),
    upstox: { tokenFile: path.join(dir, 'u.json'), instrumentsFile: path.join(dir, 'ui.json') },
    zerodhaMcp: { accessToken: '', mcpUrl: 'http://127.0.0.1:9/mcp', tokenFile: path.join(dir, 't.json'), instrumentsFile: path.join(dir, 'i.json') },
  });
  svc.initiateZerodhaMcpLogin = async redirectUri => ({ redirectUri });
  if (publicUrl.startsWith('https')) fs.writeFileSync(path.join(dir, 'site-login.json'), LOGIN);
  process.env.PUBLIC_URL = publicUrl;
  let server;
  try {
    ({ server } = createDashboardServer(svc));
  } finally {
    delete process.env.PUBLIC_URL;
  }
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  t.after(() => {
    server.close();
    svc.stop();
  });
  const { port } = server.address();
  return (method, url, headers = {}) => new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: url, headers }, res => {
      let body = '';
      res.on('data', d => (body += d)).on('end', () => resolve({ status: res.statusCode, body }));
    });
    req.on('error', reject).end();
  });
}

test('public address: only the site itself may be asked, may change things, and gets the Zerodha login back', async t => {
  const req = await start(t, 'https://site.example/');
  assert.equal((await req('GET', '/', { Cookie, Host: 'site.example' })).status, 200);
  assert.equal((await req('GET', '/api/health')).status, 200, 'the health check on the server itself');
  assert.equal((await req('GET', '/', { Host: 'other.example' })).status, 403);
  assert.equal((await req('GET', '/', { Host: 'site.example.evil.com' })).status, 403);
  const login = await req('POST', '/api/zerodha/login', { Cookie, Host: 'site.example', Origin: 'https://site.example' });
  assert.equal(JSON.parse(login.body).redirectUri, 'https://site.example/api/zerodha/callback');
  assert.equal((await req('POST', '/api/zerodha/login', { Cookie, Host: 'site.example', Origin: 'https://evil.example' })).status, 403);
});

test('public address: without it the site answers on this computer only, and plain http is refused', async t => {
  const req = await start(t, '');
  assert.equal((await req('GET', '/', { Host: 'site.example' })).status, 403);
  await assert.rejects(start(t, 'http://site.example'), /https/);
});

test('database migration: backs up, adds what an older database lacks, keeps the rows, and can run again', t => {
  const dir = tmp(t);
  const file = path.join(dir, 'app.db');
  const old = new DatabaseSync(file);
  old.exec("CREATE TABLE journal_trades (id INTEGER PRIMARY KEY, symbol TEXT); CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at INTEGER); INSERT INTO settings VALUES ('agent', '{}', 1)");
  old.close();
  const backup = migrate(file, path.join(dir, 'backups'));
  migrate(file, path.join(dir, 'backups'));
  const tables = f => {
    const db = new DatabaseSync(f);
    const out = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map(r => r.name);
    const rows = db.prepare('SELECT COUNT(*) AS n FROM settings').get().n;
    db.close();
    return { out, rows };
  };
  assert.equal(tables(backup).out.includes('agent_trades'), false, 'the backup is the database as it was');
  for (const name of ['agent_trades', 'agent_decisions', 'paper_trades', 'alerts']) assert.ok(tables(file).out.includes(name), name);
  assert.equal(tables(file).rows, 1);
  assert.equal(migrate(path.join(dir, 'new.db'), path.join(dir, 'b2')), null);
});
