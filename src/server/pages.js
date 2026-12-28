'use strict';

const ORDER_BLOCK_BODY = `
  <header class="obbar">
    <div><h1>Order Block</h1><span class="live" id="obLive" hidden>LIVE</span><span class="close" id="obClose" hidden></span></div>
    <div>
      <a class="btn small main" id="obLogin" href="/app/settings" hidden>Log in with Zerodha</a>
      <span class="pill" id="obMkt">NSE</span>
      <a class="me rail-av" href="/app/settings" aria-label="Zerodha account">Z</a>
    </div>
  </header>
  <div class="terminal">
    <iframe id="obFrame" src="/app/orderblock/terminal" title="Order Block terminal"></iframe>
    <div class="ob-wait" id="obWait" hidden>
      <div class="ob-wait-card">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true"><path d="M7 3v4m0 8v6m10-18v6m0 8v4"/><rect x="4.5" y="7" width="5" height="8" rx="1"/><rect x="14.5" y="9" width="5" height="8" rx="1"/></svg>
        <h2 id="obWaitTitle">Session starts at 09:15</h2>
        <p id="obWaitText"></p>
        <div class="ob-count num" id="obCount" role="timer"></div>
        <button type="button" class="btn small" id="obWaitSkip">View last session</button>
      </div>
    </div>
    <div class="ob-status" id="obStatus" role="status" hidden><span id="obStatusText"></span></div>
  </div>`;

const PAGES = [
  { paths: ['/', '/app', '/app/home'], title: 'Home', script: 'home.js', hero: true },
  { paths: ['/app/orderblock'], title: 'Order Block', script: 'orderblock.js', bodyClass: 'ob-page', body: ORDER_BLOCK_BODY },
  { paths: ['/app/board'], title: 'Board', script: 'board.js', radar: true },
  { paths: ['/app/mcx'], title: 'MCX', script: 'board.js', radar: true },
  { paths: ['/app/charts'], title: 'Charts', script: 'charts.js', radar: true, hero: true, vendor: '/vendor/lightweight-charts.js' },
  { paths: ['/app/xray'], title: 'X-Ray', script: 'xray.js', radar: true },
  { paths: ['/app/daytrader'], title: 'Day Trader', script: 'daytrader.js', radar: true },
  { paths: ['/app/trader'], title: 'AI Trader', script: 'trader.js', radar: true, hero: true },
  { paths: ['/app/skills'], title: 'Skills', script: 'skills.js', radar: true },
  { paths: ['/app/learning'], title: 'Learning', script: 'learning.js' },
  { paths: ['/app/community'], title: 'Community', script: 'notes.js' },
  { paths: ['/app/feedback'], title: 'Feedback', script: 'notes.js' },
];

// a site of its own: no menu, chat, alerts or market data from the pages above
const FTT_PAGE = `<!doctype html>
<html lang="en" data-theme="light">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1, user-scalable=no, viewport-fit=cover">
<meta name="color-scheme" content="light">
<title>FTT Signals</title>
<link rel="icon" href="/static/site/ftt.svg" type="image/svg+xml">
<meta name="mobile-web-app-capable" content="yes">
<meta name="apple-mobile-web-app-capable" content="yes">
<meta name="apple-mobile-web-app-title" content="FTT Signals">
<meta name="theme-color" content="#EEF0F3">
<link rel="stylesheet" href="/vendor/fonts.css?v=2">
<link rel="stylesheet" href="/theme-ob.css">
<link rel="stylesheet" href="/static/site/site.css">
<link rel="stylesheet" href="/static/site/radar.css">
<link rel="stylesheet" href="/static/site/ftt.css">
<script defer src="/static/site/common.js"></script>
<script defer src="/vendor/lightweight-charts.js"></script>
<script defer src="/static/site/ftt.js"></script>
</head>
<body class="site-page ftt-site"><main id="page" class="page"><noscript>This page needs JavaScript.</noscript></main></body>
</html>`;

// addresses people type or remember, sent on to the real page
const SHORT_PATHS = {
  '/home': '/',
  '/app/ftt': '/FTT',
  ...Object.fromEntries(['orderblock', 'board', 'mcx', 'charts', 'xray', 'daytrader', 'trader', 'skills', 'learning', 'community', 'feedback'].map(p => [`/${p}`, `/app/${p}`])),
};

const NOT_FOUND = {
  title: 'Page not found',
  body: '<div class="head"><div><h1>Page not found</h1><p class="muted">Nothing lives at this address. Pick a page from the menu, or go back to Home.</p></div></div><a class="btn main" href="/">Go to Home</a>',
};

function renderPage({ title, script = '', bodyClass = '', body = '', radar = false, hero = false, vendor = '' }) {
  return `<!doctype html>
<html lang="en" data-theme="light">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1, user-scalable=no, viewport-fit=cover">
<meta name="color-scheme" content="light">
<title>${title} · Tradely</title>
<script src="/splash.js"></script>
<link rel="icon" href="/favicon.svg" type="image/svg+xml">
<link rel="apple-touch-icon" href="/apple-touch-icon.png">
<link rel="manifest" href="/manifest.webmanifest">
<meta name="mobile-web-app-capable" content="yes">
<meta name="apple-mobile-web-app-capable" content="yes">
<meta name="apple-mobile-web-app-title" content="Tradely">
<meta name="apple-mobile-web-app-status-bar-style" content="default">
<meta name="theme-color" content="#EEF0F3">
<link rel="stylesheet" href="/vendor/fonts.css?v=2">
<link rel="stylesheet" href="/theme-ob.css">
<link rel="stylesheet" href="/static/site/site.css">
${radar ? '<link rel="stylesheet" href="/static/site/radar.css">\n' : ''}<link rel="stylesheet" href="/rail.css">
<link rel="stylesheet" href="/chat.css">
<script defer src="/market-hours.js"></script>
<script defer src="/nav-rail.js"></script>
<script defer src="/rail-alerts.js"></script>
<script defer src="/chat.js"></script>
<script defer src="/static/site/common.js"></script>
${vendor ? `<script defer src="${vendor}"></script>\n` : ''}${radar ? '<script defer src="/static/site/radar.js"></script>\n' : ''}${hero ? '<script defer src="/static/site/hero.js"></script>\n' : ''}${script ? `<script defer src="/static/site/${script}"></script>` : ''}
</head>
<body class="has-ob-rail site-page ${bodyClass}">
<main id="page" class="page" data-page="${title}"><noscript>This page needs JavaScript.</noscript>${body}</main>
</body>
</html>`;
}

module.exports = { PAGES, FTT_PAGE, SHORT_PATHS, NOT_FOUND, renderPage };
