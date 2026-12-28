/* FTT signals for BTC and ETH: when to buy up or down and when the trade ends. Practice only. */
(function () {
  'use strict';
  const { esc, api, page } = window.OB;
  const IST = 19800; // the axis shows Indian time
  const COINS = ['BTC', 'ETH'];
  const REPOS = [
    ['alexisselorm/binary_options_bot', '19 indicator strategies', 'Its RSI idea gives the signals here. Its trend and breakout ideas did worse than a coin flip.'],
    ['personal-coding/RNN-stocks-prediction', 'A model that learns from past candles', 'Its author could not reach a steady 53%. A small model of our own is tested below.'],
    ['razielapps/chfjpy_bot', 'RSI with a moving average', 'Its two conditions almost never happen together.'],
    ['gbharte/olymp-trade-ai-bot', '“AI” bot', 'It picks wins and losses at random. Nothing to use.'],
    ['hugoramos/iqoption-bot', 'Doubling the stake after a loss', 'It does not predict better, and a losing run empties the account. Left out.'],
    ['usmanch96/QxbrokerFutures', 'Claims a 90% win rate', 'There is no code to check. Left out.'],
  ];
  const store = { get(k, d) { try { return localStorage.getItem(k) ?? d; } catch { return d; } }, set(k, v) { try { localStorage.setItem(k, v); } catch { /* private window */ } } };
  let sym = store.get('fttCoin', 'BTC') === 'ETH' ? 'ETH' : 'BTC';
  let mins = ['1', '5', '15'].includes(store.get('fttMinutes', '5')) ? store.get('fttMinutes', '5') : '5';
  let sound = false;
  let view = null;
  let mine = null;
  let trades = null;
  let where = 'trade';
  let about = null;
  let asking = false;
  let skew = 0; // server clock minus this device's clock
  let rung = null;

  const buttons = list => list.map(([v, t]) => `<button type="button" value="${v}">${t}</button>`).join('');
  const PATH = { 1: '<path d="M12 20V5M5 12l7-7 7 7"/>', '-1': '<path d="M12 4v15M5 12l7 7 7-7"/>', 0: '<path d="M12 7v5l3 2"/><circle cx="12" cy="12" r="9"/>' };
  const icon = d => `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${PATH[d]}</svg>`;
  const word = d => ({ 1: 'Up', '-1': 'Down', 0: 'No guess' })[d];
  const cls = d => ({ 1: 'rise', '-1': 'fall', 0: '' })[d]; // Up is green, Down is red
  const price = v => (v === null || v === undefined ? '—' : `$${Number(v).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`);
  const clock = (ms, s = true) => new Date(ms).toLocaleTimeString('en-IN', { timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit', ...(s ? { second: '2-digit' } : {}), hour12: false });
  const date = ms => new Date(ms).toLocaleDateString('en-IN', { timeZone: 'Asia/Kolkata', day: 'numeric', month: 'short' });
  const pts = v => `${v > 0 ? '+' : v < 0 ? '−' : ''}${Math.abs(v).toLocaleString('en-IN', { maximumFractionDigits: 1 })}`;
  const left = ms => { const s = Math.max(0, Math.ceil(ms / 1000)); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`; };
  const now = () => Date.now() + skew;
  const length = m => `${m} minute${Number(m) === 1 ? '' : 's'}`;

  const VIEWS = {
    trade: ['Trade', '<path d="M4 19h16M7 15V9m5 6V5m5 10v-4"/>'], auto: ['AI trades', '<rect x="5" y="8" width="14" height="11" rx="3"/><path d="M12 8V4M9.500 13v1m5-1v1"/>'],
    times: ['Signals', '<path d="M7 20V6m0 0L3.500 9.500M7 6l3.500 3.500M17 4v14m0 0l-3.500-3.500M17 18l3.500-3.500"/>'], mine: ['My practice', '<circle cx="12" cy="8" r="4"/><path d="M5 20c1-4 4-5 7-5s6 1 7 5"/>'],
    claude: ['Ask Claude', '<path d="M4 5h16v11H10l-5 4v-4H4z"/>'], results: ['Test results', '<path d="M5 12l5 5L20 6"/>'], help: ['Help', '<circle cx="12" cy="12" r="9"/><path d="M9.500 9.500a2.500 2.500 0 1 1 3.500 2.300c-.7.4-1 .8-1 1.700M12 17v.1"/>'],
  };
  const line = d => `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${d}</svg>`;
  page.innerHTML = `
    <aside class="menu" id="menu"><div class="brand"><span>${icon(1)}${icon(-1)}</span><h1>FTT Signals</h1></div>
      <nav aria-label="FTT menu">${Object.entries(VIEWS).map(([v, [t, d]]) => `<a href="#/${v}" id="to-${v}">${line(d)}${t}</a>`).join('')}<a class="other" href="/">${line('<path d="M7 7h13l-4-4M17 17H4l4 4"/>')}Switch to Tradely</a></nav><p>Practice only. No money and no link to a trading platform.</p></aside>
    <div class="shade" id="shade" hidden></div>
    <div class="body">
    <nav class="switch-site" aria-label="Choose a site"><a href="/">Tradely</a><a href="/FTT" aria-current="page">FTT Signals</a></nav>
    <header class="bar"><button type="button" class="burger" id="burger" aria-controls="menu" aria-expanded="false">${line('<path d="M4 7h16M4 12h16M4 17h16"/>')}<span>Menu</span></button><h2 id="where">Trade</h2>
      <div class="coins" id="coins" role="group" aria-label="Coin">${COINS.map(c => `<button type="button" value="${c}"><b>${c}</b><span><span id="p${c}">—</span><small id="c${c}"></small></span></button>`).join('')}</div>
      <div class="points"><small>Today, India time</small><b id="clock">—</b></div></header>
    <div id="notice" role="status"></div>
    <div class="pane" id="trade">
      <section class="call" id="call" aria-live="polite"><p>Loading prices…</p></section>
      <div class="desk">
        <section class="chart card"><header><h2 id="title">—</h2><b id="now">—</b></header><div id="chart" role="img" aria-label="1-minute candlestick chart. Green candles rose, red candles fell."></div><p class="key"><i class="rise"></i>Up <i class="fall"></i>Down <span>Dashed lines: where the next signal would come</span></p></section>
        <aside class="side">
          <div class="set"><div class="seg" id="mins" role="group" aria-label="Trade length">${buttons([['1', '1 min'], ['5', '5 min'], ['15', '15 min']])}</div><button type="button" class="sound" id="sound" aria-pressed="false">Sound off</button></div>
          <div class="trade"><p id="stake"></p><button type="button" class="go rise" data-dir="1">${icon(1)} Up</button><button type="button" class="go fall" data-dir="-1">${icon(-1)} Down</button></div>
          <a class="strip" id="strip" href="#/auto"></a>
        </aside>
      </div>
    </div>
    <section class="pane card" id="auto"></section>
    <section class="pane card" id="times"></section>
    <section class="pane card" id="mine"></section>
    <section class="pane card" id="claude"></section>
    <div class="pane two" id="results"><section class="card" id="proof"></section><section class="card"><header><h2>Every rule tested</h2></header><div id="rules"></div></section></div>
    <div class="pane two" id="help">
      <section class="card"><header><h2>How to read a signal</h2></header><ol class="steps">
        <li><b>Wait</b><span>The page checks at the start of every minute. Most minutes have no signal.</span></li>
        <li><b>Buy time</b><span>When a signal comes, it shows Up or Down and 20 seconds to follow it.</span></li>
        <li><b>End time</b><span>The trade ends by itself then. There is nothing to sell: only the price at that moment counts.</span></li>
        <li><b>Result</b><span>At an 85% payout, right wins 85 for 100 and wrong loses all 100.</span></li></ol></section>
      <section class="card"><header><h2>Before you trust it</h2></header><ul class="warn">
        <li>This page is <b>not connected to Binomo</b> or Olymp Trade. RBI lists both as unauthorised.</li>
        <li>Prices are Binance’s. Another platform uses its own price, so the same trade can end differently there.</li>
        <li>You need <b>54.1%</b> right at an 85% payout, and <b>55.6%</b> at 80%. The signals are close to that line, so a lower payout or a slow click removes the gain.</li>
        <li>Even at 56% right, long losing runs are normal. Never raise the stake to win a loss back.</li></ul></section>
      <section class="card"><header><h2>What Claude has learned</h2></header><div id="skills"></div></section>
      <section class="card"><header><h2>GitHub projects studied</h2></header><div class="repos">${REPOS.map(([r, idea, found]) => `<a href="https://github.com/${r}" target="_blank" rel="noopener noreferrer"><b>${esc(r.split('/')[1])}</b><span>${esc(idea)}</span><small>${esc(found)}</small></a>`).join('')}</div><p class="note">Their ideas were written anew and tested here. None of their code runs on this site.</p></section>
    </div></div>`;
  const $ = id => document.getElementById(id);
  const put = (id, html) => { const x = $(id); if (x.shown !== html) x.innerHTML = x.shown = html; };
  let toastTimer;
  function toast(text) {
    let el = $('fttToast');
    if (!el) { el = document.createElement('div'); el.id = 'fttToast'; el.className = 'toast'; el.setAttribute('role', 'status'); document.body.append(el); }
    el.textContent = text;
    el.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { el.hidden = true; }, 5000);
  }

  // ---- chart
  let ui = null;
  const RED = '#D3122A';
  const GREEN = '#0A7D45';
  const LINE = '#F3E6D5';
  const tint = d => (d > 0 ? GREEN : RED);
  function drawChart() {
    if (!view.candles.length) return;
    if (!ui) {
      const chart = window.LightweightCharts.createChart($('chart'), {
        autoSize: true, layout: { background: { type: 'solid', color: '#ffffff' }, textColor: '#6F5D49', fontFamily: '"Inter Tight", system-ui, sans-serif' }, grid: { vertLines: { visible: false }, horzLines: { color: LINE } },
        timeScale: { timeVisible: true, secondsVisible: false, rightOffset: 6, borderColor: LINE }, rightPriceScale: { borderColor: LINE },
      });
      ui = { chart, lines: [], candles: chart.addCandlestickSeries({ upColor: GREEN, downColor: RED, borderVisible: false, wickUpColor: GREEN, wickDownColor: RED, priceLineColor: '#261A0D' }) };
    }
    ui.candles.setData(view.candles.map(([t, open, high, low, close]) => ({ time: t + IST, open, high, low, close })));
    if (ui.symbol !== view.symbol) ui.chart.timeScale().setVisibleLogicalRange({ from: view.candles.length - (innerWidth > 760 ? 90 : 48), to: view.candles.length + 5 });
    ui.symbol = view.symbol;
    ui.key = null;
    drawLines();
  }
  /** Where each signal was bought, and the start price of what is running now. */
  function drawLines() {
    if (!ui || !mine) return;
    const run = [...mine.signals.filter(g => !g.result).map(g => ({ ...g, title: `Signal ${word(g.dir)}` })), ...mine.open.filter(g => g.symbol === sym).map(g => ({ ...g, title: `You ${word(g.dir)}` }))];
    const next = view.guess?.levels;
    const key = `${run.map(g => g.title + g.id).join()}|${mine.signals[0]?.id}|${next?.up}`;
    if (ui.key === key) return;
    ui.key = key;
    ui.lines.forEach(l => ui.candles.removePriceLine(l));
    ui.lines = [
      ...run.map(g => ({ price: g.entry, title: g.title, color: tint(g.dir), lineWidth: 2, lineStyle: 0, axisLabelVisible: true })),
      ...(next ? [[next.up, 1], [next.down, -1]].map(([p, d]) => ({ price: p, title: '', color: tint(d), lineWidth: 1, lineStyle: 2, axisLabelVisible: true })) : []),
    ].map(l => ui.candles.createPriceLine(l));
    const first = view.candles[0]?.[0] ?? 0;
    ui.candles.setMarkers(mine.signals.filter(g => g.at / 1000 > first).reverse().map(g => ({ time: g.at / 1000 - 60 + IST, position: g.dir > 0 ? 'belowBar' : 'aboveBar', shape: g.dir > 0 ? 'arrowUp' : 'arrowDown', color: tint(g.dir) })));
  }
  function movePrice(p) {
    const c = view?.candles.at(-1);
    if (!c || !(p > 0)) return;
    const t = Math.floor(now() / 60000) * 60;
    const next = t > c[0] ? [t, c[4], Math.max(c[4], p), Math.min(c[4], p), p] : [c[0], c[1], Math.max(c[2], p), Math.min(c[3], p), p];
    if (t > c[0]) view.candles.push(next); else view.candles[view.candles.length - 1] = next;
    ui?.candles.update({ time: next[0] + IST, open: next[1], high: next[2], low: next[3], close: p });
  }

  // ---- the signal
  const tested = (coin, m) => about?.test.signal.find(r => r.coin === coin && r.minutes === Number(m));
  function drawCall() {
    if (!mine || !view) return;
    const t = now();
    const start = Math.floor(t / 60000) * 60000;
    const minute = start + 60000;
    const g = mine.signals.find(x => x.due > t);
    const open = g && t < g.at + mine.enter_ms;
    const lv = view.guess?.levels;
    const p = mine.prices[sym];
    const fresh = lv && p && (view.guess.t + 60) * 1000 === start; // the prices below belong to this minute
    const soon = g || !fresh ? 0 : p < lv.up ? 1 : p > lv.down ? -1 : 0; // the signal that would come if the minute ended now
    const test = tested(sym, mins);
    const dir = g?.dir || soon;
    const end = g ? g.due : minute + Number(mins) * 60000;
    const say = !view.guess ? 'Loading' : open ? `Buy ${word(dir)} now` : g ? `${word(dir)} is running` : soon ? `Get ready: ${word(dir)}` : 'Wait';
    $('call').className = `call ${g ? cls(g.dir) : soon ? 'ready' : ''} ${open ? 'open' : ''}`;
    put('call', `<div class="top"><span class="arrow ${cls(dir)}">${icon(dir)}</span><div><small>Prediction for ${sym}, ${length(mins)}</small><b>${say}</b><span id="hint" aria-live="off"></span></div></div>
      <div aria-live="off"><div class="when"><div><small>${g ? 'Buy time' : 'Next decision'}</small><b id="w1"></b></div><div><small>${g ? 'Ends in' : 'Decides in'}</small><b id="w2"></b></div><div><small>End time</small><b id="w3"></b></div></div><div class="prog"><i id="prog"></i></div></div>
      ${lv ? `<div class="scales" aria-live="off"><div class="zone" role="img" aria-label="Up signal under ${price(lv.up)}. Down signal over ${price(lv.down)}."><i></i><i></i><i></i><u id="here"><b id="hereP"></b></u></div><div class="scale"><span>Up signal<b>under ${price(lv.up)}</b></span><span>Down signal<b>over ${price(lv.down)}</b></span></div></div>` : ''}
      ${test ? `<p>In a year of past prices this signal was right <b>${test.right}%</b> of the time. ${test.right > about.break_even ? `Break-even is ${about.break_even}%, so the lead is thin.` : `That is <b>below</b> the ${about.break_even}% needed, so it lost.`}</p>` : ''}`);
    $('stake').textContent = `Practice: 100 points, ends ${length(mins)} after you press`;
    let hint = 'Checking the last minute…';
    if (open) hint = `${Math.ceil((g.at + mine.enter_ms - t) / 1000)} seconds left. It expects a ${dir > 0 ? 'higher' : 'lower'} price at ${clock(end)}`;
    else if (g) hint = `Too late to join. It needs a price ${dir > 0 ? 'over' : 'under'} ${price(g.entry)} at the end`;
    else if (soon) hint = `The signal comes if ${sym} is still ${dir > 0 ? `under ${price(lv.up)}` : `over ${price(lv.down)}`} at ${clock(minute)}`;
    else if (fresh) hint = p - lv.up < lv.down - p ? `Nearest: Up, if ${sym} falls ${price(p - lv.up)} more` : `Nearest: Down, if ${sym} rises ${price(lv.down - p)} more`;
    $('hint').textContent = hint;
    if (lv && p) $('here').style.left = `${Math.max(12, Math.min(88, 25 + (50 * (p - lv.up)) / (lv.down - lv.up)))}%`; // the middle half is the quiet zone
    if (lv) $('hereP').textContent = price(p);
    $('w1').textContent = clock(g ? g.at : minute);
    $('w2').textContent = left((g ? g.due : minute) - t);
    $('w3').textContent = clock(end);
    $('prog').style.width = `${Math.max(0, Math.min(100, (100 * (t - (g ? g.at : start))) / (g ? g.due - g.at : 60000)))}%`;
    document.querySelectorAll('.go').forEach(b => {
      b.classList.toggle('pick', Boolean(open) && Number(b.dataset.dir) === dir);
      b.classList.toggle('dim', Boolean(open) && Number(b.dataset.dir) !== dir);
    });
    for (const c of COINS) {
      const x = mine.calls[c];
      $(`c${c}`).textContent = !x || x.due <= t ? 'Wait' : t < x.at + mine.enter_ms ? `Buy ${word(x.dir)} now` : `${word(x.dir)}, ${left(x.due - t)} left`;
      $(`c${c}`).className = x && x.due > t ? cls(x.dir) : '';
    }
    if (open && rung !== g.id) {
      if (rung !== null || sound) ring(g.dir);
      rung = g.id;
    }
    rung ??= 0;
  }
  let audio;
  function ring(dir) {
    if (!sound) return;
    audio ||= new (window.AudioContext || window.webkitAudioContext)();
    audio.resume?.();
    [0, 0.18].forEach((at, i) => {
      const o = audio.createOscillator();
      const v = audio.createGain();
      o.frequency.value = dir > 0 === Boolean(i) ? 880 : 587;
      v.gain.setValueAtTime(0.15, audio.currentTime + at);
      v.gain.exponentialRampToValueAtTime(0.001, audio.currentTime + at + 0.16);
      o.connect(v).connect(audio.destination);
      o.start(audio.currentTime + at);
      o.stop(audio.currentTime + at + 0.17);
    });
  }

  const RES = { WIN: ['✓ Right', 'win'], LOSS: ['✗ Wrong', 'loss'], TIE: ['Same price', ''], VOID: ['No price', ''] };
  function drawTimes() {
    put('times', `<header><h2>Buy and end times</h2><span class="soft">${sym}, ${length(mins)}, India time</span></header>${mine.signals.length ? `<div class="rows">${mine.signals.map(g => {
      const [t, c] = g.result ? RES[g.result] || RES.VOID : ['Running', 'run'];
      return `<div><span class="dot ${cls(g.dir)}">${icon(g.dir)}</span><div><b>${word(g.dir)}</b><small>${price(g.entry)}${g.exit ? ` → ${price(g.exit)}` : ''}</small></div><div><small>Buy</small><b class="num">${clock(g.at, false)}</b><small>${date(g.at)}</small></div><div><small>End</small><b class="num">${clock(g.due, false)}</b></div><b class="out ${c}">${t}</b></div>`;
    }).join('')}</div>` : `<div class="empty">No signal yet for this choice. They come when a price has moved fast, usually several times a day.</div>`}`);
  }

  function drawMine() {
    const total = mine.won + mine.lost;
    put('mine', `<header><h2>Your practice</h2><b>${mine.points.toLocaleString('en-IN')} points</b></header>
      <div class="stats"><div><small>Right</small><b class="win">${mine.won}</b></div><div><small>Wrong</small><b class="loss">${mine.lost}</b></div><div><small>Hit rate</small><b>${total ? `${Math.round((1000 * mine.won) / total) / 10}%` : '—'}</b></div></div>
      ${mine.open.map(g => {
        const s = g.price === null ? 0 : Math.sign(g.price - g.entry) * g.dir;
        return `<div class="run ${s > 0 ? 'good' : s < 0 ? 'poor' : ''}"><span class="dot ${cls(g.dir)}">${icon(g.dir)}</span><div><b>${g.symbol}, ${g.minutes} min</b><small>from ${price(g.entry)}, now ${price(g.price)}</small></div><b class="num">${g.due > now() ? left(g.due - now()) : 'Ending…'}</b></div>`;
      }).join('')}
      ${mine.recent.length ? `<ul class="list">${mine.recent.map(g => { const [t, c] = RES[g.result] || RES.VOID; return `<li><span class="dot ${cls(g.dir)}">${icon(g.dir)}</span><div><b>${g.symbol}, ${g.minutes} min</b><small>${price(g.entry)} → ${price(g.exit)}</small></div><div class="res"><b class="${c}">${t}</b><small>${{ WIN: '+85', LOSS: '−100' }[g.result] || '0'} · ${clock(g.due, false)}</small></div></li>`; }).join('')}</ul>` : mine.open.length ? '' : '<div class="empty">No guesses yet. Press Up or Down to try one.</div>'}`);
  }

  /** The automatic practice trader: one line on the Trade page and the full list on its own. */
  function drawStrip() {
    const a = mine.auto;
    put('strip', `<b>AI trades</b><span class="${a.on ? 'win' : 'soft'}">${a.on ? 'On' : 'Off'}</span><span>Balance <b>${a.balance.toLocaleString('en-IN')}</b></span><span>Today <b class="${a.today > 0 ? 'win' : a.today < 0 ? 'loss' : ''}">${pts(a.today)}</b></span><span class="more">See all</span>`);
  }
  function drawAuto() {
    if (!trades) return;
    const a = trades;
    const total = a.won + a.lost;
    const pickOne = (name, list, value, unit) => `<div class="seg" role="group" aria-label="${unit}">${list.map(v => `<button type="button" data-auto="${name}" value="${v}" aria-pressed="${v === value}">${v}</button>`).join('')}</div>`;
    put('auto', `<header><h2>AI trades</h2><button type="button" class="switch" data-auto="on" role="switch" aria-checked="${a.on}">${a.on ? 'On' : 'Off'}</button></header>
      <p class="note first">Buys by itself when a signal comes, day and night, with practice points. It follows the tested rule; Claude is not asked for each trade.</p>
      <div class="stats four"><div><small>Balance</small><b>${a.balance.toLocaleString('en-IN')}</b></div><div><small>Today</small><b class="${a.today > 0 ? 'win' : a.today < 0 ? 'loss' : ''}">${pts(a.today)}</b></div><div><small>Right / wrong</small><b>${a.won} / ${a.lost}</b></div><div><small>Hit rate</small><b>${total ? `${Math.round((1000 * a.won) / total) / 10}%` : '—'}</b></div></div>
      <div class="opts"><label>Entry amount, points${pickOne('amount', a.amounts, a.amount, 'Entry amount')}</label><label>Trade length, minutes${pickOne('minutes', [1, 5, 15], a.minutes, 'Trade length')}</label></div>
      ${a.list.length ? `<div class="table" role="table" aria-label="AI trades"><div class="hd" role="row">${['Date', 'Trade', 'Buy time', 'Entry price', 'Amount', 'End time', 'Exit price', 'Result'].map(h => `<span role="columnheader">${h}</span>`).join('')}</div>${a.list.map(t => {
        const cell = (h, v) => `<span role="cell" data-h="${h}">${v}</span>`;
        const res = !t.result ? '<b class="soft">Running</b>' : t.result === 'WIN' ? `<b class="win">✓ ${pts(t.net)}</b>` : t.result === 'LOSS' ? `<b class="loss">✗ ${pts(t.net)}</b>` : `<b>${RES[t.result]?.[0] || ''}</b>`;
        return `<div role="row">${cell('Date', date(t.at))}${cell('Trade', `<b class="tag ${cls(t.dir)}">${icon(t.dir)}${t.symbol} ${word(t.dir)}</b>`)}${cell('Buy time', clock(t.at))}${cell('Entry price', price(t.entry))}${cell('Amount', t.amount)}${cell('End time', clock(t.due))}${cell('Exit price', price(t.exit))}${cell('Result', res)}</div>`;
      }).join('')}</div>` : `<div class="empty">${a.on ? 'Waiting for the next signal. The first trade will appear here.' : 'Switched off. Turn it on to follow the signals.'}</div>`}`);
  }
  let autoKey = '';
  async function loadAuto() {
    const a = mine.auto;
    const key = [a.n, a.won, a.lost, a.balance, a.on, a.amount, a.minutes].join();
    if (where !== 'auto' || key === autoKey) return;
    autoKey = key;
    trades = await api('/api/ftt/auto');
    drawAuto();
  }

  function drawClaude() {
    const c = view.claude;
    const END = { WIN: '<b class="win">✓ It was right.</b>', LOSS: '<b class="loss">✗ It was wrong.</b>', TIE: 'The price ended the same.', VOID: 'No price at the end.', PASS: '' };
    const rec = about?.live['claude|all'];
    const busy = asking || view.asking;
    put('claude', `<header><h2>Ask Claude</h2>${rec ? `<span class="soft">Right ${rec.right}% of ${rec.n}</span>` : ''}</header>
      ${c ? `<div class="said"><span class="dot ${cls(c.dir)}">${icon(c.dir)}</span><div><b>${word(c.dir)}${c.dir ? `, ${c.confidence}% sure` : ''}</b><small>${c.dir ? `Buy ${clock(c.at)}, ends ${clock(c.due)}` : `Asked at ${clock(c.at)}`}</small></div></div>
        <p>${esc(c.reason)}</p><p class="soft">What could make it wrong: ${esc(c.against)}</p>${c.result && END[c.result] ? `<p>${END[c.result]}</p>` : ''}` : `<p class="soft">Claude reads the last 30 candles, the signal and every rule, then says up, down or no guess. “No guess” is a normal answer.</p>`}
      <button type="button" class="ask" id="ask" ${busy ? 'disabled' : ''}>${busy ? 'Claude is reading…' : `Ask about ${sym}, ${mins} min`}</button>`);
  }

  function drawProof() {
    if (!about) return;
    const day = iso => window.OB.day(iso);
    put('proof', `<header><h2>Was the signal right?</h2></header><div class="proof"><span></span><small>Past year</small><small>Per ₹100 trade</small><small>Live here</small>${about.test.signal.map(r => {
      const l = about.live[`signal|${r.coin}|${r.minutes}`];
      return `<b>${r.coin} ${r.minutes} min</b><b class="${r.right > about.break_even ? 'win' : 'loss'}">${r.right}%</b><span class="num">${r.per100 > 0 ? '+' : '−'}₹${Math.abs(r.per100).toFixed(1)}</span><span>${l ? `${l.right}% of ${l.n}` : 'None yet'}</span>`;
    }).join('')}</div><p class="note">Break-even is ${about.break_even}% at an 85% payout. Tested on ${day(about.test.from)} to ${day(about.test.to)}, buying at the exact start of the minute on Binance prices. “Per ₹100 trade” is the average result on paper. Past results do not promise future ones.</p>`);
  }

  function drawRules() {
    if (!about) return;
    const names = { ...Object.fromEntries(Object.entries(about.rules).map(([k, r]) => [k, r.name])), together: 'All rules voting', coin: 'Coin flip' };
    const pos = v => Math.max(0, Math.min(100, (v - 44) * (100 / 12))); // 44% to 56%
    const rows = about.test.rows.filter(r => r.minutes === Number(mins)).sort((a, b) => (b.guesses > 100) - (a.guesses > 100) || b.right - a.right);
    put('rules', `<p class="note">BTC and ETH together, ${length(mins)}, last six months of the test. The dark line is break-even.</p><div class="rules">${rows.map(r => `<div title="${esc(about.rules[r.rule]?.how || '')}"><b>${esc(names[r.rule])}${r.rule === 'rsi' ? ' (the signal)' : ''}</b><span class="track"><i class="${r.right > about.break_even && r.guesses > 100 ? 'best' : ''}" style="width:${r.guesses > 100 ? pos(r.right) : 0}%"></i><u style="left:${pos(about.break_even)}%"></u></span><b class="num">${r.guesses > 100 ? `${r.right.toFixed(1)}%` : 'Almost never'}</b></div>`).join('')}</div>`);
    const title = { 'ftt-basics': 'What the trade is', 'ftt-rules': 'What each rule is worth', 'ftt-crypto-timing': 'When to buy and when it ends', 'ftt-honest-guess': 'How to give an honest guess' };
    put('skills', about.skills.map(s => `<div class="skill"><b>${esc(title[s.name] || s.name)}</b><span>${esc(s.description.split('. Use ')[0])}.</span></div>`).join(''));
  }

  // ---- loading
  async function load() {
    const want = sym + mins;
    const [v, a, m] = await Promise.all([api(`/api/ftt/view/${sym}?m=${mins}`), api('/api/ftt/about'), api(`/api/ftt/mine?s=${sym}&m=${mins}`)]);
    if (want !== sym + mins) return;
    [view, about] = [v, a];
    take(m);
    $('title').textContent = `${v.name}, 1-minute candles`;
    drawChart(); drawClaude(); drawProof(); drawRules();
  }
  function take(m) {
    mine = m;
    skew = m.now - Date.now();
    for (const c of COINS) $(`p${c}`).textContent = price(m.prices[c]);
    $('now').textContent = price(m.prices[sym]);
    put('notice', m.error && !m.prices[sym] ? `<div class="banner"><span><b>No live price.</b> ${esc(m.error)}. Trying again by itself.</span></div>` : '');
    $('clock').textContent = clock(m.now);
    drawStrip();
    loadAuto().catch(() => { autoKey = ''; });
    drawCall(); drawTimes(); drawMine(); drawLines();
  }
  const redraw = () => load().catch(err => toast(err.message));
  let reading = false;
  async function second() {
    if (document.hidden || reading) return;
    reading = true;
    try {
      if (!view) await load();
      else {
        const want = sym + mins;
        const m = await api(`/api/ftt/mine?s=${sym}&m=${mins}`);
        if (want === sym + mins && view.symbol === sym) {
          const last = view.bar;
          const ended = view.claude && !view.claude.result && view.claude.due < m.now - 3000;
          take(m);
          movePrice(m.prices[sym]);
          view.bar = m.bar;
          if ((last !== undefined && last !== m.bar) || !view.candles.length || ended) await load();
        }
      }
    } catch (err) {
      put('notice', `<div class="banner"><span><b>Cannot reach the site.</b> ${esc(err.message)}</span></div>`);
    }
    reading = false;
  }
  setInterval(second, 1000);
  document.addEventListener('visibilitychange', () => { if (!document.hidden && view) redraw(); });

  const press = () => {
    for (const [id, v] of [['coins', sym], ['mins', mins]]) $(id).querySelectorAll('button').forEach(b => b.setAttribute('aria-pressed', String(b.value === v)));
  };
  const pick = fn => ev => { const b = ev.target.closest('button'); if (b) { fn(b.value); rung = null; press(); redraw(); } };
  $('coins').addEventListener('click', pick(v => { sym = v; store.set('fttCoin', v); }));
  $('mins').addEventListener('click', pick(v => { mins = v; store.set('fttMinutes', v); }));
  $('sound').addEventListener('click', () => {
    sound = !sound;
    $('sound').setAttribute('aria-pressed', String(sound));
    $('sound').textContent = sound ? 'Sound on' : 'Sound off';
    if (sound) ring(1);
  });
  page.addEventListener('click', async ev => {
    const buy = ev.target.closest('[data-dir]');
    if (buy) {
      buy.disabled = true;
      try {
        take(await api('/api/ftt/guess', 'POST', { symbol: sym, minutes: Number(mins), dir: Number(buy.dataset.dir) }));
        toast(`Practice started: ${sym} ${word(buy.dataset.dir)}, ${length(mins)}.`);
      } catch (err) {
        toast(err.message);
      }
      buy.disabled = false;
    }
    if (ev.target.id === 'ask') {
      const want = sym + mins;
      asking = true;
      drawClaude();
      try {
        const v = await api('/api/ftt/claude', 'POST', { symbol: sym, minutes: Number(mins) });
        if (want === sym + mins) view.claude = v.claude;
      } catch (err) {
        toast(err.message);
      }
      asking = view.asking = false;
      drawClaude();
    }
  });
  $('auto').addEventListener('click', async ev => {
    const b = ev.target.closest('[data-auto]');
    if (!b || !trades) return;
    const next = { on: trades.on, amount: trades.amount, minutes: trades.minutes };
    if (b.dataset.auto === 'on') next.on = !next.on; else next[b.dataset.auto] = Number(b.value);
    try {
      trades = await api('/api/ftt/auto', 'POST', next);
      drawAuto();
    } catch (err) {
      toast(err.message);
    }
  });

  // ---- the menu: each entry is a page of its own, so that Back works
  function openMenu(on) {
    $('menu').classList.toggle('out', on);
    $('shade').hidden = !on;
    $('burger').setAttribute('aria-expanded', String(on));
  }
  function go() {
    const v = location.hash.slice(2); // “#/auto”: no element has that id, so the browser does not scroll to it
    where = VIEWS[v] ? v : 'trade';
    for (const id of Object.keys(VIEWS)) {
      $(id).hidden = id !== where;
      if (id === where) $(`to-${id}`).setAttribute('aria-current', 'page'); else $(`to-${id}`).removeAttribute('aria-current');
    }
    $('where').textContent = VIEWS[where][0];
    openMenu(false);
    scrollTo(0, 0);
    if (mine) loadAuto().catch(() => { autoKey = ''; });
  }
  addEventListener('hashchange', go);
  $('burger').addEventListener('click', () => openMenu(!$('menu').classList.contains('out')));
  $('shade').addEventListener('click', () => openMenu(false));
  $('menu').addEventListener('click', ev => { if (ev.target.closest('a')) openMenu(false); });
  addEventListener('keydown', ev => { if (ev.key === 'Escape') openMenu(false); });
  go();
  press();
  second();
})();
