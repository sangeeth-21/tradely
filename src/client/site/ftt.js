/* FTT: 5-minute predictions for BTC and ETH, when to buy, when it ends, and a log of every one. */
(function () {
  'use strict';
  const { esc, api, page } = window.OB;
  const $ = id => document.getElementById(id);
  const put = (el, html) => { if (el.shown !== html) el.innerHTML = el.shown = html; };
  const store = { get(k) { try { return localStorage.getItem(k); } catch { return null; } }, set(k, v) { try { localStorage.setItem(k, v); } catch { /* private window */ } } };
  const PATH = { 1: '<path d="M12 20V5M5 12l7-7 7 7"/>', '-1': '<path d="M12 4v15M5 12l7 7 7-7"/>' };
  const icon = d => `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${PATH[d]}</svg>`;
  const word = d => ({ 1: 'Up', '-1': 'Down', 0: 'No guess' })[d];
  const cls = d => ({ 1: 'up', '-1': 'down', 0: '' })[d];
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

  page.innerHTML = `
    <header><h1>FTT Signals</h1><nav aria-label="Choose a site"><a href="/">Tradely</a><a href="/FTT" aria-current="page">FTT</a></nav></header>
    <div class="line"><p>5-minute predictions</p><time id="clock"></time><button type="button" id="sound" aria-pressed="${sound}"></button></div>
    <div id="notice" role="status"></div>
    <div class="cards" id="cards"><p class="soft">Loading prices…</p></div>
    <section class="log"><div class="head"><h2>Trade log</h2><div id="score"></div></div><div id="rows"></div><button type="button" class="quiet" id="more" hidden>Show older</button></section>
    <details><summary>How it works and how often it is right</summary><div id="proof"></div></details>`;

  /** What one coin says right now. */
  function read(c, t) {
    const g = c.call && c.call.due > t ? c.call : null;
    const start = Math.floor(t / 60000) * 60000;
    const next = start + 60000;
    if (g) {
      const open = t < g.at + data.enter_ms;
      return { g, open, dir: g.dir, strong: g.tier === 'strong', rate: g.confidence ?? c.confidence, title: `Buy ${word(g.dir)}${open ? ' now' : ''}`, buy: g.at, end: g.due, count: g.due - t, part: (t - g.at) / data.length_ms,
        hint: open ? `${Math.ceil((g.at + data.enter_ms - t) / 1000)} seconds left to buy` : 'Running. Too late to join' };
    }
    const w = { dir: 0, title: 'Wait', buy: next, end: next + data.length_ms, count: next - t, part: (t - start) / 60000, hint: 'Checking the last minute…' };
    const lv = c.levels;
    if (!lv || !c.price || c.minute !== start) return w; // the prices below must belong to this minute
    const d = c.price < lv.up ? 1 : c.price > lv.down ? -1 : 0;
    if (d) return { ...w, dir: d, ready: true, title: `Get ready: ${word(d)}`, hint: `Comes if ${c.symbol} stays ${d > 0 ? 'under' : 'over'} ${price(d > 0 ? lv.up : lv.down)}` };
    const up = c.price - lv.up < lv.down - c.price;
    return { ...w, near: up ? 1 : -1, hint: `Next likely: ${up ? 'Up' : 'Down'}, if ${c.symbol} ${up ? `falls under ${price(lv.up)}` : `rises over ${price(lv.down)}`}` };
  }

  function draw() {
    if (!data) return;
    const t = Date.now() + skew;
    $('clock').textContent = `${clock(t)} India time`;
    if (!$('cards').querySelector('article')) $('cards').innerHTML = data.coins.map(c => `<article id="${c.symbol}"><div class="coin"><h2>${c.name}</h2><b data-v="price"></b></div><div class="say" aria-live="polite"></div><p class="hint" data-v="hint"></p><dl><div><dt data-v="buyT"></dt><dd data-v="buy"></dd></div><div><dt>End time</dt><dd data-v="end"></dd></div><div><dt data-v="countT"></dt><dd data-v="count"></dd></div></dl><div class="bar"><i></i></div><div class="claude"></div></article>`).join('');
    for (const c of data.coins) {
      const el = $(c.symbol);
      const r = read(c, t);
      const set = (k, v) => { const x = el.querySelector(`[data-v="${k}"]`); if (x.textContent !== v) x.textContent = v; };
      el.className = `${cls(r.dir)} ${r.g ? (r.strong ? 'strong' : 'normal') : r.ready ? 'ready' : ''} ${r.open ? 'open' : ''}`;
      put(el.querySelector('.say'), `${r.dir ? `<span>${icon(r.dir)}</span>` : ''}<strong>${r.title}</strong>${r.g ? `<em>${r.strong ? 'Strong' : 'Normal'}, ${r.rate}% confidence</em>` : ''}`);
      set('price', price(c.price));
      set('hint', r.hint);
      set('buyT', r.g ? 'Buy time' : 'Next buy time');
      set('buy', clock(r.buy));
      set('end', clock(r.end));
      set('countT', r.g ? 'Ends in' : 'Decides in');
      set('count', left(r.count));
      el.querySelector('.bar i').style.width = `${Math.max(0, Math.min(100, r.part * 100))}%`;
      const a = c.claude;
      const END = { WIN: ' It was right.', LOSS: ' It was wrong.' };
      put(el.querySelector('.claude'), `${a ? `<p><b>Claude at ${clock(a.at)}: ${word(a.dir)}${a.dir ? `, ${a.confidence}%, ends ${clock(a.due)}` : ''}.</b> ${esc(a.reason)}${END[a.result] || ''}</p>` : ''}<button type="button" class="quiet" data-ask="${c.symbol}" ${c.asking ? 'disabled' : ''}>${c.asking ? 'Claude is reading…' : 'Ask Claude'}</button>`);
    }
    const fresh = data.coins.map(c => c.call).filter(g => g && t < g.at + data.enter_ms).map(g => g.id).sort().join();
    if (rung !== null && fresh && fresh !== rung) ring();
    if (fresh || rung === null) rung = fresh;
  }

  // ---- the log
  const RES = { WIN: ['Right', 'up'], LOSS: ['Wrong', 'down'], TIE: ['Same price', ''], VOID: ['No price', ''] };
  function drawLog(l) {
    const say = s => (s.right === null ? 'none yet' : `${s.won} of ${s.won + s.lost} right (${s.right}%)`);
    put($('score'), `<span>Today <b>${say(l.today)}</b></span><span>All <b>${say(l.all)}</b></span><span>Strong <b>${say(l.strong)}</b></span>`);
    put($('rows'), rows.length ? `<div class="row top"><span>Date</span><span>Prediction</span><span>Buy time</span><span>End time</span><span>Entry</span><span>Exit</span><span>Result</span></div>${rows.map(g => {
      const [text, tone] = g.result ? RES[g.result] || RES.VOID : ['Running', ''];
      return `<div class="row"><span class="d">${date(g.at)}</span><span class="p ${cls(g.dir)}">${icon(g.dir)}<b>${g.symbol} ${word(g.dir)}</b>${g.tier === 'strong' ? '<em>Strong</em>' : ''}</span><span class="b" data-d="${date(g.at)}">${clock(g.at)}</span><span class="e">${clock(g.due)}</span><span class="n">${price(g.entry)}</span><span class="x">${price(g.exit)}</span><b class="r ${tone}">${text}</b></div>`;
    }).join('')}` : '<p class="soft">No prediction yet. The first one appears here by itself.</p>');
    $('more').hidden = !more;
    const T = l.test;
    const day = iso => window.OB.day(iso);
    put($('proof'), `<ul>
      <li>At the start of every minute, the page checks whether BTC or ETH has just moved unusually fast. Such moves often turn back a little, so it predicts the opposite direction for the next 5 minutes.</li>
      <li><b>Buy</b> within 20 seconds of the buy time. The trade ends by itself at the end time, so there is nothing to sell.</li>
      <li><b>Confidence is measured, not promised.</b> It is how often that kind of prediction was right from ${day(T.half)} to ${day(T.to)}:</li></ul>
      <table>${T.signal.map(r => `<tr><td>${r.tier === 'strong' ? 'Strong, both coins' : `Normal, ${r.coin}`}</td><td><b>${r.right}%</b></td><td>${r.guesses.toLocaleString('en-IN')} trades</td></tr>`).join('')}</table>
      <ul><li>You need <b>${T.break_even}%</b> to break even at an 85% payout, and 55.6% at 80%. Only strong predictions are clearly above that.</li>
      <li>We tested 768 stricter versions to reach 80%. None got past 70% in both halves of the year.</li>
      <li>Prices are Binance’s. Binomo uses its own, so the same trade can end differently there. This page is not connected to it, and RBI lists it as unauthorised.</li></ul>`);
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
      put($('notice'), data.error && data.coins.some(c => !c.price) ? `<p class="warn">No live price: ${esc(data.error)}. Trying again by itself.</p>` : '');
      const key = `${data.last.n}|${data.last.done}`;
      if (key !== logKey) { await loadLog(); logKey = key; }
    } catch (err) {
      put($('notice'), `<p class="warn">Cannot reach the site: ${esc(err.message)}</p>`);
    }
    reading = false;
  }
  setInterval(() => { second(); draw(); }, 1000);
  document.addEventListener('visibilitychange', second);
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
  $('cards').addEventListener('click', async ev => {
    const b = ev.target.closest('[data-ask]');
    if (!b) return;
    b.disabled = true;
    b.textContent = 'Claude is reading…';
    try {
      data = await api('/api/ftt/claude', 'POST', { symbol: b.dataset.ask });
    } catch (err) {
      put($('notice'), `<p class="warn">${esc(err.message)}</p>`);
      document.querySelectorAll('.claude').forEach(x => { x.shown = null; });
    }
    draw();
  });
})();
