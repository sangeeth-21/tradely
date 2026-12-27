(function () {
  'use strict';
  const { esc, inr, tone, day, api, page, showTip, hideTip } = window.OB;
  const { px, pct, chartUrl, store, notice, live, seg, toast } = window.Radar;
  const SETUP = {
    breakout_20d: ['20-day high', 'Closed above every close of the 20 sessions before', 'g'],
    bull_flag: ['Bull flag', 'Up more than 10% in two weeks, then five quiet closes', 'g'],
    reclaim_ma20: ['Back above average', 'Closed back above its 20-day average', 'g'],
    oversold: ['Oversold', 'RSI under 30', 'r'],
    oversold_bounce: ['Oversold bounce', 'RSI was under 30 the day before, then it closed up', 'a'],
  };
  const url = s => `/app/daytrader?s=${encodeURIComponent(s)}`;
  const fromUrl = () => (new URLSearchParams(location.search).get('s') || '').toUpperCase();
  const share = v => `${(100 * v).toFixed(0)}%`;
  const times = v => `${v > 0 ? '+' : v < 0 ? '−' : ''}${Math.abs(v).toFixed(2)}×`;
  const clock = i => { const m = 560 + 5 * i; return `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`; }; // when candle i closes
  let sym = fromUrl();
  let view = store.get('day_view', 'breakouts');
  let stop = store.get('day_stop', 'mid');
  let r = store.get('day_r', '2');
  let scan = null;
  let data = null;
  let newsFor = '';

  const buttons = list => list.map(([v, t]) => `<button type="button" value="${v}">${t}</button>`).join('');
  page.innerHTML = `
    <div class="head"><div><h1>Day Trader</h1><p class="muted">Find a setup, plan the trade, then replay the rest of the day 10,000 times before you risk anything.</p></div></div>
    <div id="notice"></div>
    <div class="day2">
      <section class="panel day-list"><header><span class="seg" id="view" role="group" aria-label="Which scan">${buttons([['breakouts', 'Breakouts'], ['daily', 'Daily setups']])}</span></header>
        <input id="find" placeholder="Search stock" aria-label="Search stock" autocomplete="off" spellcheck="false"><p class="muted" id="about"></p><div class="rows" id="rows"></div></section>
      <div class="stack" style="min-width:0" id="detail">
        <section class="panel" id="plan"><div class="empty">Loading…</div></section>
        <section class="panel" id="machine" hidden></section>
        <section class="panel" id="news" hidden></section>
      </div>
    </div>
    <p class="note" id="record"></p>
    <p class="note">Scanner, entry timer, exit planner, Time Machine and news watcher adapted for NSE from <a href="https://github.com/jakeschincariol/day-trader-skill" target="_blank" rel="noopener">day-trader-skill</a> (MIT). Nothing here places a real order, and no result is a promise: most people who day trade lose money.</p>`;
  const $ = id => document.getElementById(id);

  function state(b) {
    if (b.state === 'triggered') return `<span class="tag ${b.side === 'buy' ? 'g' : 'r'}">Broke ${b.side === 'buy' ? 'up' : 'down'} ${b.time}</span>${b.vol_x ? `<span class="tag" title="Volume of that candle against the first 15 minutes">Vol ${b.vol_x.toFixed(1)}×</span>` : ''}`;
    if (b.state === 'waiting') return `<span class="tag a">${b.away_pct.toFixed(2)}% from a break ${b.side === 'buy' ? 'up' : 'down'}</span>`;
    return `<span class="tag">${b.state === 'forming' ? 'Range forming until 09:30' : 'No breakout by 14:45'}</span>`;
  }

  function drawList() {
    if (!scan) return;
    const q = $('find').value.trim().toUpperCase();
    const list = scan[view].filter(b => !q || b.symbol.includes(q) || b.name?.toUpperCase().includes(q));
    const count = s => scan.breakouts.filter(b => b.state === s).length;
    $('about').textContent = view === 'daily'
      ? `${scan.daily.length} of ${scan.studied} stocks match a rule on daily prices at 15:15. Not a buy list.`
      : scan.day ? `${day(scan.day)}: ${count('triggered')} broke out of their first 15 minutes, ${count('waiting')} waiting.` : 'Waiting for the first candles.';
    $('rows').innerHTML = list.map(b => `<a href="${url(b.symbol)}" data-sym="${esc(b.symbol)}"${b.symbol === sym ? ' aria-current="true"' : ''}><b>${esc(b.symbol)}</b><span class="num">${px(b.ltp)} <span class="${tone(b.change_pct)}">${pct(b.change_pct)}</span></span>
      <span class="line">${view === 'daily' ? b.tags.map(t => `<span class="tag ${SETUP[t][2]}" title="${SETUP[t][1]}">${SETUP[t][0]}</span>`).join('') + `<span class="tag">RSI ${b.rsi.toFixed(0)}</span>` : state(b)}</span></a>`).join('')
      || `<div class="empty">${q ? 'No match in this list.' : view === 'daily' ? (scan.status.sample ? 'Daily setups need real prices. Log in with Zerodha.' : 'No daily setups right now.') : 'No candles yet.'}</div>`;
    const rec = scan.record;
    const line = (x, w) => `${w} ${x.avg_net < 0 ? 'lost' : 'made'} ${Math.abs(x.avg_net).toFixed(2)}× the risk per trade (${inr(x.n, 0)} trades, ${share(x.green)} ahead)`;
    $('record').textContent = rec?.buy && rec.sell ? `How this breakout rule did on all stocks over ${rec.sessions} past sessions, after about 0.06% costs: ${line(rec.buy, 'buys')}; ${line(rec.sell, 'sells')}. Stocks move together, so a few falling days can explain a good result for sells.` : '';
  }

  /** The likely price path: middle line, the half of replays nearest to it, and 90% of them. */
  function fan(d) {
    const { bands } = d.sim;
    const [W, H, L, R, T, B] = [720, 260, 8, 62, 12, 24];
    const p = d.plan;
    const all = [...bands.flat(), p.stop, p.target];
    const [lo, hi] = [Math.min(...all), Math.max(...all)];
    const x = i => L + (i / Math.max(1, bands.length - 1)) * (W - L - R);
    const y = v => T + ((hi - v) / (hi - lo || 1)) * (H - T - B);
    const line = q => bands.map((b, i) => `${x(i).toFixed(1)},${y(b[q]).toFixed(1)}`);
    const area = (a, b) => `<polygon points="${[...line(a), ...line(b).reverse()].join(' ')}" fill="var(--ink-3)" opacity="${a ? 0.28 : 0.14}"/>`;
    const level = (v, name, color) => `<line x1="${L}" x2="${W - R}" y1="${y(v)}" y2="${y(v)}" stroke="${color}" stroke-width="1.5" stroke-dasharray="5 4"/><text x="${W - R + 6}" y="${y(v) + 4}">${name}</text>`;
    const ticks = [0, 0.5, 1].map(f => { const i = Math.round(f * (bands.length - 1)); return `<text x="${x(i)}" y="${H - 5}" text-anchor="${f === 0 ? 'start' : f === 1 ? 'end' : 'middle'}">${clock(d.k + i)}</text>`; }).join('');
    return `<svg class="fan" viewBox="0 0 ${W} ${H}" role="img" aria-label="Range of simulated prices until 15:15">${area(0, 4)}${area(1, 3)}<polyline points="${line(2).join(' ')}" fill="none" stroke="var(--ink)" stroke-width="2"/>
      ${level(p.target, 'Target', 'var(--bull)')}${level(p.entry, 'Entry', 'var(--ink-3)')}${level(p.stop, 'Stop', 'var(--bear)')}${ticks}</svg>
      <div class="legend"><span><i style="background:var(--ink);height:2px;vertical-align:middle"></i>Middle replay</span><span><i style="background:var(--ink-3);opacity:.42"></i>Middle half</span><span><i style="background:var(--ink-3);opacity:.16"></i>9 in 10 replays</span></div>`;
  }

  function drawDetail() {
    const d = data;
    if (!d) return;
    const p = d.plan;
    const buy = d.side === 'buy';
    const title = `<header><h2>${esc(d.symbol)} <span class="num">${px(d.ltp)}</span> <span class="num ${tone(d.change_pct)}">${pct(d.change_pct)}</span></h2><a class="btn small" href="${chartUrl(d.symbol)}">Open chart</a></header><p class="muted">${esc(d.name)}</p>`;
    const say = {
      none: 'Today’s candles for this stock are missing or have a gap, so there is no plan.', forming: 'The opening range is still forming. The first signal can come after 09:30.',
      expired: `No candle closed beyond the opening range by 14:45 on ${d.day ? day(d.day) : 'this day'}. No trade.`,
      waiting: `Waiting. It needs a 5-minute close ${buy ? 'above' : 'below'} ${px(buy ? d.high : d.low)}, ${d.away_pct?.toFixed(2)}% away. The plan below assumes that break.`,
      triggered: `${buy ? 'Broke up' : 'Broke down'} at ${d.time} on ${d.day ? day(d.day) : ''}, closing at ${px(d.entry)}.`,
    }[d.state];
    const since = d.since && { target: ' It has already reached the target.', stop: ' It has already hit the stop.', open: d.open ? (d.ago > 1 ? ' That is no longer fresh: entering now is a different trade.' : '') : ` By the last candle it stood at ${times(d.since.r)} the risk.` }[d.since.outcome];
    const canPaper = p && d.state === 'triggered' && d.open && d.since.outcome === 'open';
    const s = d.size;
    $('plan').innerHTML = `${title}<p class="${d.state === 'triggered' ? 'say' : 'warn'}">${say}${since || ''}</p>${!p ? '' : `
      <div class="day-plan"><div class="kv"><span>${buy ? 'Buy' : 'Sell'} at</span><b>${px(p.entry)}</b><span>Stop</span><b class="down">${px(p.stop)}</b><span>Target</span><b class="up">${px(p.target)}</b><span>Out by</span><b>15:15</b></div>
      <div class="kv"><span>Opening range</span><b>${px(d.low)}–${px(d.high)}</b><span>Shares for the paper account</span><b>${s.qty}</b>${s.qty ? `<span>Loss at the stop, with charges</span><b class="down">₹${inr(s.loss, 0)}</b><span>Gain at the target, after charges</span><b class="up">₹${inr(s.gain, 0)}</b>` : `<span>Risk limit per trade</span><b>₹${inr(s.budget, 0)}</b>`}</div></div>
      ${s.qty ? '' : `<p class="muted">One share does not fit the ₹${inr(s.equity, 0)} paper account at this price and risk limit.</p>`}
      <div class="tools"><label>Stop <span class="seg" id="stop">${buttons([['mid', 'Middle of range'], ['far', 'Far side']])}</span></label><label>Target <span class="seg" id="r">${buttons([['1', '1×'], ['2', '2×'], ['3', '3×']])}</span></label>${canPaper && s.qty ? `<button class="btn small main" id="paper">Paper ${buy ? 'buy' : 'sell'} ${s.qty}</button>` : ''}</div>`}`;
    if (p) {
      seg($('stop'), stop, v => { stop = v; store.set('day_stop', v); loadStock(true); });
      seg($('r'), r, v => { r = v; store.set('day_r', v); loadStock(true); });
    }
    $('paper')?.addEventListener('click', async ev => {
      ev.target.disabled = true;
      try {
        await api('/api/radar/paper', 'POST', { symbol: d.symbol, direction: buy ? 'bull' : 'bear', order_type: 'MARKET', qty: s.qty, u_entry: p.entry, u_stop: p.stop, u_target: p.target });
        toast('Paper trade opened. Follow it on the Paper page.');
      } catch (err) {
        toast(err.message, true);
        ev.target.disabled = false;
      }
    });
    const m = d.sim;
    $('machine').hidden = !p;
    if (!p) return;
    if (!m) {
      $('machine').innerHTML = `<header><h2>Time Machine</h2></header><div class="empty">${d.status.sample ? 'The Time Machine needs real past prices. Log in with Zerodha.' : `It needs ${d.need} full past sessions and has ${d.have} for this stock.`}</div>`;
      return;
    }
    const h = m.history;
    const odds = [['Target first', m.p_target, 'var(--bull)'], ['Neither', m.p_neither, 'var(--ink-3)'], ['Stop first', m.p_stop, 'var(--bear)']];
    $('machine').innerHTML = `<header><h2>Time Machine</h2><span class="muted">${inr(m.replays, 0)} replays to 15:15</span></header>
      <p class="say"><b>${esc(m.verdict.text)}</b>${m.verdict.notes.map(n => ` ${esc(n)}`).join('')}</p>
      <div class="odds" aria-hidden="true">${odds.map(([, v, c]) => `<i style="flex:${Math.max(v, 0.002)};background:${c}"></i>`).join('')}</div>
      <div class="counts" style="flex-wrap:wrap">${odds.map(([k, v, c]) => `<span><i class="key" style="background:${c}"></i><b>${share(v)}</b>${k.toLowerCase()}</span>`).join('')}</div>${fan(d)}
      <div class="day-plan"><div class="kv"><span>Middle price at 15:15</span><b>${px(m.median)}</b><span>9 in 10 replays end between</span><b>${px(m.low)}–${px(m.high)}</b><span>Average result, before costs</span><b>${times(m.avg_r)} risk</b><span>Average result, after costs</span><b class="${tone(m.avg_net)}">${times(m.avg_net)} risk</b></div>
      <div class="kv"><span>Same rule, real past days</span><b>${h.n} trades in ${h.sessions}</b><span>Target / stop / neither</span><b>${h.target} / ${h.stop} / ${h.close}</b><span>Ahead after costs</span><b>${h.n ? share(h.green / h.n) : '—'}</b><span>Average, after costs</span><b class="${tone(h.avg_net)}">${h.n ? `${times(h.avg_net)} risk` : '—'}</b></div></div>
      <p class="note">Built from this stock’s own last ${h.sessions} sessions. It is a simulation, not a prediction: it does not know today’s news.</p>`;
    const svg = $('machine').querySelector('.fan');
    svg.addEventListener('pointermove', ev => {
      const box = svg.getBoundingClientRect();
      const i = Math.max(0, Math.min(m.bands.length - 1, Math.round((((ev.clientX - box.left) / box.width) * 720 - 8) / 650 * (m.bands.length - 1))));
      const b = m.bands[i];
      showTip(ev.clientX, ev.clientY, clock(d.k + i), [['Middle', px(b[2])], ['Middle half', `${px(b[1])}–${px(b[3])}`], ['9 in 10', `${px(b[0])}–${px(b[4])}`]]);
    });
    svg.addEventListener('pointerleave', hideTip);
  }

  async function loadNews() {
    if (!sym || newsFor === sym) return;
    const want = newsFor = sym;
    $('news').hidden = false;
    const head = '<header><h2>News, last 7 days</h2><span class="muted">Google News</span></header>';
    $('news').innerHTML = `${head}<div class="empty">Loading headlines…</div>`;
    let body;
    try {
      const { items } = await api(`/api/day/news/${encodeURIComponent(want)}`);
      const when = t => new Date(t).toLocaleString('en-IN', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', hour12: false, timeZone: 'Asia/Kolkata' });
      body = items.length ? `<ul class="day-news">${items.map(n => `<li><a href="${esc(n.link)}" target="_blank" rel="noopener noreferrer">${esc(n.title)}</a><span class="line"><span class="muted">${esc(n.source)} · ${when(n.time)}</span>${n.tags.map(t => `<span class="tag">${esc(t)}</span>`).join('')}</span></li>`).join('')}</ul>` : '<div class="empty">No headlines in the last 7 days.</div>';
    } catch (err) {
      body = `<div class="empty">${esc(err.message)}</div>`;
    }
    if (want === sym) $('news').innerHTML = head + body;
  }

  async function loadStock(changed = false) {
    if (!sym) return;
    const want = `${sym}|${stop}|${r}`;
    try {
      const d = await api(`/api/day/stock/${encodeURIComponent(sym)}?stop=${stop}&r=${r}`);
      if (want !== `${sym}|${stop}|${r}`) return;
      const same = !changed && JSON.stringify(d) === JSON.stringify(data);
      data = d;
      if (!same) drawDetail();
      loadNews();
    } catch (err) {
      if (want !== `${sym}|${stop}|${r}`) return;
      data = null;
      $('plan').innerHTML = `<div class="empty">${esc(err.message)}</div>`;
      $('machine').hidden = $('news').hidden = true;
      newsFor = '';
    }
  }

  function pick(next) {
    sym = next;
    data = null;
    $('plan').innerHTML = '<div class="empty">Loading…</div>';
    $('machine').hidden = $('news').hidden = true;
    drawList();
    loadStock();
  }
  seg($('view'), view, v => { view = v; store.set('day_view', v); drawList(); });
  $('find').addEventListener('input', drawList);
  $('rows').addEventListener('click', ev => {
    const a = ev.target.closest('a');
    if (!a || ev.metaKey || ev.ctrlKey) return;
    ev.preventDefault();
    history.pushState(null, '', a.href);
    pick(a.dataset.sym);
    if (innerWidth <= 980) $('detail').scrollIntoView({ block: 'start' });
  });
  addEventListener('popstate', () => pick(fromUrl() || scan?.[view][0]?.symbol || ''));
  live(async () => {
    scan = await api('/api/day/scan');
    $('notice').innerHTML = notice(scan.status);
    if (!sym) sym = scan.breakouts[0]?.symbol || '';
    drawList();
    if (sym) await loadStock();
    else $('plan').innerHTML = '<div class="empty">Plans open as soon as the first candles load.</div>';
  });
})();
