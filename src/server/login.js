'use strict';

/**
 * The site's own login, for when it runs on a server. It is on whenever data/site-login.json exists
 * (npm run set-password writes it); on your own computer there is no file and no login.
 * The session is a signed cookie. A new password makes a new signing secret, which signs every device out.
 */
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { promisify } = require('node:util');
const express = require('express');

const scrypt = promisify(crypto.scrypt);
const COOKIE = 'tradely_session';
const DAYS = 14;
const WAIT_MS = 15 * 60000;
const PER_VISITOR = 5; // wrong passwords in WAIT_MS
const IN_ALL = 200; // from everyone together, so many addresses cannot share the guessing
const OPEN = /^\/(login|api\/login|api\/health|vendor\/fonts\.css|vendor\/fonts\/.*)$/;

const sha = v => crypto.createHash('sha256').update(String(v)).digest();
const same = (a, b) => crypto.timingSafeEqual(sha(a), sha(b));
const esc = s => String(s).replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);

async function savePassword(file, user, password) {
  if (!/^[\w.@-]{1,60}$/.test(user)) throw new Error('The username may use letters, numbers and . _ @ -');
  if (String(password).length < 10) throw new Error('The password needs at least 10 characters');
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = (await scrypt(password, salt, 64)).toString('hex');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(`${file}.tmp`, JSON.stringify({ user, salt, hash, secret: crypto.randomBytes(32).toString('hex') }), { mode: 0o600 });
  fs.renameSync(`${file}.tmp`, file);
}

function readLogin(file) {
  if (!fs.existsSync(file)) return null;
  const l = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (![l.user, l.salt, l.hash, l.secret].every(v => typeof v === 'string' && v)) throw new Error('data/site-login.json is damaged. Run: npm run set-password');
  return l;
}

/** Only a path on this site: never another address, and never back to the login itself. */
function safeNext(value) {
  try {
    const u = new URL(String(value || '/'), 'http://site.invalid');
    return u.origin === 'http://site.invalid' && !/^\/(login|api)\b/.test(u.pathname) && !u.pathname.startsWith('//') ? u.pathname + u.search : '/';
  } catch {
    return '/';
  }
}

const page = ({ next, error = '', user = '' }) => `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>Log in · Tradely</title>
<link rel="icon" href="data:,">
<link rel="stylesheet" href="/vendor/fonts.css">
<style>
*{box-sizing:border-box}
body{margin:0;min-height:100dvh;display:grid;place-items:center;padding:24px 16px;background:#F4F6F9;color:#0B1220;font:500 15px/1.5 "Inter Tight",-apple-system,"Segoe UI",sans-serif}
main{width:100%;max-width:380px}
.brand{display:flex;align-items:center;gap:11px;margin:0 0 22px;font-size:22px;font-weight:700}
.brand span{display:grid;gap:4px;justify-items:center}.brand i{display:block;height:4px;border-radius:2px;width:26px;background:#0E9F63}.brand i:nth-child(2){width:17px;background:#0B1220}.brand i:nth-child(3){background:#E11D48}
form{padding:24px;border:1px solid #DCE2EB;border-radius:14px;background:#fff}
h1{margin:0 0 18px;font-size:19px}
label{display:block;margin:0 0 6px;font-size:13px;font-weight:600;color:#434F63}
input{width:100%;height:44px;margin:0 0 16px;padding:0 12px;border:1px solid #B8C2D0;border-radius:9px;background:#F8FAFC;color:inherit;font:500 16px "Inter Tight",sans-serif}
button{width:100%;height:46px;border:0;border-radius:9px;background:#0B1220;color:#fff;font:600 15px "Inter Tight",sans-serif;cursor:pointer}
button:hover{background:#1E293B}
input:focus-visible,button:focus-visible{outline:3px solid #2563EB;outline-offset:2px}
.error{margin:0 0 16px;padding:10px 12px;border-radius:9px;background:#FEF2F4;color:#A3122F;font-size:14px}
.note{margin:16px 4px 0;font-size:13px;color:#56647A}
</style>
</head>
<body>
<main>
<p class="brand"><span aria-hidden="true"><i></i><i></i><i></i></span>Tradely</p>
<form method="post" action="/api/login">
<h1>Log in</h1>
${error ? `<p class="error" role="alert">${esc(error)}</p>` : ''}
<input type="hidden" name="next" value="${esc(next)}">
<label for="user">Username</label>
<input id="user" name="user" autocomplete="username" autocapitalize="none" spellcheck="false" required value="${esc(user)}"${user ? '' : ' autofocus'}>
<label for="password">Password</label>
<input id="password" name="password" type="password" autocomplete="current-password" required${user ? ' autofocus' : ''}>
<button type="submit">Log in</button>
</form>
<p class="note">You stay logged in on this device for ${DAYS} days.</p>
</main>
</body>
</html>`;

