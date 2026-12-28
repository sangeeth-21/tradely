/* FTT: the next 5-minute prediction for Bitcoin or Ethereum, what every bot says, live candles with the trades on them, and a log of every trade. */
(function () {
  'use strict';
  const { esc, api, page } = window.OB;
  const $ = id => document.getElementById(id);
  const put = (el, html) => { if (el.shown !== html) el.innerHTML = el.shown = html; };
  const store = { get(k) { try { return localStorage.getItem(k); } catch { return null; } }, set(k, v) { try { localStorage.setItem(k, v); } catch { /* private window */ } } };
  const PATH = { 1: '<path d="M12 20V5M5 12l7-7 7 7"/>', '-1': '<path d="M12 4v15M5 12l7 7 7-7"/>', 0: '<path d="M12 7v5l3 2"/><circle cx="12" cy="12" r="9"/>' };
  const icon = d => `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${PATH[d]}</svg>`;
  const word = d => ({ 1: 'Up', '-1': 'Down', 0: 'No guess' })[d];
  const cls = d => ({ 1: 'rise', '-1': 'fall', 0: '' })[d];
  const price = v => (v === null || v === undefined ? '—' : `$${Number(v).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`);
  const zone = { timeZone: 'Asia/Kolkata', hour12: false };
  const clock = ms => new Date(ms).toLocaleTimeString('en-IN', { ...zone, hour: '2-digit', minute: '2-digit', second: '2-digit' });
  const date = ms => new Date(ms).toLocaleDateString('en-IN', { timeZone: 'Asia/Kolkata', day: 'numeric', month: 'short' });
  const left = ms => { const s = Math.max(0, Math.ceil(ms / 1000)); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`; };
  let data = null;
  let skew = 0; // server clock minus this device's clock
  let sound = store.get('fttSound') === '1';
  const rung = {}; // the newest signal already seen, for each coin
  let coin = location.search.includes('coin=ETH') || store.get('fttCoin') === 'ETH' ? 'ETH' : 'BTC';
  let rows = []; // this coin's signals
  let more = false;
  let bot = ''; // whose trades the log shows: '' is the signals
  let botRows = [];
  let botMore = false;
  let logKey = '';

  const VIEWS = {
    trade: ['Trade', '<path d="M4 19h16M7 15V9m5 6V5m5 10v-4"/>'], trades: ['All trades', '<path d="M7 20V6m0 0L3.500 9.500M7 6l3.500 3.500M17 4v14m0 0l-3.500-3.500M17 18l3.500-3.500"/>', 'Trades'],
    bots: ['Bots', '<rect x="5" y="8" width="14" height="11" rx="3"/><path d="M12 8V4M9 13v1.500M15 13v1.500"/>'], claude: ['Ask Claude', '<path d="M4 5h16v11H10l-5 4v-4H4z"/>', 'Claude'], help: ['Help', '<circle cx="12" cy="12" r="9"/><path d="M9.500 9.500a2.500 2.500 0 1 1 3.500 2.300c-.7.4-1 .8-1 1.700M12 17v.1"/>'],
  };
  const line = d => `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${d}</svg>`;
  page.innerHTML = `
    <aside class="menu"><div class="brand"><img src="/static/site/ftt.svg" width="30" height="30" alt=""><b>FTT Signals</b></div>
      <nav aria-label="FTT menu"><span class="group">Signals</span>${Object.entries(VIEWS).map(([v, [t, d, short]]) => `<a href="#/${v}" id="to-${v}">${line(d)}<span>${t}</span><span class="short">${short || t}</span></a>`).join('')}<span class="group">Other site</span><a class="other" href="/">${line('<path d="M7 7h13l-4-4M17 17H4l4 4"/>')}<span>Tradely</span></a></nav>
      <p>Practice only. No money and no link to a trading platform.</p></aside>
    <div class="body">
    <nav class="switch-site" aria-label="Choose a site"><a href="/">Tradely</a><a href="/FTT" aria-current="page">FTT Signals</a></nav>
    <header class="head"><div><h1 id="where">Signals</h1><p class="soft" id="date"></p></div><button type="button" class="btn" id="sound"></button></header>
    <p class="live" id="live">Connecting…</p>
    <div id="notice" role="status"></div>
    <div class="coins" id="coins" role="group" aria-label="Choose a coin">${['BTC', 'ETH'].map(c => `<button type="button" id="coin-${c}" data-coin="${c}"><span class="mark ${c}" aria-hidden="true">${c === 'BTC' ? '₿' : 'Ξ'}</span><span><b>${c === 'BTC' ? 'Bitcoin' : 'Ethereum'}</b><small id="now-${c}">Loading…</small></span><b id="price-${c}">–</b></button>`).join('')}</div>
    <div class="pane" id="trade">
      <section class="today" id="score" aria-label="Today"></section>
      <div class="hero-grid">
        <section class="hero" id="now" aria-label="Prediction"><p class="title" id="title" aria-live="polite">Loading…</p><p class="count" id="count" role="timer" aria-live="off">-:--</p><p class="sub"><span id="countT"></span><b id="hint"></b></p>
          <div class="dial" id="dial"><div id="arrow">${icon(0)}</div></div><p class="rate" id="rate"></p></section>
        <div class="col">
          <section class="card glow"><header><h2 id="which">Next trade</h2><span class="tag">Practice</span></header>
            <div class="times"><div><small id="buyT">Buy time</small><b id="buy">–</b></div><div><small>End time</small><b id="end">–</b></div></div>
            <div class="zone" role="img" aria-label="How close the leading bot is to a trade"><i></i><i></i><i></i><u id="here" style="left:50%"></u></div><div class="scale"><span>Buy Down</span><b id="push"></b><span>Buy Up</span></div>
            <p class="soft" id="rule"></p></section>
          <section class="card"><header><h2 id="coinT">Price</h2><span class="soft">Binance</span></header><p class="sum"><b id="price">–</b><span id="change"></span></p><div class="cells"><div><small>High, 1 hour</small><b id="high">–</b></div><div><small>Low, 1 hour</small><b id="low">–</b></div><div><small>Bought at</small><b id="entry">–</b></div></div></section>
        </div>
      </div>
      <section class="card"><header><h2>What every bot says now</h2><a class="link" href="#/bots">How they did</a></header><p class="soft" id="mood"></p><div class="crew" id="crew"></div></section>
      <section class="card chart"><header><h2>Live candles, 1 minute</h2></header><div id="chart" role="img" aria-label="1-minute candles with the signals"></div></section>
      <section class="card"><header><h2>Latest signals</h2><a class="link" href="#/trades">All trades</a></header><div class="fills" id="lately"><p class="empty">Loading…</p></div></section>
    </div>
    <section class="pane card" id="trades"><label class="pick">Trades of<select id="who"><option value="">The signals</option></select></label><div class="fills" id="rows"><p class="empty">Loading…</p></div><button type="button" class="btn" id="more" hidden>Show older</button></section>
    <section class="pane card" id="bots"><p class="empty">Loading…</p></section>
    <section class="pane card" id="claude"><p class="soft">Claude reads the candles and every bot, then gives its own view of this coin. It does not change the bots' trades.</p><div id="answer"></div><button type="button" class="btn main" id="ask">Ask Claude</button></section>
    <div class="pane two" id="help"><section class="card"><header><h2>How to use it</h2></header><ol class="steps">
        <li><b>Watching</b><span>Every bot decides at the start of each minute. The page names the one closest to a trade.</span></li>
        <li><b>Buy Up or Buy Down</b><span>You have 20 seconds to follow it.</span></li>
        <li><b>End time</b><span>The trade ends by itself after 5 minutes. There is nothing to sell.</span></li>
        <li><b>One signal for each coin</b><span>The best tested bot with a trade gives it. No new signal starts on that coin until the running one ends.</span></li></ol></section>
      <section class="card"><header><h2>Before you trust it</h2></header><ul class="facts" id="facts"></ul></section></div>
    </div>`;

  /** What to do right now on a coin. */
  function read(t, me) {
    const g = me.call && me.call.due > t ? me.call : null;
    const start = Math.floor(t / 60000) * 60000;
    if (g) {
      const s = Math.ceil((g.at + data.enter_ms - t) / 1000);
      const by = me.price ? (me.price - g.entry) * g.dir : null;
      return { g, open: s > 0, dir: g.dir, title: `Buy ${word(g.dir)} now`, ...(s > 0 ? {} : { title: `${word(g.dir)} is running` }), buy: g.at, end: g.due, count: g.due - t, part: (t - g.at) / data.length_ms,
        hint: s > 0 ? `${s} seconds left to buy` : `Bought at ${price(g.entry)}${by === null ? '' : `, ${by > 0 ? 'winning' : by < 0 ? 'losing' : 'level'} by ${price(Math.abs(by))}`}` };
    }
    const next = start + 60000;
    const p = me.pulls ? me.pulls[me.lead] : null;
    const ready = p !== null && Math.abs(p) >= 1;
    return { p, dir: ready ? Math.sign(p) : 0, ready, title: ready ? `Get ready: ${word(Math.sign(p))}` : 'Watching', buy: next, end: next + data.length_ms, count: next - t, part: (t - start) / 60000,
      hint: p === null ? 'Checking the last minute…' : ready ? `Buy ${word(Math.sign(p))} comes if this holds to the end of the minute` : `${botName(me.lead)} is closest: ${far(p)}` };
  }
  const botName = k => data.bots.find(b => b.key === k)?.name || '';
  const far = p => (Math.abs(p) < 0.05 ? 'no side yet' : `${Math.round(Math.abs(p) * 100)}% of the way to ${word(Math.sign(p))}`);
  const spot = p => Math.max(2, Math.min(98, 50 + 30 * p)); // on a meter whose outer fifths are trades

  /** Every bot: its own running trade, or how close it is to one. */
  function drawCrew(t, me) {
    const says = b => (b.call && b.call.due > t ? b.call.dir : me.pulls && Math.abs(me.pulls[b.key]) >= 1 ? Math.sign(me.pulls[b.key]) : 0);
    const count = d => data.bots.filter(b => says(b) === d).length;
    set('mood', `${count(1)} of ${data.bots.length} bots say Up, ${count(-1)} say Down, ${count(0)} are watching.`);
    put($('crew'), data.bots.map(b => {
      const d = says(b);
      const p = me.pulls?.[b.key] ?? 0;
      const on = b.call && b.call.due > t;
      return `<div class="bot ${cls(d)}"><span class="face">${icon(d)}</span><span class="what"><b>${b.name}</b>${b.leads ? '<em>Gives signals</em>' : ''}<small>${on ? `${word(d)} is running, ${left(b.call.due - t)} left` : d ? `${word(d)} if this holds` : me.pulls ? (Math.abs(p) < 0.05 ? 'No side yet' : far(p)) : 'Checking…'}</small></span><span class="zone small" aria-hidden="true"><i></i><i></i><i></i><u style="left:${spot(p)}%"></u></span></div>`;
    }).join(''));
  }

  const set = (id, v) => { if ($(id).textContent !== v) $(id).textContent = v; };
  function draw() {
    if (!data) return;
    const t = Date.now() + skew;
    const me = data.coins.find(c => c.coin === coin);
    if (data.coin !== coin) return; // the other coin was just chosen
    const r = read(t, me);
    for (const c of data.coins) {
      const q = read(t, c);
      set(`price-${c.coin}`, price(c.price));
      set(`now-${c.coin}`, q.g ? (q.open ? q.title : `${word(q.dir)}, ${left(q.count)} left`) : q.title);
      $(`now-${c.coin}`).className = cls(q.dir);
      const fresh = q.open ? q.g.id : 0;
      if (rung[c.coin] !== undefined && fresh && fresh !== rung[c.coin]) ring();
      if (fresh || rung[c.coin] === undefined) rung[c.coin] = fresh;
    }
    $('now').className = `hero ${cls(r.dir)} ${r.open ? 'open' : ''}`;
    put($('arrow'), icon(r.dir));
    $('dial').style.setProperty('--done', Math.max(0, Math.min(1, r.part)));
    set('title', r.title);
    set('count', left(r.count));
    set('countT', r.g ? 'until it ends' : 'until the next decision');
    set('hint', r.hint);
    set('rate', r.dir ? `${r.g?.confidence || me.rate}% confidence` : 'No trade yet');
    set('which', r.g ? 'This trade' : 'Next trade');
    set('rule', r.g ? `${r.g.bot ? `Given by ${botName(r.g.bot)}. ` : ''}The next ${me.name} signal can start after it ends.` : `This is ${me.lead ? botName(me.lead) : 'the leading bot'}. It buys when the marker is inside a coloured end as the minute ends.`);
    set('buyT', r.g ? 'Buy time' : 'Next buy time');
    set('buy', clock(r.buy));
    set('end', clock(r.end));
    const p = me.pulls ? me.pulls[me.lead] : 0;
    $('here').style.left = `${spot(p)}%`;
    set('push', !me.pulls ? '' : Math.abs(p) >= 1 ? `${word(Math.sign(p))} now` : Math.abs(p) < 0.05 ? 'No side yet' : far(p));
    set('coinT', `${me.name} price`);
    set('price', price(me.price));
    const hour = data.candles.slice(-60);
    if (hour.length && me.price) {
      const by = me.price - hour[0][1];
      put($('change'), `<b class="${by > 0 ? 'win' : by < 0 ? 'loss' : ''}">${by < 0 ? '−' : '+'}${price(Math.abs(by))}</b> in the last hour`);
      set('high', price(Math.max(...hour.map(c => c[2]))));
      set('low', price(Math.min(...hour.map(c => c[3]))));
    }
    set('entry', r.g ? price(r.g.entry) : '–');
    $('live').classList.toggle('ok', Boolean(me.price));
    set('live', me.price ? `Live · ${clock(t)}` : `Waiting for prices · ${clock(t)}`);
    set('date', new Date(t).toLocaleDateString('en-IN', { timeZone: 'Asia/Kolkata', weekday: 'long', day: 'numeric', month: 'long' }));
    if (where === 'trade') { drawCrew(t, me); drawChart(r); }
    if (where === 'bots') drawRules(me);
    const a = data.claude;
    const END = { WIN: ' It was right.', LOSS: ' It was wrong.' };
    put($('answer'), a ? `<p class="answer"><b>${clock(a.at)}: ${word(a.dir)}${a.dir ? `, ${a.confidence}% confidence, ends ${clock(a.due)}` : ''}.</b> ${esc(a.reason)}${END[a.result] || ''}</p>` : '');
    $('ask').disabled = data.asking;
    set('ask', data.asking ? 'Claude is reading…' : `Ask Claude about ${me.name}`);
  }

  // ---- menu
  let where = 'trade';
  function go() {
    const v = location.hash.slice(2);
    where = VIEWS[v] ? v : 'trade';
    document.querySelectorAll('.pane').forEach(x => { x.hidden = x.id !== where; });
    for (const k of Object.keys(VIEWS)) $(`to-${k}`).toggleAttribute('aria-current', k === where);
    set('where', where === 'trade' ? `${coin === 'BTC' ? 'Bitcoin' : 'Ethereum'} signals` : VIEWS[where][0]);
    $('coins').hidden = where === 'help';
    for (const c of ['BTC', 'ETH']) $(`coin-${c}`).setAttribute('aria-pressed', String(c === coin));
    draw();
  }
  addEventListener('hashchange', () => { go(); scrollTo(0, 0); });
  $('coins').addEventListener('click', e => {
    const to = e.target.closest('button')?.dataset.coin;
    if (!to || to === coin) return;
    coin = to;
    store.set('fttCoin', coin);
    [rows, more, botRows, botMore, logKey] = [[], false, [], false, ''];
    for (const id of ['lately', 'rows', 'bots', 'crew']) put($(id), '<p class="empty">Loading…</p>');
    put($('answer'), '');
    if (ui) ui.first = null;
    go();
    reading = false; // do not wait for an answer about the other coin
    second().then(draw);
  });

  // ---- candles and the bot's trades on them
  const IST = 19800; // the chart prints UTC, so times are moved to India's
  const C = { 1: '#17996B', '-1': '#E11D48' };
  let ui = null;
  function drawChart(r) {
    if (!data.candles.length) return;
    if (!ui) {
      const LC = window.LightweightCharts;
      const chart = LC.createChart($('chart'), {
        autoSize: true, handleScroll: false, handleScale: false, layout: { background: { type: 'solid', color: '#FFFFFF' }, textColor: '#646E80', fontFamily: 'Figtree, system-ui, sans-serif' },
        grid: { vertLines: { visible: false }, horzLines: { color: '#EEF0F3' } }, rightPriceScale: { borderVisible: false, scaleMargins: { top: 0.1, bottom: 0.1 } }, timeScale: { borderColor: '#E1E5EB', timeVisible: true, secondsVisible: false, rightOffset: 4 },
      });
      const series = chart.addCandlestickSeries({ borderVisible: false, upColor: C[1], wickUpColor: C[1], downColor: C[-1], wickDownColor: C[-1], priceLineColor: '#0B0D12',
        autoscaleInfoProvider: base => { // keep the price of the running trade in view
          const b = base();
          for (const l of (b && ui?.lines) || []) b.priceRange = { minValue: Math.min(b.priceRange.minValue, l.price), maxValue: Math.max(b.priceRange.maxValue, l.price) };
          return b;
        } });
      ui = { chart, series, lines: [], drawn: [], key: '' };
      chart.timeScale().subscribeSizeChange(() => chart.timeScale().fitContent());
    }
    const want = r.g ? [{ price: r.g.entry, color: C[r.g.dir], title: `Bought ${word(r.g.dir)}` }] : [];
    const candles = data.candles.slice(innerWidth > 760 ? -90 : -45);
    const first = candles[0][0];
    const marks = rows.filter(g => g.at / 1000 >= first).reverse().map(g => ({ time: g.at / 1000 + IST, position: g.dir > 0 ? 'belowBar' : 'aboveBar', shape: g.dir > 0 ? 'arrowUp' : 'arrowDown', color: C[g.dir], text: { WIN: '✓', LOSS: '✗' }[g.result] || (g.result ? '' : word(g.dir)) }));
    const key = JSON.stringify([want, marks, candles]);
    if (key === ui.key) return;
    ui.key = key;
    ui.lines = want;
    ui.series.setData(candles.map(([t, open, high, low, close]) => ({ time: t + IST, open, high, low, close })));
    ui.series.setMarkers(marks);
    ui.drawn.forEach(l => ui.series.removePriceLine(l));
    ui.drawn = want.map(l => ui.series.createPriceLine({ ...l, lineWidth: 2, lineStyle: 0, axisLabelVisible: true }));
    if (ui.first !== first) ui.chart.timeScale().fitContent();
    ui.first = first;
  }

  // ---- the log
  const RES = { WIN: ['✓ Right', 'win'], LOSS: ['✗ Wrong', 'loss'], TIE: ['Same price', ''], VOID: ['No price', ''] };
  function drawLog(l) {
    const none = '<div class="empty">No trade yet. The first one appears here by itself.</div>';
    const d = l.today;
    const n = d.won + d.lost;
    const box = (c, k, v, note) => `<div class="${c}"><span>${k}</span><b>${v}</b><small>${note}</small></div>`;
    put($('score'), box(n ? (d.right >= l.test.break_even ? 'net good' : 'net poor') : 'net', 'Today’s hit rate', n ? `${d.right}%` : '–', `${l.test.break_even}% needed to break even`) + box('', 'Signals today', n, 'finished') + box('', 'Right', `<span class="win">${d.won}</span>`, 'today') + box('', 'Wrong', `<span class="${d.lost ? 'loss' : ''}">${d.lost}</span>`, 'today') + box('', 'All days', l.all.right === null ? '–' : `${l.all.right}%`, `${l.all.won} of ${l.all.won + l.all.lost} right`));
    const names = bot ? {} : Object.fromEntries(l.bots.map(b => [b.key, b.name]));
    const item = g => {
      const [text, tone] = g.result ? RES[g.result] || RES.VOID : ['Running', ''];
      return `<div class="fill"><span class="pill ${cls(g.dir)}">${icon(g.dir)}${word(g.dir)}</span><span><b>${clock(g.at)} to ${clock(g.due)}</b><small>${date(g.at)}${names[g.bot] ? `, ${names[g.bot]}` : ''}</small></span><span><b>${price(g.entry)}</b><small>${g.exit ? `ended at ${price(g.exit)}` : 'bought'}</small></span><b class="${tone}">${text}</b></div>`;
    };
    put($('lately'), rows.slice(0, 5).map(item).join('') || none);
    put($('rows'), (bot ? botRows : rows).map(item).join('') || none);
    $('more').hidden = !(bot ? botMore : more);
    if ($('who').length === 1) $('who').insertAdjacentHTML('beforeend', l.bots.map(b => `<option value="${b.key}">${esc(b.name)}</option>`).join(''));
    test = l.test;
    crew = l.bots;
    const day = iso => window.OB.day(iso);
    put($('facts'), `<li><b>${test.team.right}% confidence</b> is how often these signals were right from ${day(test.from)} to ${day(test.to)}: ${test.team.guesses.toLocaleString('en-IN')} past trades on prices no bot had learned from.</li>
      <li>Only bots that were right at least 55% of the time in the months before that may give signals. The others trade on paper so you can compare them.</li>
      <li>You need <b>${test.break_even}%</b> to break even at an 85% payout, and 55.6% at 80%. The lead is small, and losing runs are normal.</li>
      <li>Bitcoin and Ethereum mostly move together. Two signals the same way are close to one bet, not two.</li>
      <li>Prices are Binance’s. Binomo uses its own, so the same trade can end differently there.</li>
      <li>This page is not connected to Binomo, and RBI lists it as unauthorised.</li>`);
  }
  let test = null;
  let crew = [];
  /** All bots: how each did on the same unseen months, how it does live, and what it says now. */
  function drawRules(me) {
    if (!test) return;
    const live = a => (a.right === null ? 'no trade yet' : `${a.right}% (${a.won} of ${a.won + a.lost})`);
    const row = b => {
      const p = me.pulls?.[b.key];
      const now = Math.abs(p) >= 1 ? Math.sign(p) : 0;
      return `<div><span><b>${esc(b.name)}</b> ${b.test.leads ? '<em>Gives signals</em>' : ''}${now ? ` <span class="${cls(now)}">says ${word(now)} now</span>` : ''}</span><b>${b.test.right}%</b><div class="track"><i class="${b.test.right >= test.break_even ? 'best' : ''}" style="width:${(b.test.right - 40) * 5}%"></i><u style="left:${(test.break_even - 40) * 5}%"></u></div><p>${esc(b.how)} About ${Math.round(b.test.a_day)} trades a day. <b>Live so far: ${live(b.all)}</b></p></div>`;
    };
    put($('bots'), `<header><h2>${me.name}: how often each bot was right</h2></header><p class="soft">The number is the past test, on months no bot had learned from. The line marks the ${test.break_even}% needed to break even. A coin flip is right about 50% of the time.</p><div class="rules">${[...crew].sort((a, b) => b.test.right - a.test.right).map(row).join('')}</div>`);
  }
  const older = (list, had) => [...list, ...had.filter(g => list.length && g.id < list.at(-1).id)];
  async function loadLog() {
    const [c, b] = [coin, bot];
    const [l, own] = await Promise.all([api(`/api/ftt/log?coin=${c}`), b ? api(`/api/ftt/log?coin=${c}&bot=${b}`) : null]);
    if (c !== coin || b !== bot) return;
    if (rows.length <= l.list.length) more = l.more;
    rows = older(l.list, rows);
    if (own) {
      if (botRows.length <= own.list.length) botMore = own.more;
      botRows = older(own.list, botRows);
    }
    last = l;
    drawLog(l);
  }
  let last = null;

  // ---- loading
  let reading = false;
  async function second() {
    if (document.hidden || reading) return;
    reading = true;
    const c = coin;
    try {
      const sent = Date.now();
      const got = await api(`/api/ftt/now?coin=${c}`);
      if (c !== coin) return;
      data = got;
      skew = data.now - (sent + Date.now()) / 2;
      const me = data.coins.find(x => x.coin === c);
      put($('notice'), me.error && !me.price ? `<p class="warn">No live price: ${esc(me.error)}. Trying again by itself.</p>` : '');
      if (String(data.rev) !== logKey) { await loadLog(); if (c === coin) logKey = String(data.rev); }
    } catch (err) {
      put($('notice'), `<p class="warn">Cannot reach the site: ${esc(err.message)}</p>`);
    }
    reading = false;
  }
  setInterval(() => { second(); draw(); }, 1000);
  document.addEventListener('visibilitychange', second);
  go();
  loadLog().catch(() => {}); // both at once, so the trades do not wait for the price
  second().then(draw);

  let audio;
  function ring() {
    if (!sound) return;
    audio ||= new (window.AudioContext || window.webkitAudioContext)();
    audio.resume?.();
    [587, 880].forEach((hz, i) => {
      const at = audio.currentTime + i * 0.18;
      const o = audio.createOscillator();
      const v = audio.createGain();
      o.frequency.value = hz;
      v.gain.setValueAtTime(0.15, at);
      v.gain.exponentialRampToValueAtTime(0.001, at + 0.16);
      o.connect(v).connect(audio.destination);
      o.start(at);
      o.stop(at + 0.17);
    });
  }
  const label = () => { $('sound').textContent = sound ? 'Sound on' : 'Sound off'; $('sound').setAttribute('aria-pressed', String(sound)); };
  label();
  $('sound').addEventListener('click', () => { sound = !sound; store.set('fttSound', sound ? '1' : '0'); label(); ring(); });
  $('more').addEventListener('click', async () => {
    try {
      const l = await api(`/api/ftt/log?coin=${coin}&bot=${bot}&before=${(bot ? botRows : rows).at(-1).id}`);
      if (bot) [botRows, botMore] = [[...botRows, ...l.list], l.more];
      else [rows, more] = [[...rows, ...l.list], l.more];
      drawLog(l);
    } catch (err) {
      put($('notice'), `<p class="warn">${esc(err.message)}</p>`);
    }
  });
  $('who').addEventListener('change', () => {
    bot = $('who').value;
    [botRows, botMore] = [[], false];
    if (bot) put($('rows'), '<p class="empty">Loading…</p>');
    else drawLog(last);
    loadLog().catch(err => put($('notice'), `<p class="warn">${esc(err.message)}</p>`));
  });
  $('ask').addEventListener('click', async () => {
    $('ask').disabled = true;
    set('ask', 'Claude is reading…');
    try {
      data = await api('/api/ftt/claude', 'POST', { coin });
    } catch (err) {
      put($('notice'), `<p class="warn">${esc(err.message)}</p>`);
    }
    draw();
  });
})();
