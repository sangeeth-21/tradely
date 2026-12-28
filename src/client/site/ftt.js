/* FTT: the next 5-minute Bitcoin prediction, live candles with the bot's trade on them, and a log of every trade. */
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
  let rung = null;
  let rows = [];
  let more = false;
  let logKey = '';

  const VIEWS = {
    trade: ['Trade', '<path d="M4 19h16M7 15V9m5 6V5m5 10v-4"/>'], trades: ['Bot trades', '<path d="M7 20V6m0 0L3.500 9.500M7 6l3.500 3.500M17 4v14m0 0l-3.500-3.500M17 18l3.500-3.500"/>'],
    strategies: ['Strategies', '<path d="M5 12l5 5L20 6"/>'], claude: ['Ask Claude', '<path d="M4 5h16v11H10l-5 4v-4H4z"/>'], help: ['Help', '<circle cx="12" cy="12" r="9"/><path d="M9.500 9.500a2.500 2.500 0 1 1 3.500 2.300c-.7.4-1 .8-1 1.700M12 17v.1"/>'],
  };
  const line = d => `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${d}</svg>`;
  page.innerHTML = `
    <aside class="menu" id="menu"><div class="brand"><span>${icon(1)}${icon(-1)}</span><h1>FTT Signals</h1></div>
      <nav aria-label="FTT menu">${Object.entries(VIEWS).map(([v, [t, d]]) => `<a href="#/${v}" id="to-${v}">${line(d)}${t}</a>`).join('')}<a class="other" href="/">${line('<path d="M7 7h13l-4-4M17 17H4l4 4"/>')}Switch to Tradely</a></nav><p>Practice only. No money and no link to a trading platform.</p></aside>
    <div class="shade" id="shade" hidden></div>
    <div class="body">
    <nav class="switch-site" aria-label="Choose a site"><a href="/">Tradely</a><a href="/FTT" aria-current="page">FTT Signals</a></nav>
    <header class="bar"><button type="button" class="burger" id="burger" aria-controls="menu" aria-expanded="false">${line('<path d="M4 7h16M4 12h16M4 17h16"/>')}<span>Menu</span></button><h2 id="where">Trade</h2>
      <b class="price" id="price">–</b><div><small>India time</small><b id="clock">–</b></div></header>
    <div id="notice" role="status"></div>
    <div class="pane" id="trade">
      <section class="call" id="now"><div class="top"><span class="arrow" id="arrow">${icon(0)}</span><div><small id="sub">Bitcoin, 5 minutes</small><b id="title" aria-live="polite">Loading…</b><span id="hint"></span></div></div>
        <div><div class="when"><div><small id="buyT">Next buy time</small><b id="buy">–</b></div><div><small id="countT">Decides in</small><b id="count">–</b></div><div><small>End time</small><b id="end">–</b></div></div><div class="prog"><i id="prog"></i></div></div>
        <div class="scales" id="meter"><div class="zone" role="img" aria-label="How close the bot is to a trade"><i></i><i></i><i></i><u id="here" style="left:50%"></u></div><div class="scale"><span>Buy Down</span><span id="push"></span><span>Buy Up</span></div></div></section>
      <div class="desk"><section class="chart card"><header><h2>Bitcoin, 1-minute candles</h2><button type="button" class="sound" id="sound"></button></header><div id="chart" role="img" aria-label="Bitcoin 1-minute candles with the bot's trades"></div></section>
        <section class="card"><header><h2>Bot trades</h2></header><div id="score"></div><div class="mini" id="lately"><p class="empty">Loading…</p></div><a class="link" href="#/trades">See all trades</a></section></div>
    </div>
    <section class="pane card" id="trades"><header><h2>Every bot trade</h2></header><div id="rows"><p class="empty">Loading…</p></div><button type="button" class="more" id="more" hidden>Show older</button></section>
    <section class="pane card" id="strategies"><p class="empty">Loading…</p></section>
    <section class="pane card" id="claude"><header><h2>Ask Claude</h2></header><p class="soft">Claude reads the candles and every strategy, then gives its own view. It does not change the bot's trades.</p><div id="answer"></div><button type="button" class="ask" id="ask">Ask Claude</button></section>
    <div class="pane two" id="help"><section class="card"><header><h2>How to use it</h2></header><ol class="steps">
        <li><b>Wait</b><span>The bot decides at the start of every minute. The marker shows how close it is to a trade.</span></li>
        <li><b>Buy Up or Buy Down</b><span>You have 20 seconds to follow it.</span></li>
        <li><b>End time</b><span>The trade ends by itself after 5 minutes. There is nothing to sell.</span></li>
        <li><b>One at a time</b><span>No new trade starts until the running one ends.</span></li></ol></section>
      <section class="card"><header><h2>Before you trust it</h2></header><ul class="facts" id="facts"></ul></section></div>
    </div>`;

  /** What to do right now. */
  function read(t) {
    const g = data.call && data.call.due > t ? data.call : null;
    const start = Math.floor(t / 60000) * 60000;
    if (g) {
      const s = Math.ceil((g.at + data.enter_ms - t) / 1000);
      const by = data.price ? (data.price - g.entry) * g.dir : null;
      return { g, open: s > 0, dir: g.dir, title: `Buy ${word(g.dir)} now`, ...(s > 0 ? {} : { title: `${word(g.dir)} is running` }), buy: g.at, end: g.due, count: g.due - t, part: (t - g.at) / data.length_ms,
        hint: s > 0 ? `${s} seconds left to buy` : `Bought at ${price(g.entry)}${by === null ? '' : `, ${by > 0 ? 'winning' : by < 0 ? 'losing' : 'level'} by ${price(Math.abs(by))}`}` };
    }
    const next = start + 60000;
    const p = data.push;
    const ready = p !== null && Math.abs(p) >= 1;
    return { dir: ready ? Math.sign(p) : 0, ready, title: ready ? `Get ready: ${word(Math.sign(p))}` : 'Wait', buy: next, end: next + data.length_ms, count: next - t, part: (t - start) / 60000,
      hint: p === null ? 'Checking the last minute…' : ready ? `Buy ${word(Math.sign(p))} comes if this holds to the end of the minute` : 'No good trade right now' };
  }

  const set = (id, v) => { if ($(id).textContent !== v) $(id).textContent = v; };
  function draw() {
    if (!data) return;
    const t = Date.now() + skew;
    const r = read(t);
    $('now').className = `call ${r.g ? cls(r.dir) : r.ready ? 'ready' : ''} ${r.open ? 'open' : ''}`;
    $('arrow').className = `arrow ${cls(r.dir)}`;
    put($('arrow'), icon(r.dir));
    set('sub', r.dir ? `Bitcoin, 5 minutes, ${r.g?.confidence || data.rate}% confidence` : 'Bitcoin, 5 minutes');
    set('title', r.title);
    set('hint', r.hint);
    set('buyT', r.g ? 'Buy time' : 'Next buy time');
    set('buy', clock(r.buy));
    set('end', clock(r.end));
    set('countT', r.g ? 'Ends in' : 'Decides in');
    set('count', left(r.count));
    $('prog').style.width = `${Math.max(0, Math.min(100, r.part * 100))}%`;
    const p = data.push ?? 0;
    $('here').style.left = `${Math.max(2, Math.min(98, 50 + 30 * p))}%`; // the outer fifths are trades
    set('push', data.push === null ? '' : Math.abs(p) < 0.1 ? 'No side leads' : Math.abs(p) >= 1 ? `${word(Math.sign(p))} now` : `${Math.round(Math.abs(p) * 100)}% of the way to ${word(Math.sign(p))}`);
    $('meter').hidden = Boolean(r.g);
    set('price', price(data.price));
    set('clock', clock(t));
    if (where === 'trade') drawChart(r);
    if (where === 'strategies') drawRules();
    const a = data.claude;
    const END = { WIN: ' It was right.', LOSS: ' It was wrong.' };
    put($('answer'), a ? `<p class="answer"><b>${clock(a.at)}: ${word(a.dir)}${a.dir ? `, ${a.confidence}% confidence, ends ${clock(a.due)}` : ''}.</b> ${esc(a.reason)}${END[a.result] || ''}</p>` : '');
    $('ask').disabled = data.asking;
    set('ask', data.asking ? 'Claude is reading…' : 'Ask Claude');
    const fresh = r.open ? r.g.id : 0;
    if (rung !== null && fresh && fresh !== rung) ring();
    if (fresh || rung === null) rung = fresh;
  }

  // ---- menu
  let where = 'trade';
  function menu(open) {
    $('menu').classList.toggle('out', open);
    $('shade').hidden = !open;
    $('burger').setAttribute('aria-expanded', String(open));
  }
  function go() {
    const v = location.hash.slice(2);
    where = VIEWS[v] ? v : 'trade';
    document.querySelectorAll('.pane').forEach(x => { x.hidden = x.id !== where; });
    for (const k of Object.keys(VIEWS)) $(`to-${k}`).toggleAttribute('aria-current', k === where);
    set('where', VIEWS[where][0]);
    menu(false);
    scrollTo(0, 0);
    draw();
  }
  addEventListener('hashchange', go);
  $('burger').addEventListener('click', () => menu(!$('menu').classList.contains('out')));
  $('shade').addEventListener('click', () => menu(false));
  $('menu').addEventListener('click', ev => { if (ev.target.closest('a')) menu(false); });
  addEventListener('keydown', ev => { if (ev.key === 'Escape') menu(false); });

  // ---- candles and the bot's trades on them
  const IST = 19800; // the chart prints UTC, so times are moved to India's
  const C = { 1: '#0A7D45', '-1': '#D3122A' };
  let ui = null;
  function drawChart(r) {
    if (!data.candles.length) return;
    if (!ui) {
      const LC = window.LightweightCharts;
      const chart = LC.createChart($('chart'), {
        autoSize: true, handleScroll: false, handleScale: false, layout: { background: { type: 'solid', color: '#FFFFFF' }, textColor: '#6F5D49', fontFamily: '"Inter Tight", system-ui, sans-serif' },
        grid: { vertLines: { visible: false }, horzLines: { color: '#F3E6D5' } }, rightPriceScale: { borderVisible: false, scaleMargins: { top: 0.1, bottom: 0.1 } }, timeScale: { borderColor: '#F3E6D5', timeVisible: true, secondsVisible: false, rightOffset: 4 },
      });
      const series = chart.addCandlestickSeries({ borderVisible: false, upColor: C[1], wickUpColor: C[1], downColor: C[-1], wickDownColor: C[-1], priceLineColor: '#261A0D',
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
    const say = x => (x.right === null ? 'None yet' : `${x.won} of ${x.won + x.lost}`);
    const res = g => { const [text, tone] = g.result ? RES[g.result] || RES.VOID : ['Running', '']; return `<b class="${tone}">${text}</b>`; };
    put($('score'), `<div class="stats"><div><small>Right today</small><b>${say(l.today)}</b></div><div><small>Right in all</small><b>${say(l.all)}</b></div><div><small>Hit rate</small><b>${l.all.right === null ? '–' : `${l.all.right}%`}</b></div></div>`);
    const none = '<div class="empty">No trade yet. The first one appears here by itself.</div>';
    put($('lately'), rows.slice(0, 6).map(g => `<div><span class="${cls(g.dir)}">${icon(g.dir)}</span><span><b>${word(g.dir)}</b> <small>${clock(g.at)}</small></span>${res(g)}</div>`).join('') || none);
    const cell = (h, v) => `<span role="cell" data-h="${h}">${v}</span>`;
    put($('rows'), rows.length ? `<div class="table" role="table" aria-label="Bot trades"><div class="hd" role="row">${['Date', 'Trade', 'Buy time', 'End time', 'Entry price', 'Exit price', 'Result'].map(h => `<span role="columnheader">${h}</span>`).join('')}</div>${rows.map(g => `<div role="row">${cell('Date', date(g.at))}${cell('Trade', `<b class="tag ${cls(g.dir)}">${icon(g.dir)}${word(g.dir)}</b>`)}${cell('Buy time', clock(g.at))}${cell('End time', clock(g.due))}${cell('Entry price', price(g.entry))}${cell('Exit price', price(g.exit))}${cell('Result', res(g))}</div>`).join('')}</div>` : none);
    $('more').hidden = !more;
    test = l.test;
    const day = iso => window.OB.day(iso);
    put($('facts'), `<li><b>${test.signal.right}% confidence</b> is how often the bot was right from ${day(test.from)} to ${day(test.to)}: ${test.signal.guesses.toLocaleString('en-IN')} past trades on prices it had not learned from.</li>
      <li>You need <b>${test.break_even}%</b> to break even at an 85% payout, and 55.6% at 80%. The lead is small, and losing runs are normal.</li>
      <li>Prices are Binance’s. Binomo uses its own, so the same trade can end differently there.</li>
      <li>This page is not connected to Binomo, and RBI lists it as unauthorised.</li>`);
  }
  let test = null;
  /** All strategies: how each did on the same unseen months, and what it says now. */
  function drawRules() {
    if (!test) return;
    const row = (name, how, r, now, best) => `<div><span><b>${name}</b>${now === undefined ? '' : ` <span class="${cls(now)}">${now ? `says ${word(now)} now` : ''}</span>`}</span><b>${r.right}%</b><div class="track"><i class="${best ? 'best' : ''}" style="width:${(r.right - 40) * 5}%"></i><u style="left:${(test.break_even - 40) * 5}%"></u></div><p>${how} ${r.guesses.toLocaleString('en-IN')} trades.</p></div>`;
    const list = test.rows.filter(r => test.rules[r.rule] && r.guesses > 100).sort((a, b) => b.right - a.right);
    put($('strategies'), `<header><h2>How often each strategy was right</h2></header><p class="soft">The line marks the ${test.break_even}% needed to break even. All were tested on the same months.</p><div class="rules">${row('The bot: all strategies combined', 'Weighs every strategy together and trades only when they add up to a clear lead.', test.signal, undefined, true)}${list.map(r => row(esc(test.rules[r.rule].name), esc(test.rules[r.rule].how), r, data.votes?.[r.rule])).join('')}${row('Coin flip', 'A random guess, for comparison.', test.rows.find(r => r.rule === 'coin'))}</div>`);
  }
  async function loadLog() {
    const l = await api('/api/ftt/log');
    const older = rows.filter(g => l.list.length && g.id < l.list.at(-1).id);
    if (!older.length) more = l.more;
    rows = [...l.list, ...older];
    drawLog(l);
  }

  // ---- loading
  let reading = false;
  async function second() {
    if (document.hidden || reading) return;
    reading = true;
    try {
      const sent = Date.now();
      data = await api('/api/ftt/now');
      skew = data.now - (sent + Date.now()) / 2;
      put($('notice'), data.error && !data.price ? `<p class="warn">No live price: ${esc(data.error)}. Trying again by itself.</p>` : '');
      const key = `${data.last.n}|${data.last.done}`;
      if (key !== logKey) { await loadLog(); logKey = key; }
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
      const l = await api(`/api/ftt/log?before=${rows.at(-1).id}`);
      rows = [...rows, ...l.list];
      more = l.more;
      drawLog(l);
    } catch (err) {
      put($('notice'), `<p class="warn">${esc(err.message)}</p>`);
    }
  });
  $('ask').addEventListener('click', async () => {
    $('ask').disabled = true;
    set('ask', 'Claude is reading…');
    try {
      data = await api('/api/ftt/claude', 'POST', {});
    } catch (err) {
      put($('notice'), `<p class="warn">${esc(err.message)}</p>`);
    }
    draw();
  });
})();
