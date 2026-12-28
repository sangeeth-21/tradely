/* FTT practice: guess up or down for a few minutes, without money. */
(function () {
  'use strict';
  const { esc, inr, api, page } = window.OB;
  const { seg, live, store, toast } = window.Radar;
  const IST = 19800; // the axis shows Indian time
  const QUICK = ['NIFTY', 'BANKNIFTY', 'GOLD', 'CRUDEOIL', 'RELIANCE', 'HDFCBANK'];
  const REPOS = [
    ['personal-coding/RNN-stocks-prediction', 'A model that learns from past candles', 'Its author could not reach a steady 53%. The idea is used here in a small model of our own.'],
    ['alexisselorm/binary_options_bot', '19 indicator strategies', 'In its own results 66 of 95 tests lost money. Its six main ideas are tested below.'],
    ['razielapps/chfjpy_bot', 'RSI with a moving average', 'Its two conditions exclude each other, so it never gave a guess in our test.'],
    ['gbharte/olymp-trade-ai-bot', '“AI” bot', 'It picks wins and losses at random. Nothing to use.'],
    ['hugoramos/iqoption-bot', 'Doubling the stake after a loss', 'It does not predict better, and a losing run empties the account. Left out.'],
    ['usmanch96/QxbrokerFutures', 'Claims a 90% win rate', 'No code to check: a loss followed by a win counts as a win there. Left out.'],
  ];
  let sym = (new URLSearchParams(location.search).get('s') || store.get('fttSym', '') || '').toUpperCase();
  let mins = String(store.get('fttMin', '15'));
  let view = null;
  let mine = null;
  let about = null;
  let symbols = null;
  let asking = false;
  let table = store.get('fttTable', '15');

  const buttons = list => list.map(([v, t]) => `<button type="button" value="${v}">${t}</button>`).join('');
  const TIMES = [['5', '5 min'], ['15', '15 min'], ['30', '30 min']];
  const ARROW = { 1: '<path d="M12 20V5M5 12l7-7 7 7"/>', '-1': '<path d="M12 4v15M5 12l7 7 7-7"/>', 0: '<path d="M5 12h14"/>' };
  const icon = d => `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ARROW[d]}</svg>`;
  const word = d => ({ 1: 'Up', '-1': 'Down', 0: 'No guess' })[d];
  const cls = d => ({ 1: 'up', '-1': 'down', 0: '' })[d];
  const price = v => (v === null || v === undefined ? '—' : inr(v, 2));
  const clock = ms => new Date(ms).toLocaleTimeString('en-IN', { timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit', hour12: false });

  page.innerHTML = `
    <div class="head"><div><h1>FTT Practice <span class="tag g ftt-tag">No money</span></h1><p class="muted">Guess whether a price is higher or lower after a few minutes. Real NSE and MCX prices, practice points only.</p></div></div>
    <div id="notice"></div>
    <div class="ftt-pick panel">
      <div class="ftt-find"><input id="find" list="names" placeholder="Search a stock, index or commodity" aria-label="Search symbol" autocomplete="off" spellcheck="false"><datalist id="names"></datalist></div>
      <div class="seg scrollseg" id="quick" role="group" aria-label="Quick picks">${buttons(QUICK.map(s => [s, s]))}</div>
      <div class="seg" id="mins" role="group" aria-label="Time">${buttons(TIMES)}</div>
    </div>
    <div class="ftt-main">
      <section class="ftt-call" id="call" aria-live="polite"></section>
      <section class="panel ftt-chart"><header><h2 id="title">—</h2><b class="num" id="now">—</b></header><div id="chart" role="img" aria-label="Candlestick chart"></div></section>
      <section class="panel" id="mine"></section>
      <section class="panel" id="claude"></section>
    </div>
    <section class="panel ftt-gap"><header><h2>How often each rule was right</h2><span class="seg" id="table" role="group" aria-label="Time">${buttons(TIMES)}</span></header><div id="rules"></div></section>
    <div class="ftt-two">
      <section class="panel"><header><h2>How it works</h2></header><ol class="ftt-steps">
        <li><b>Pick</b><span>Choose a symbol and 5, 15 or 30 minutes.</span></li>
        <li><b>Guess</b><span>Press Up or Down. The price at that moment is your start price.</span></li>
        <li><b>Wait</b><span>Only the price at the end counts, not what happens in between.</span></li>
        <li><b>Result</b><span>Right wins 85 points for 100. Wrong loses all 100. The same price returns them.</span></li></ol>
        <p class="ftt-note">At this payout you must be right <b>54.1%</b> of the time only to end level. A coin flip loses about 7.5 points of every 100.</p>
        <p class="ftt-note">This page is not connected to Binomo or Olymp Trade. RBI lists both as unauthorised.</p></section>
      <section class="panel"><header><h2>What Claude has learned</h2></header><div id="skills"></div></section>
    </div>
    <section class="panel ftt-gap"><header><h2>GitHub projects studied</h2></header><div class="ftt-repos">${REPOS.map(([r, idea, found]) => `<a href="https://github.com/${r}" target="_blank" rel="noopener noreferrer"><b>${esc(r.split('/')[1])}</b><span>${esc(idea)}</span><small>${esc(found)}</small></a>`).join('')}</div><p class="ftt-note">Their ideas were written anew and tested here. None of their code runs on this site.</p></section>`;
  const $ = id => document.getElementById(id);
  const put = (id, html) => { const x = $(id); if (x.shown !== html) x.innerHTML = x.shown = html; };

  // ---- chart
  let ui = null;
  function drawChart() {
    const css = n => getComputedStyle(document.documentElement).getPropertyValue(n).trim();
    if (!ui) {
      const chart = window.LightweightCharts.createChart($('chart'), {
        autoSize: true, layout: { background: { type: 'solid', color: '#ffffff' }, textColor: css('--ink-2'), fontFamily: '"Inter Tight", system-ui, sans-serif' }, grid: { vertLines: { visible: false }, horzLines: { color: css('--hair') } },
        timeScale: { timeVisible: true, secondsVisible: false, rightOffset: 8, borderColor: css('--hair') }, rightPriceScale: { borderColor: css('--hair') },
      });
      ui = { chart, lines: [], candles: chart.addCandlestickSeries({ borderVisible: false, upColor: css('--bull'), downColor: css('--bear'), wickUpColor: css('--bull'), wickDownColor: css('--bear') }) };
    }
    ui.candles.setData(view.candles.map(([t, open, high, low, close]) => ({ time: t + IST, open, high, low, close })));
    if (ui.symbol !== view.symbol) ui.chart.timeScale().setVisibleLogicalRange({ from: view.candles.length - (innerWidth > 760 ? 90 : 48), to: view.candles.length + 6 });
    ui.symbol = view.symbol;
    ui.key = '';
    drawLines();
  }
  /** The start price of every running guess on this symbol. */
  function drawLines() {
    if (!ui || !mine) return;
    const list = mine.open.filter(g => g.symbol === ui.symbol);
    const key = list.map(g => g.id).join();
    if (ui.key === key) return;
    ui.key = key;
    ui.lines.forEach(l => ui.candles.removePriceLine(l));
    ui.lines = list.map(g => ui.candles.createPriceLine({ price: g.entry, title: `${word(g.dir)} ${clock(g.due)}`, color: g.dir > 0 ? '#1B8A5F' : '#D9284A', lineWidth: 2, lineStyle: 0, axisLabelVisible: true }));
  }
  function movePrice(p) {
    const c = view?.candles.at(-1);
    if (!c || !(p > 0) || mine.now / 1000 >= c[0] + 300) return;
    view.candles[view.candles.length - 1] = [c[0], c[1], Math.max(c[2], p), Math.min(c[3], p), p];
    ui?.candles.update({ time: c[0] + IST, open: c[1], high: Math.max(c[2], p), low: Math.min(c[3], p), close: p });
  }

  // ---- the guess
  function drawCall() {
    const g = view.guess;
    const d = g?.dir ?? 0;
    const chance = g ? (d < 0 ? 100 - g.up : g.up) : 50;
    const right = about?.test.rows.find(r => r.rule === 'model' && r.minutes === Number(mins))?.right;
    $('call').className = `ftt-call ${cls(d)}`;
    const names = about?.rules || {};
    put('call', `<div class="ftt-top"><span class="ftt-arrow">${icon(d)}</span><div><small>The model’s guess, next ${view.minutes} minutes</small><b>${g ? word(d) : 'Too few candles'}</b><span>${g ? `Its chance: ${chance.toFixed(1)}%${d ? '' : ', too close to call'}` : ''}</span></div></div>
      <div class="ftt-meter" role="img" aria-label="Chance ${chance.toFixed(1)}%, break-even 54.1%"><i style="width:${Math.max(0, Math.min(100, (chance - 40) * 5))}%"></i><u style="left:70.5%"></u></div>
      <div class="ftt-scale"><span>40%</span><span>Break-even 54.1%</span><span>60%</span></div>
      ${right ? `<p>In the past test it was right ${right}% of the time at ${view.minutes} minutes.</p>` : ''}
      <div class="ftt-votes">${g ? Object.entries(g.votes).filter(([k]) => k !== 'model').map(([k, v]) => `<span class="${cls(v)}" title="${esc(names[k]?.how || '')}">${esc(names[k]?.name || k)} <b>${v ? word(v) : '–'}</b></span>`).join('') : ''}</div>
      <div class="ftt-go"><button type="button" class="ftt-btn up" data-dir="1" ${view.shut ? 'disabled' : ''}>${icon(1)} Up</button><button type="button" class="ftt-btn down" data-dir="-1" ${view.shut ? 'disabled' : ''}>${icon(-1)} Down</button></div>
      <p class="ftt-shut">${view.shut ? esc(view.shut) : `Practice: 100 points, ends ${view.minutes} minutes after you press.`}</p>`);
  }

  function drawMine() {
    const total = mine.won + mine.lost;
    const right = total ? Math.round((1000 * mine.won) / total) / 10 : null;
    const left = ms => { const s = Math.max(0, Math.ceil(ms / 1000)); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`; };
    const RES = { WIN: ['Right', 'up', `+${mine.stake * 0.85}`], LOSS: ['Wrong', 'down', `−${mine.stake}`], TIE: ['Same price', '', '0'], VOID: ['No price', '', '0'] };
    put('mine', `<header><h2>Your practice</h2><b class="num">${inr(mine.points, 0)} points</b></header>
      <div class="ftt-stats"><div><small>Right</small><b class="up">${mine.won}</b></div><div><small>Wrong</small><b class="down">${mine.lost}</b></div><div><small>Hit rate</small><b>${right === null ? '—' : `${right}%`}</b></div></div>
      ${mine.open.map(g => {
        const s = g.price === null ? 0 : Math.sign(g.price - g.entry) * g.dir;
        const part = Math.max(0, Math.min(100, ((g.due - mine.now) / (g.minutes * 60000)) * 100));
        return `<div class="ftt-run ${s > 0 ? 'good' : s < 0 ? 'poor' : ''}"><span class="ftt-dot ${cls(g.dir)}">${icon(g.dir)}</span><div><b>${esc(g.symbol)}</b><small>from ${price(g.entry)}, now ${price(g.price)}</small></div><b class="num">${g.due > mine.now ? left(g.due - mine.now) : 'Ending…'}</b><i style="width:${part}%"></i></div>`;
      }).join('')}
      ${mine.recent.length ? `<ul class="ftt-list">${mine.recent.map(g => { const [t, c, pts] = RES[g.result] || RES.VOID; return `<li><span class="ftt-dot ${cls(g.dir)}">${icon(g.dir)}</span><div><b>${esc(g.symbol)}</b><small>${g.minutes} min, ${price(g.entry)} → ${price(g.exit)}</small></div><div class="ftt-res"><b class="${c}">${t}</b><small>${pts} · ${clock(g.due)}</small></div></li>`; }).join('')}</ul>`
        : mine.open.length ? '' : '<div class="empty">No guesses yet. Press Up or Down to try one.</div>'}`);
  }

  function drawClaude() {
    const c = view.claude;
    const RES = { WIN: '<b class="up">It was right</b>', LOSS: '<b class="down">It was wrong</b>', TIE: 'The price ended the same', VOID: 'No price at the end', PASS: 'No guess to score' };
    const rec = about?.live['claude|all'];
    put('claude', `<header><h2>Ask Claude</h2>${rec ? `<span class="muted">Right ${rec.right}% of ${rec.n}</span>` : ''}</header>
      ${c ? `<div class="ftt-said ${cls(c.dir)}"><span class="ftt-dot ${cls(c.dir)}">${icon(c.dir)}</span><div><b>${word(c.dir)}${c.dir ? `, ${c.confidence}% sure` : ''}</b><small>${esc(view.symbol)}, ${view.minutes} min, asked at ${clock(c.at)}</small></div></div>
        <p>${esc(c.reason)}</p><p class="muted">What could make it wrong: ${esc(c.against)}</p><p class="muted">${c.result ? RES[c.result] : c.dir ? `Scored at ${clock(c.due)}.` : 'No guess to score.'}</p>` : `<p class="muted">Claude reads the last candles, the model and every rule for ${esc(view.symbol)}, then says up, down or no guess. “No guess” is a normal answer.</p>`}
      <button type="button" class="btn main" id="ask" ${asking || view.asking || view.shut ? 'disabled' : ''}>${asking || view.asking ? 'Claude is reading…' : `Ask about ${esc(view.symbol)}`}</button>${view.shut ? `<p class="muted ftt-small">${esc(view.shut)}</p>` : ''}`);
  }

  function drawRules() {
    if (!about) return;
    const names = { ...Object.fromEntries(Object.entries(about.rules).map(([k, r]) => [k, r.name])), together: 'All rules voting', coin: 'Coin flip' };
    const rows = about.test.rows.filter(r => r.minutes === Number(table)).sort((a, b) => (b.right ?? 0) - (a.right ?? 0));
    const bar = v => Math.max(0, Math.min(100, (v - 45) * 10)); // 45% to 55%
    put('rules', `<p class="ftt-note">Past test: ${about.test.stocks} NSE stocks, ${window.OB.day(about.test.from)} to ${window.OB.day(about.test.to)}. The dark line is break-even, 54.1%. <b>No rule passes it.</b></p>
      <div class="ftt-rules">${rows.map(r => {
        const now = about.live[`${r.rule}|${table}`];
        return `<div title="${esc(about.rules[r.rule]?.how || '')}"><b>${esc(names[r.rule])}</b><span class="ftt-bar"><i class="${r.right > 51 ? 'best' : ''}" style="width:${r.right ? bar(r.right) : 0}%"></i><u style="left:91%"></u></span><b class="num">${r.right ? `${r.right.toFixed(1)}%` : 'Never fired'}</b><small>${r.right ? `${r.per100 > 0 ? '+' : '−'}${Math.abs(r.per100).toFixed(1)} per 100` : ''}</small><small class="ftt-live">${now ? `Live ${now.right}% of ${now.n}` : 'Live: none yet'}</small></div>`;
      }).join('')}</div>
      <p class="ftt-note">“Live” counts guesses made by themselves after every 5-minute candle on ${about.watched.length} symbols while their market is open.</p>`);
    put('skills', about.skills.map(s => `<div class="ftt-skill"><b>${esc({ 'ftt-basics': 'What the trade is', 'ftt-rules': 'What each rule is worth', 'ftt-honest-guess': 'How to give an honest guess' }[s.name] || s.name)}</b><span>${esc(s.description)}</span></div>`).join('') + '<p class="ftt-note">Only this page uses these skills. The AI Trader, which uses real money, does not.</p>');
  }

  // ---- loading
  async function load() {
    if (!symbols) {
      symbols = await api('/api/radar/symbols');
      const all = [...symbols.index, ...symbols.commodity, ...symbols.stock];
      if (!all.length) {
        symbols = null;
        $('call').innerHTML = '<p>Prices are loading. This page opens by itself in a moment.</p>';
        return;
      }
      $('names').innerHTML = all.map(r => `<option value="${esc(r.symbol)}">${esc(r.name || '')}</option>`).join('');
      if (!all.some(r => r.symbol === sym)) {
        const p = new Date(Date.now() + 330 * 60000);
        const m = p.getUTCHours() * 60 + p.getUTCMinutes();
        sym = (m >= 555 && m < 930 ? ['NIFTY'] : ['CRUDEOIL', 'GOLD', 'NIFTY']).find(s => all.some(r => r.symbol === s)) || all[0].symbol;
      }
      show();
    }
    const want = `${sym}|${mins}`;
    const [v, a, m] = await Promise.all([api(`/api/ftt/view/${encodeURIComponent(sym)}?m=${mins}`), api('/api/ftt/about'), api(`/api/ftt/mine?s=${encodeURIComponent(sym)}`)]);
    if (want !== `${sym}|${mins}`) return;
    [view, about, mine] = [v, a, m];
    $('notice').innerHTML = v.sample ? '<div class="banner"><span><b>Sample data.</b> Log in to Zerodha to practise on live prices.</span><a class="btn small main" href="/app/settings">Log in with Zerodha</a></div>' : '';
    $('title').textContent = v.name && v.name !== v.symbol ? `${v.symbol} · ${v.name}` : v.symbol;
    $('now').textContent = price(v.price);
    drawChart(); drawCall(); drawMine(); drawClaude(); drawRules();
  }
  function show() {
    $('quick').querySelectorAll('button').forEach(b => b.setAttribute('aria-pressed', String(b.value === sym)));
  }
  const redraw = () => load().catch(err => toast(err.message, true));
  function choose(next) {
    if (!next || next === sym) return;
    sym = next;
    store.set('fttSym', sym);
    history.replaceState(null, '', `?s=${encodeURIComponent(sym)}`);
    show();
    redraw();
  }
  live(load);
  let reading = false;
  setInterval(async () => {
    if (document.hidden || reading || !view) return;
    reading = true;
    try {
      const was = mine?.open.length;
      const m = await api(`/api/ftt/mine?s=${encodeURIComponent(sym)}`);
      mine = m;
      if (m.price !== null && view.symbol === sym) { $('now').textContent = price(m.price); movePrice(m.price); }
      drawMine();
      drawLines();
      if (was > m.open.length) redraw();
    } catch { /* the next second tries again */ }
    reading = false;
  }, 1000);

  seg($('mins'), mins, v => { mins = v; store.set('fttMin', v); redraw(); });
  seg($('table'), table, v => { table = v; store.set('fttTable', v); drawRules(); });
  $('quick').addEventListener('click', ev => { const b = ev.target.closest('button'); if (b) choose(b.value); });
  const find = () => {
    const q = $('find').value.trim().toUpperCase();
    const all = symbols ? [...symbols.index, ...symbols.commodity, ...symbols.stock] : [];
    return all.find(r => r.symbol === q) || null;
  };
  $('find').addEventListener('input', () => { const r = find(); if (r) { $('find').value = ''; $('find').blur(); choose(r.symbol); } });
  $('find').addEventListener('keydown', ev => {
    if (ev.key !== 'Enter' || !symbols) return;
    const q = $('find').value.trim().toUpperCase();
    const r = q && [...symbols.index, ...symbols.commodity, ...symbols.stock].find(x => x.symbol.startsWith(q) || x.name?.toUpperCase().includes(q));
    if (r) { $('find').value = ''; choose(r.symbol); } else if (q) toast(`Nothing found for “${q}”.`, true);
  });
  page.addEventListener('click', async ev => {
    const go = ev.target.closest('[data-dir]');
    if (go) {
      go.disabled = true;
      try {
        mine = await api('/api/ftt/guess', 'POST', { symbol: sym, minutes: Number(mins), dir: Number(go.dataset.dir) });
        toast(`Practice guess started: ${sym} ${word(go.dataset.dir)}, ${mins} minutes.`);
        drawMine();
        drawLines();
      } catch (err) {
        toast(err.message, true);
      }
      go.disabled = Boolean(view.shut);
    }
    if (ev.target.id === 'ask') {
      const [s, m] = [sym, mins];
      asking = true;
      drawClaude();
      try {
        const v = await api('/api/ftt/claude', 'POST', { symbol: s, minutes: Number(m) });
        if (s === sym && m === mins) view = v;
      } catch (err) {
        toast(err.message, true);
      }
      asking = false;
      if (view.asking) view.asking = false;
      drawClaude();
    }
  });
})();
