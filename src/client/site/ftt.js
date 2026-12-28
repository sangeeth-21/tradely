/* FTT: the next 5-minute Bitcoin prediction, live candles with the bot's trade on them, and a log of every trade. */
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
    <header><h1>Bitcoin, 5 minutes</h1><nav aria-label="Choose a site"><a href="/">Tradely</a><a href="/FTT" aria-current="page">FTT</a></nav></header>
    <div id="notice" role="status"></div>
    <section id="now"><div class="say"><strong id="title" aria-live="polite">Loading…</strong><p id="hint"></p></div>
      <dl><div><dt id="buyT">Next buy time</dt><dd id="buy">–</dd></div><div><dt>End time</dt><dd id="end">–</dd></div><div><dt id="countT">Decides in</dt><dd id="count">–</dd></div></dl></section>
    <section class="live"><div class="head"><p><b id="price">–</b> <span id="clock"></span></p><button type="button" class="quiet" id="sound"></button></div><div id="chart" role="img" aria-label="Bitcoin 1-minute candles with the bot's trades"></div></section>
    <section><div class="head"><h2>Bot trades</h2><div id="score"></div></div><div id="rows"></div><button type="button" class="quiet" id="more" hidden>Show older</button></section>
    <section class="claude"><button type="button" class="quiet" id="ask">Ask Claude</button><div id="answer"></div></section>
    <details><summary>How it works</summary><div id="proof"></div></details>`;

  /** What to do right now. */
  function read(t) {
    const g = data.call && data.call.due > t ? data.call : null;
    const start = Math.floor(t / 60000) * 60000;
    if (g) {
      const left20 = Math.ceil((g.at + data.enter_ms - t) / 1000);
      const by = data.price ? (data.price - g.entry) * g.dir : null;
      const live = by === null ? '' : ` Now ${by > 0 ? 'winning' : by < 0 ? 'losing' : 'level'} by ${price(Math.abs(by))}.`;
      return { g, open: left20 > 0, dir: g.dir, title: left20 > 0 ? `Buy ${word(g.dir)} now` : `${word(g.dir)} trade running`, buy: g.at, end: g.due, count: g.due - t,
        hint: left20 > 0 ? `${left20} seconds left to buy. ${g.confidence}% confidence.` : `Bot bought at ${price(g.entry)}.${live}` };
    }
    const next = start + 60000;
    const w = { dir: 0, title: 'Wait', buy: next, end: next + data.length_ms, count: next - t, hint: 'Checking the last minute…' };
    const lv = data.levels;
    if (!lv || !data.price || data.minute !== start) return w; // the prices below must belong to this minute
    const d = data.price < lv.up ? 1 : data.price > lv.down ? -1 : 0;
    if (d) return { ...w, dir: d, ready: true, title: `Get ready: ${word(d)}`, hint: `Buy ${word(d)} comes if Bitcoin stays ${d > 0 ? 'under' : 'over'} ${price(d > 0 ? lv.up : lv.down)}.` };
    return { ...w, levels: lv, hint: `Up if it falls under ${price(lv.up)}. Down if it rises over ${price(lv.down)}.` };
  }

  const set = (id, v) => { if ($(id).textContent !== v) $(id).textContent = v; };
  function draw() {
    if (!data) return;
    const t = Date.now() + skew;
    const r = read(t);
    $('now').className = `${cls(r.dir)} ${r.open ? 'open' : r.g ? 'running' : r.ready ? 'ready' : ''}`;
    put($('title'), `${r.dir ? icon(r.dir) : ''}${r.title}`);
    set('hint', r.hint);
    set('buyT', r.g ? 'Buy time' : 'Next buy time');
    set('buy', clock(r.buy));
    set('end', clock(r.end));
    set('countT', r.g ? 'Ends in' : 'Decides in');
    set('count', left(r.count));
    set('price', price(data.price));
    set('clock', `at ${clock(t)} India time`);
    drawChart(r);
    const a = data.claude;
    const END = { WIN: ' It was right.', LOSS: ' It was wrong.' };
    put($('answer'), a ? `<p><b>${clock(a.at)}: ${word(a.dir)}${a.dir ? `, ${a.confidence}%, ends ${clock(a.due)}` : ''}.</b> ${esc(a.reason)}${END[a.result] || ''}</p>` : '');
    $('ask').disabled = data.asking;
    set('ask', data.asking ? 'Claude is reading…' : 'Ask Claude');
    const fresh = r.open ? r.g.id : 0;
    if (rung !== null && fresh && fresh !== rung) ring();
    if (fresh || rung === null) rung = fresh;
  }

  // ---- candles, the bot's trades and the prices that start the next one
  const IST = 19800; // the chart prints UTC, so times are moved to India's
  const C = { 1: '#0A7D45', '-1': '#CF1230' };
  let ui = null;
  function drawChart(r) {
    if (!data.candles.length) return;
    if (!ui) {
      const LC = window.LightweightCharts;
      const chart = LC.createChart($('chart'), {
        autoSize: true, handleScroll: false, handleScale: false, layout: { background: { type: 'solid', color: '#FFFFFF' }, textColor: '#6B6259', fontFamily: '"Inter Tight", system-ui, sans-serif' },
        grid: { vertLines: { visible: false }, horzLines: { color: '#F3EEE7' } }, rightPriceScale: { borderVisible: false, scaleMargins: { top: 0.1, bottom: 0.1 } }, timeScale: { borderColor: '#ECE5DC', timeVisible: true, secondsVisible: false, rightOffset: 4 },
      });
      const series = chart.addCandlestickSeries({ borderVisible: false, upColor: C[1], wickUpColor: C[1], downColor: C[-1], wickDownColor: C[-1], priceLineColor: '#A84B00',
        autoscaleInfoProvider: base => { // keep the lines in view, but not one so far away that it would flatten the candles
          const b = base();
          if (!b) return b;
          const { minValue: low, maxValue: high } = b.priceRange;
          const near = (ui?.lines || []).map(l => l.price).filter(v => v > low - (high - low) / 2 && v < high + (high - low) / 2);
          b.priceRange = { minValue: Math.min(low, ...near), maxValue: Math.max(high, ...near) };
          return b;
        } });
      ui = { chart, series, lines: [], drawn: [], key: '' };
      chart.timeScale().subscribeSizeChange(() => chart.timeScale().fitContent());
    }
    const want = r.g ? [{ price: r.g.entry, color: C[r.g.dir], title: `Bought ${word(r.g.dir)}` }] : data.levels ? [{ price: data.levels.up, color: C[1], title: 'Up under' }, { price: data.levels.down, color: C[-1], title: 'Down over' }] : [];
    const first = data.candles[0][0];
    const marks = rows.filter(g => g.at / 1000 >= first).reverse().map(g => ({ time: g.at / 1000 + IST, position: g.dir > 0 ? 'belowBar' : 'aboveBar', shape: g.dir > 0 ? 'arrowUp' : 'arrowDown', color: C[g.dir], text: { WIN: '✓', LOSS: '✗' }[g.result] || (g.result ? '' : word(g.dir)) }));
    const key = JSON.stringify([want, marks, data.candles]);
    if (key === ui.key) return;
    ui.key = key;
    ui.lines = want;
    ui.series.setData(data.candles.map(([t, open, high, low, close]) => ({ time: t + IST, open, high, low, close })));
    ui.series.setMarkers(marks);
    ui.drawn.forEach(l => ui.series.removePriceLine(l));
    ui.drawn = want.map(l => ui.series.createPriceLine({ ...l, lineWidth: 2, lineStyle: r.g ? 0 : 2, axisLabelVisible: true }));
    if (ui.first !== first) ui.chart.timeScale().fitContent();
    ui.first = first;
  }

  // ---- the log
  const RES = { WIN: ['Right', 'up'], LOSS: ['Wrong', 'down'], TIE: ['Same price', ''], VOID: ['No price', ''] };
  function drawLog(l) {
    const say = s => (s.right === null ? 'none yet' : `${s.won} of ${s.won + s.lost} right (${s.right}%)`);
    put($('score'), `<span>Today <b>${say(l.today)}</b></span><span>All <b>${say(l.all)}</b></span>`);
    put($('rows'), rows.length ? `<div class="row top"><span>Date</span><span>Trade</span><span>Buy time</span><span>End time</span><span>Entry</span><span>Exit</span><span>Result</span></div>${rows.map(g => {
      const [text, tone] = g.result ? RES[g.result] || RES.VOID : ['Running', ''];
      return `<div class="row"><span class="d">${date(g.at)}</span><span class="p ${cls(g.dir)}">${icon(g.dir)}<b>${word(g.dir)}</b></span><span class="b" data-d="${date(g.at)}">${clock(g.at)}</span><span class="e">${clock(g.due)}</span><span class="n">${price(g.entry)}</span><span class="x">${price(g.exit)}</span><b class="r ${tone}">${text}</b></div>`;
    }).join('')}` : '<p class="soft">No trade yet. The first one appears here by itself.</p>');
    $('more').hidden = !more;
    const T = l.test;
    const day = iso => window.OB.day(iso);
    put($('proof'), `<ul>
      <li>At the start of every minute, the page checks whether Bitcoin has just moved far more than usual. Such moves often turn back a little, so the bot trades the opposite way for 5 minutes, one trade at a time.</li>
      <li>Buy within 20 seconds. The trade ends by itself, so there is nothing to sell. The bot uses no money.</li>
      <li><b>${T.right}% confidence</b> is how often this was right from ${day(T.half)} to ${day(T.to)}, in ${T.guesses.toLocaleString('en-IN')} trades, about ${Math.round(T.guesses / ((Date.parse(T.to) - Date.parse(T.half)) / 86400000))} a day. You need ${T.break_even}% to break even at an 85% payout, and 55.6% at 80%.</li>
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