/** Mounts the login in front of everything added to `app` after it. `secure` keeps the cookie to https. */
function mountLogin(app, login, { secure = false, now = Date.now } = {}) {
  app.get('/api/health', (_req, res) => res.set('Cache-Control', 'no-store').json({ ok: true }));
  if (!login) {
    app.get('/login', (_req, res) => res.redirect(302, '/'));
    app.get('/api/login', (_req, res) => res.json({ on: false }));
    return;
  }
  const sign = until => crypto.createHmac('sha256', login.secret).update(`${login.user}|${until}`).digest('hex');
  const cookie = (value, seconds) => `${COOKIE}=${value}; Path=/; Max-Age=${seconds}; HttpOnly; SameSite=Lax${secure ? '; Secure' : ''}`;
  const signedIn = req => {
    const [, until, mac] = new RegExp(`(?:^|;\\s*)${COOKIE}=(\\d{13})\\.([0-9a-f]{64})(?:;|$)`).exec(req.headers.cookie || '') || [];
    return Boolean(until) && Number(until) > now() && same(mac, sign(until));
  };
  const show = (res, status, view) => res.status(status).set({
    'Cache-Control': 'no-store', 'X-Frame-Options': 'DENY', 'Content-Security-Policy': "default-src 'none'; style-src 'self' 'unsafe-inline'; font-src 'self' data:; img-src data:; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
  }).type('html').send(page(view));

  let wrong = []; // { who, at }
  const visitor = req => String(req.headers['x-forwarded-for'] || req.socket.remoteAddress).split(',')[0].trim().slice(0, 64);
  const blocked = who => {
    wrong = wrong.filter(w => now() - w.at < WAIT_MS);
    return wrong.length >= IN_ALL || wrong.filter(w => w.who === who).length >= PER_VISITOR;
  };

  app.get('/login', (req, res) => (signedIn(req) ? res.redirect(302, safeNext(req.query.next)) : show(res, 200, { next: safeNext(req.query.next) })));
  app.get('/api/login', (req, res) => res.set('Cache-Control', 'no-store').json({ on: true, signedIn: signedIn(req) }));
  app.post('/api/login', express.urlencoded({ extended: false, limit: '4kb' }), async (req, res, next) => {
    try {
      const body = req.body || {};
      const view = { next: safeNext(body.next), user: String(body.user || '').slice(0, 60) };
      const who = visitor(req);
      if (blocked(who)) return show(res, 429, { ...view, error: 'Too many wrong passwords. Wait 15 minutes, then try again.' });
      const attempt = { who, at: now() };
      wrong.push(attempt); // counted before the slow check, so many tries at once cannot slip through
      const hash = (await scrypt(String(body.password || '').slice(0, 200), login.salt, 64)).toString('hex');
      const right = same(hash, login.hash) & same(view.user.toLowerCase(), login.user.toLowerCase());
      if (!right) return show(res, 401, { ...view, error: 'Wrong username or password.' });
      wrong = wrong.filter(w => w !== attempt && w.who !== who);
      const until = now() + DAYS * 86400000;
      return res.set({ 'Set-Cookie': cookie(`${until}.${sign(until)}`, DAYS * 86400), 'Cache-Control': 'no-store' }).redirect(303, view.next);
    } catch (err) {
      return next(err);
    }
  });
  app.post('/api/logout', (_req, res) => res.set('Set-Cookie', cookie('', 0)).redirect(303, '/login'));

  app.use((req, res, next) => {
    if (OPEN.test(req.path) || signedIn(req)) return next();
    res.set('Cache-Control', 'no-store');
    if (req.method === 'GET' && !req.path.startsWith('/api/') && /text\/html/.test(req.get('accept') || '')) return res.redirect(302, `/login?next=${encodeURIComponent(safeNext(req.originalUrl))}`);
    return res.status(401).json({ error: 'Your login has ended. Reload the page to log in again.' });
  });
}

module.exports = { mountLogin, savePassword, readLogin, safeNext };
