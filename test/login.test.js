'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const express = require('express');
const { TredyeFlowService } = require('../src/service/flow-service');
const { createDashboardServer } = require('../src/server/server');
const { renderPage } = require('../src/server/pages');
const { mountLogin, savePassword, readLogin, safeNext } = require('../src/server/login');
const { ClaudeLogin } = require('../src/agent/claude-login');

const tmp = t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ob-login-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};
const listen = async (t, server) => {
  if (!server.listening) await new Promise(r => server.once('listening', r));
  t.after(() => server.close());
  return `http://127.0.0.1:${server.address().port}`;
};
const form = (user, password, next = '/') => ({ method: 'POST', redirect: 'manual', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ user, password, next }) });
const html = { redirect: 'manual', headers: { Accept: 'text/html' } };

async function site(t, clock = {}) {
  const file = path.join(tmp(t), 'site-login.json');
  await savePassword(file, 'admin', 'correct horse');
  const app = express();
  mountLogin(app, readLogin(file), { secure: true, now: () => clock.at ?? Date.now() });
  app.get('/{*any}', (_req, res) => res.send('inside'));
  return { base: await listen(t, app.listen(0, '127.0.0.1')), file };
}

test('login: everything is closed without it, and the right password opens it until the session ends', async t => {
  const clock = {};
  const { base } = await site(t, clock);
  const closed = await fetch(`${base}/app/charts?s=TCS`, html);
  assert.equal(closed.status, 302);
  assert.equal(closed.headers.get('location'), '/login?next=%2Fapp%2Fcharts%3Fs%3DTCS');
  for (const p of ['/api/state', '/api/events', '/static/site/home.js', '/API/state', '//api/state', '/login/x', '/vendor/gsap.min.js']) assert.notEqual(await (await fetch(base + p, { redirect: 'manual' })).text(), 'inside', p);
  assert.equal((await fetch(`${base}/api/health`)).status, 200);
  assert.match(await (await fetch(`${base}/login?next=/app/charts`)).text(), /value="\/app\/charts"/);

  const ok = await fetch(`${base}/api/login`, form('Admin', 'correct horse', '/app/charts'));
  assert.equal(ok.status, 303);
  assert.equal(ok.headers.get('location'), '/app/charts');
  const set = ok.headers.get('set-cookie');
  assert.match(set, /HttpOnly; SameSite=Lax; Secure$/);
  const Cookie = set.split(';')[0];
  const inside = async cookie => (await fetch(`${base}/api/state`, { headers: { Cookie: cookie } })).status;
  assert.equal(await inside(Cookie), 200);
  assert.equal(await inside(Cookie.replace(/\d{13}/, m => String(Number(m) + 1))), 401, 'a longer session cannot be made up');
  assert.equal(await inside(`${Cookie.slice(0, -1)}${Cookie.endsWith('0') ? '1' : '0'}`), 401);
  clock.at = Date.now() + 15 * 86400000;
  assert.equal(await inside(Cookie), 401, 'over after 14 days');
  const out = await fetch(`${base}/api/logout`, { method: 'POST', redirect: 'manual' });
  assert.match(out.headers.get('set-cookie'), /Max-Age=0/);
});

test('login: wrong passwords are refused, then blocked for 15 minutes, without locking out another visitor', async t => {
  const clock = { at: 1.8e12 };
  const { base } = await site(t, clock);
  const from = (ip, user, password) => { const f = form(user, password); f.headers['X-Forwarded-For'] = ip; return fetch(`${base}/api/login`, f); };
  assert.equal((await from('1.1.1.1', 'other', 'correct horse')).status, 401);
  const page = await (await from('1.1.1.1', '"><script>', 'nope')).text();
  assert.match(page, /Wrong username or password/);
  assert.ok(!page.includes('"><script>'), 'what was typed is escaped');
  const rest = await Promise.all(Array.from({ length: 8 }, () => from('1.1.1.1', 'admin', 'nope')));
  assert.equal(rest.filter(r => r.status === 401).length, 3, 'tries sent together count too');
  assert.equal((await from('1.1.1.1', 'admin', 'correct horse')).status, 429);
  assert.equal((await from('2.2.2.2', 'admin', 'correct horse')).status, 303);
  clock.at += 16 * 60000;
  assert.equal((await from('1.1.1.1', 'admin', 'correct horse')).status, 303);
});

test('login: afterwards you only ever go to a page of this site', () => {
  assert.equal(safeNext('/app/charts?s=M%26M'), '/app/charts?s=M%26M');
  for (const v of ['https://evil.example/', '//evil.example', '/\\evil.example', '\\\\evil.example', 'javascript:alert(1)', '/login', '/api/logout', '', undefined, '/.//evil.example']) assert.equal(safeNext(v), '/', String(v));
});

