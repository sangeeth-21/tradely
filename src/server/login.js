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
const OPEN = /^\/(login|api\/login|api\/health|vendor\/fonts\.css|vendor\/fonts\/.*|favicon\.svg|favicon\.ico|apple-touch-icon\.png|manifest\.webmanifest|app-(192|512)\.png|ftt\.webmanifest|ftt-(180|192|512)\.png)$/;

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

// the only script the login page may run: the policy below names it by its hash
const EYE = `eye.onclick=function(){var p=document.getElementById('password'),on=p.type==='password';p.type=on?'text':'password';this.setAttribute('aria-pressed',on);p.focus()}`;
const EYE_HASH = `'sha256-${sha(EYE).toString('base64')}'`;

const page = ({ next, error = '', user = '' }) => `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1, user-scalable=no">
<meta name="robots" content="noindex">
<title>Sign in · Tradely</title>
<link rel="icon" href="/favicon.svg" type="image/svg+xml">
<link rel="apple-touch-icon" href="/apple-touch-icon.png">
<link rel="manifest" href="/manifest.webmanifest">
<meta name="mobile-web-app-capable" content="yes">
<meta name="apple-mobile-web-app-capable" content="yes">
<meta name="apple-mobile-web-app-title" content="Tradely">
<meta name="apple-mobile-web-app-status-bar-style" content="default">
<meta name="theme-color" content="#EEF0F3">
<link rel="stylesheet" href="/vendor/fonts.css?v=2">
<style>
:root { touch-action: pan-x pan-y; }
*{box-sizing:border-box}
body{margin:0;min-height:100dvh;display:grid;place-items:center;padding:32px 14px;background:radial-gradient(circle at 12% 6%,#fff 0 90px,transparent 91px),radial-gradient(circle at 12% 6%,#E7EBF0 0 170px,transparent 171px),linear-gradient(180deg,#F6F7F9,#fff);color:#0B0D12;font:500 16px/1.5 Figtree,-apple-system,"Segoe UI",sans-serif}
main{width:100%;max-width:430px;text-align:center}
.mark{width:64px;height:64px;filter:drop-shadow(0 10px 18px rgba(240,140,0,.3))}
h1{margin:20px 0 10px;font-size:35px;font-weight:500;line-height:1.18;letter-spacing:-.02em}
.sub{margin:0 auto 30px;max-width:300px;color:#5B6474}
form{position:relative;padding:20px 6px 6px;border:1px solid #D9DEE5;border-radius:32px;background:#EFF1F4;text-align:left}
form::before{content:"";position:absolute;top:-2px;left:50%;width:120px;height:4px;transform:translateX(-50%);border-radius:0 0 5px 5px;background:#2BB9DC;box-shadow:0 8px 20px 3px rgba(43,185,220,.5)}
h2{margin:0 18px 16px;font-size:18px;font-weight:600}
.field{display:flex;align-items:center;gap:12px;height:62px;margin:0 0 6px;padding:0 8px 0 20px;border:1px solid #DDE2E9;border-radius:24px;background:#fff}
.field:focus-within{outline:2px solid #5B4DD6;outline-offset:-1px}
.field svg{flex:none;width:24px;height:24px}
.field input{flex:1;min-width:0;height:36px;padding:0 0 0 14px;border:0;border-left:1px solid #DDE2E9;outline:0;background:transparent;color:inherit;font:500 16px Figtree,sans-serif}
.field input::placeholder{color:#697386}
.eye{flex:none;width:44px;height:44px;display:grid;place-items:center;border:0;border-radius:15px;background:#EFF1F4;color:#3E4757;cursor:pointer}
.go{width:100%;height:60px;border:1px solid #F08C00;border-radius:99px;background:linear-gradient(180deg,#FFA51F,#FF9500);color:#1B1200;font:700 17px Figtree,sans-serif;cursor:pointer}
.go:hover{filter:brightness(1.04)}
button:focus-visible{outline:3px solid #5B4DD6;outline-offset:2px}
.error{margin:0 12px 12px;padding:10px 14px;border-radius:16px;background:#FDE8EC;color:#A3122F;font-size:14px}
.note{margin:22px 4px 0;font-size:14px;color:#5B6474}
</style>
</head>
<body>
<main>
<img class="mark" src="/favicon.svg" alt="Tradely">
<h1>Sign In To Your Account</h1>
<p class="sub">Your market pages and AI Trader in one place</p>
<form method="post" action="/api/login">
<h2>Login</h2>
${error ? `<p class="error" role="alert">${esc(error)}</p>` : ''}
<input type="hidden" name="next" value="${esc(next)}">
<div class="field"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.800" stroke-linecap="round" aria-hidden="true"><circle cx="12" cy="8" r="4"/><path d="M4.500 20c1-4 4-5.500 7.500-5.500s6.500 1.500 7.500 5.500"/></svg><input id="user" name="user" aria-label="Username" placeholder="Enter your username" autocomplete="username" autocapitalize="none" spellcheck="false" required value="${esc(user)}"${user ? '' : ' autofocus'}></div>
<div class="field"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.800" stroke-linecap="round" aria-hidden="true"><rect x="4.500" y="10" width="15" height="10.500" rx="3"/><path d="M8 10V7.500a4 4 0 018 0V10M12 14.500v1.500"/></svg><input id="password" name="password" type="password" aria-label="Password" placeholder="Enter your password" autocomplete="current-password" required${user ? ' autofocus' : ''}><button type="button" class="eye" id="eye" aria-label="Show password" aria-pressed="false"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.800" aria-hidden="true"><path d="M2.500 12S6 5.500 12 5.500 21.500 12 21.500 12 18 18.500 12 18.500 2.500 12 2.500 12z"/><circle cx="12" cy="12" r="3"/></svg></button></div>
<button type="submit" class="go">Sign In</button>
</form>
<p class="note">You stay signed in on this device for ${DAYS} days.</p>
<script>${EYE}</script>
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
    'Cache-Control': 'no-store', 'X-Frame-Options': 'DENY', 'Content-Security-Policy': `default-src 'none'; script-src ${EYE_HASH}; style-src 'self' 'unsafe-inline'; font-src 'self' data:; img-src 'self'; manifest-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'`,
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