test('login: a new password changes the secret, is stored scrambled, and the server will not go public without one', async t => {
  const dir = tmp(t);
  const file = path.join(dir, 'data', 'site-login.json');
  const script = path.resolve(__dirname, '../scripts/set-password.js');
  execFileSync(process.execPath, [script, 'admin'], { cwd: dir, input: 'a long password\n' });
  const first = readLogin(file);
  execFileSync(process.execPath, [script], { cwd: dir, input: 'a long password\n' });
  assert.notEqual(readLogin(file).secret, first.secret);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.ok(!fs.readFileSync(file, 'utf8').includes('a long password'));
  await assert.rejects(savePassword(file, 'admin', 'short'), /10 characters/);
  fs.writeFileSync(file, '{}');
  assert.throws(() => readLogin(file), /damaged/);

  const svc = new TredyeFlowService({
    zerodhaOnly: true, demo: true, dbPath: path.join(dir, 'flow.db'), envPath: path.join(dir, 'none.env'),
    upstox: { tokenFile: path.join(dir, 'u.json'), instrumentsFile: path.join(dir, 'ui.json') },
    zerodhaMcp: { accessToken: '', mcpUrl: 'http://127.0.0.1:9/mcp', tokenFile: path.join(dir, 't.json'), instrumentsFile: path.join(dir, 'i.json') },
  });
  t.after(() => svc.stop());
  process.env.PUBLIC_URL = 'https://site.example';
  try {
    assert.throws(() => createDashboardServer(svc), /no password/);
  } finally {
    delete process.env.PUBLIC_URL;
  }
  const { server } = createDashboardServer(svc);
  server.listen(0, '127.0.0.1');
  const base = await listen(t, server);
  assert.equal((await fetch(base)).status, 200, 'no login file on your own computer: no login');
  assert.deepEqual(await (await fetch(`${base}/api/login`)).json(), { on: false });
});

const fake = body => new ClaudeLogin({ command: () => [process.execPath, ['-e', body]] });
const CLI = `process.stdout.write("Opening browser\\nvisit:\\nhttps://claude.ai/oauth/authorize?state=x\\nPaste code here if prompted > ");
process.stdin.once('data', d => { if (String(d) === 'good-code#state\\n') process.exit(0); console.error("Couldn't log in: That code wasn't accepted."); process.exit(1); });`;

test('claude login: gives the address, passes the code on, and repeats Claude Code’s own reason when it fails', async () => {
  const login = fake(CLI);
  assert.deepEqual(await login.start(), { url: 'https://claude.ai/oauth/authorize?state=x' });
  await assert.rejects(login.finish('bad code; rm'), /does not look like/);
  await login.finish('good-code#state');
  await assert.rejects(login.finish('good-code#state'), /has ended/);
  await login.start();
  await assert.rejects(login.finish('wrong-code#state'), /wasn't accepted/);
  await assert.rejects(fake("console.log('https://evil.example/login ')").start(), /unexpected/);
  await assert.rejects(fake("console.error('No network'); process.exit(1)").start(), /No network/);
  await assert.rejects(new ClaudeLogin({ command: () => null }).start(), /not installed/);
});

test('added to a phone’s home screen it opens as an app, before and after the login', async t => {
  const app = express();
  mountLogin(app, { user: 'admin', salt: 'ab', hash: 'cd', secret: 's' });
  const PUBLIC_DIR = path.join(__dirname, '../src/server/public');
  app.use(express.static(PUBLIC_DIR));
  const server = app.listen(0, '127.0.0.1');
  await new Promise(r => server.once('listening', r));
  t.after(() => server.close());
  const get = u => fetch(`http://127.0.0.1:${server.address().port}${u}`);
  const login = await get('/login');
  assert.match(login.headers.get('content-security-policy'), /manifest-src 'self'/);
  const m = await (await get('/manifest.webmanifest')).json();
  assert.deepEqual([m.display, m.scope, m.start_url], ['standalone', '/', '/']);
  for (const i of m.icons) assert.equal((await get(i.src)).status, 200, i.src);
  const f = await (await get('/ftt.webmanifest')).json();
  assert.deepEqual([f.display, f.start_url], ['standalone', '/FTT']);
  for (const src of [...f.icons.map(i => i.src), '/ftt-180.png']) assert.equal((await get(src)).status, 200, src);
  assert.equal((await get('/nav-rail.js')).status, 401, 'nothing else opens');
  for (const html of [await login.text(), renderPage({ title: 'x' }), fs.readFileSync(path.join(PUBLIC_DIR, 'settings.html'), 'utf8')]) {
    assert.match(html, /rel="manifest"/);
    assert.match(html, /apple-mobile-web-app-capable" content="yes"/);
  }
});
