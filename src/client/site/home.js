(function () {
  'use strict';
  const { esc, inr, signed, tone, day, api, showTip, hideTip, page } = window.OB;
  let data = null;
  let loading = false;
  let lastLoad = 0;

  page.innerHTML = `
    <div class="head">
      <div><h1 id="hello">Home</h1><p class="muted" id="date"></p></div>
      <a class="btn" href="/app/orderblock">Open Order Block</a>
    </div>
    <div id="notice"></div>
    <div id="hero"></div>
    <div class="home">
      <div id="main"><section class="panel empty">Loading market data…</section></div>
      <div class="side" id="side"></div>
    </div>`;
  const $ = id => document.getElementById(id);

  const istNow = () => new Date(Date.now() + 330 * 60000);
  function greet(name) {
    const h = istNow().getUTCHours();
    const part = h < 12 ? 'Good morning' : h < 17 ? 'Good afternoon' : 'Good evening';
    $('hello').textContent = name ? `${part}, ${name.trim().split(/\s+/)[0]}` : part;
    $('date').textContent = istNow().toLocaleDateString('en-IN', { weekday: 'long', day: 'numeric', month: 'long', timeZone: 'UTC' });
  }

  function notice(d) {
    if (d.source === 'SAMPLE') {
      return `<div class="banner bad"><span><b>Sample data, not live prices.</b> Log in to Zerodha to load all F&amp;O stocks.</span><a class="btn small" href="/app/settings">Connect Zerodha</a></div>`;
    }
    if (!d.broker.connected) {
      return `<div class="banner bad"><span><b>Zerodha is signed out.</b> These prices stopped updating${d.broker.lastTickAt ? ` at ${new Date(d.broker.lastTickAt).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })}` : ''}.</span><a class="btn small" href="/app/settings">Log in again</a></div>`;
    }
    if (d.tape.ready < d.tape.total) {
      return `<div class="banner"><span><b>Loading charts from Zerodha: ${d.tape.ready} of ${d.tape.total} stocks.</b> Prices are complete. Charts, zones and money flow fill in as candles arrive.</span></div>`;
    }
    return '';
  }

  /* ---- market depth: stocks up / down by at least 0…5% ---- */
  function depthSvg(d) {
    const W = Math.max(300, $('depth').clientWidth);
    const H = W < 560 ? 190 : 230;
    const top = 24;
    const base = H - 24;
    const mid = W / 2;
    const n = d.depth.steps.length;
    const bw = (mid - 2) / n;
    const max = Math.max(1, ...d.depth.bull, ...d.depth.bear);
    const y = v => base - (v / max) * (base - top);
    let s = '';
    for (const side of ['bull', 'bear']) {
      const sign = side === 'bull' ? -1 : 1;
      const color = `var(--${side})`;
      d.depth[side].forEach((v, k) => {
        const x0 = mid + sign * (1 + k * bw);
        const left = Math.min(x0, x0 + sign * bw);
        const yy = y(v);
        s += `<rect x="${left + 1}" y="${yy}" width="${bw - 2}" height="${base - yy}" fill="${color}" opacity="${v ? 0.16 : 0}"/>`;
        s += `<rect x="${left + 1}" y="${yy - 1}" width="${bw - 2}" height="2" fill="${color}"/>`;
        const cx = left + bw / 2;
        s += `<circle cx="${cx}" cy="${yy}" r="4" fill="${color}" stroke="var(--panel)" stroke-width="2"/>`;
        s += `<text x="${cx}" y="${yy - 9}" text-anchor="middle" style="fill:var(--ink)">${v}</text>`;
        s += `<text x="${cx}" y="${H - 7}" text-anchor="middle">${k ? `${sign < 0 ? '+' : '−'}${k}%` : 'any'}</text>`;
        s += `<rect class="hit" data-side="${side}" data-k="${k}" x="${left}" y="0" width="${bw}" height="${base}" fill="transparent"/>`;
      });
    }
    s += `<line x1="0" x2="${W}" y1="${base}" y2="${base}" stroke="var(--hair)"/><line x1="${mid}" x2="${mid}" y1="8" y2="${base}" stroke="var(--ink-3)" stroke-dasharray="2 3"/>`;
    return `<svg class="chart" viewBox="0 0 ${W} ${H}" height="${H}" role="img" aria-label="${d.counts.bull} stocks bullish, ${d.counts.bear} bearish. Counts by size of move.">${s}</svg>`;
  }

  /* ---- one setup's 5-minute candles, zone, VWAP and last price ---- */
  function candles(c) {
    const k = c.chart;
    if (!k || !k.c.length) return '<div class="nochart">Chart loads when its candles arrive</div>';
    const W = 260;
    const H = 96;
    const n = k.c.length;
    const vals = [...k.h, ...k.l, ...(k.zone || [])];
    const lo = Math.min(...vals);
    const hi = Math.max(...vals);
    const y = v => 5 + ((hi - v) / (hi - lo || 1)) * (H - 10);
    const plot = W - 6;
    const step = plot / Math.max(75, n);
    let s = '';
    if (k.zone) {
      const a = y(Math.max(...k.zone));
      const b = y(Math.min(...k.zone));
      s += `<rect x="0" y="${a}" width="${W}" height="${Math.max(2, b - a)}" fill="var(--${c.side})" opacity=".2"/>`;
    }
    for (let i = 0; i < n; i++) {
      const x = i * step + step / 2;
      const color = k.c[i] >= k.o[i] ? 'var(--bull)' : 'var(--bear)';
      const a = y(Math.max(k.o[i], k.c[i]));
      const b = y(Math.min(k.o[i], k.c[i]));
      s += `<path d="M${x.toFixed(1)} ${y(k.h[i]).toFixed(1)}V${y(k.l[i]).toFixed(1)}" stroke="${color}" stroke-width=".8"/><rect x="${(x - step * 0.36).toFixed(1)}" y="${a.toFixed(1)}" width="${(step * 0.72).toFixed(1)}" height="${Math.max(0.8, b - a).toFixed(1)}" fill="${color}"/>`;
    }
    if (Array.isArray(k.w) && k.w.length) {
      s += `<path d="${k.w.map((v, i) => `${i ? 'L' : 'M'}${(i * step + step / 2).toFixed(1)} ${y(Math.min(hi, Math.max(lo, v))).toFixed(1)}`).join('')}" fill="none" stroke="var(--vwap)" stroke-width="1.2" stroke-dasharray="2 2"/>`;
    }
    const last = y(Math.min(hi, Math.max(lo, c.ltp)));
    s += `<circle cx="${Math.min(W - 3, n * step + 3)}" cy="${last}" r="3" fill="var(--ink)"/>`;
    return `<svg class="chart" viewBox="0 0 ${W} ${H}" aria-hidden="true">${s}</svg>`;
  }

  function setup(c) {
    const on = Math.round(Math.max(0, Math.min(100, c.strength)) / 10);
    const zone = c.chart?.zone ? `Zone ${inr(Math.min(...c.chart.zone))}–${inr(Math.max(...c.chart.zone))}` : c.chart ? 'No intact zone' : '';
    return `<a class="setup ${c.side}" href="/app/orderblock" data-sym="${esc(c.sym)}">
      <div class="body">
        <div class="top">${esc(c.sym)}<span>#${c.rank} ${c.side === 'bull' ? 'BULL' : 'BEAR'}</span></div>
        <div class="meta">${esc(c.name)} · ${esc(c.sector)}</div>
        <div class="px">₹${inr(c.ltp)} <b class="${tone(c.chg)}">${signed(c.chg)}%</b></div>
        <div class="meter" role="img" aria-label="Strength ${c.strength} of 100">${Array.from({ length: 10 }, (_, i) => `<i class="${i < on ? 'on' : ''}"></i>`).join('')}</div>
        <div class="meta" style="margin-top:5px">Strength ${c.strength}</div>${zone ? `<div class="meta">${zone}</div>` : ''}
      </div>
      <div>${candles(c)}</div>
    </a>`;
  }

  /* ---- sector flow: every sector in grey, the two strongest and two weakest named ---- */
  function flowSvg(d) {
    const { mins, series } = d.flow;
    if (!series.length) return '<div class="empty">Sector lines appear once candles load.</div>';
    const W = Math.max(280, $('flow').clientWidth);
    const H = 210;
    const right = 118;
    const pw = W - right - 34;
    const all = series.flatMap(s => s.v).concat(0);
    const lo = Math.min(...all);
    const hi = Math.max(...all);
    const end = mins[mins.length - 1] || 1;
    const x = m => 34 + (m / end) * pw;
    const y = v => 10 + ((hi - v) / (hi - lo || 1)) * (H - 34);
    const path = v => v.map((p, i) => `${i ? 'L' : 'M'}${x(mins[i]).toFixed(1)} ${y(p).toFixed(1)}`).join('');
    const k = Math.min(2, Math.floor(series.length / 2));
    const named = new Set([...series.slice(0, k), ...series.slice(series.length - k)]);
    let s = `<line x1="34" x2="${34 + pw}" y1="${y(0)}" y2="${y(0)}" stroke="var(--ink-3)" stroke-dasharray="2 3"/>`;
    for (const v of [hi, 0, lo]) if (v === 0 || Math.abs(y(v) - y(0)) > 14) s += `<text x="28" y="${y(v) + 4}" text-anchor="end">${v === 0 ? '0' : signed(v, 1)}</text>`;
    for (const r of series) if (!named.has(r)) s += `<path d="${path(r.v)}" fill="none" stroke="var(--ink-3)" stroke-width="1" opacity=".35"/>`;
    const labels = [];
    for (const r of named) {
      const v = r.v[r.v.length - 1];
      const color = v >= 0 ? 'var(--bull)' : 'var(--bear)';
      s += `<path d="${path(r.v)}" fill="none" stroke="${color}" stroke-width="2" stroke-linejoin="round"/><circle cx="${x(end)}" cy="${y(v)}" r="4" fill="${color}" stroke="var(--panel)" stroke-width="2"/>`;
      labels.push({ y: y(v) + 4, t: `${r.sec} ${signed(v)}%` });
    }
    labels.sort((a, b) => a.y - b.y);
    for (let i = 1; i < labels.length; i++) labels[i].y = Math.max(labels[i].y, labels[i - 1].y + 14);
    const over = labels.length ? labels[labels.length - 1].y - (H - 16) : 0;
    if (over > 0) for (let i = labels.length - 1; i >= 0; i--) labels[i].y = Math.min(labels[i].y, (i === labels.length - 1 ? H - 16 : labels[i + 1].y - 14));
    for (const l of labels) s += `<text x="${x(end) + 9}" y="${l.y}" style="fill:var(--ink)">${esc(l.t)}</text>`;
    const clock = m => `${String(Math.floor((555 + m) / 60)).padStart(2, '0')}:${String((555 + m) % 60).padStart(2, '0')}`;
    s += `<text x="34" y="${H - 6}">09:15</text><text x="${x(end)}" y="${H - 6}" text-anchor="end">${clock(end)}</text>`;
    s += `<line class="cross" y1="8" y2="${H - 22}" stroke="var(--ink-3)" visibility="hidden"/><rect class="flowhit" x="34" y="0" width="${pw}" height="${H - 20}" fill="transparent"/>`;
    const svg = `<svg class="chart" viewBox="0 0 ${W} ${H}" height="${H}" role="img" aria-label="Average percent move of each sector through the session">${s}</svg>`;
    flowSvg.at = ev => {
      const box = ev.currentTarget.getBoundingClientRect();
      const frac = Math.max(0, Math.min(1, (ev.clientX - box.left) / box.width));
      let i = 0;
      mins.forEach((m, j) => { if (Math.abs(m - frac * end) < Math.abs(mins[i] - frac * end)) i = j; });
      const ranked = [...series].sort((a, b) => b.v[i] - a.v[i]);
      const rows = ranked.length > 6 ? [...ranked.slice(0, 3), ...ranked.slice(-3)] : ranked;
      const cross = $('flow').querySelector('.cross');
      cross.setAttribute('x1', x(mins[i]));
      cross.setAttribute('x2', x(mins[i]));
      cross.setAttribute('visibility', 'visible');
      showTip(ev.clientX, ev.clientY, clock(mins[i]), rows.map(r => [r.sec, `${signed(r.v[i])}%`]));
    };
    return svg;
  }

  function lean(d) {
    if (!d.lean) return '';
    const mark = v => (v === null ? '…' : v > 0 ? '▲' : v < 0 ? '▼' : '■');
    const cls = d.lean.label === 'Bullish' ? 'up' : d.lean.label === 'Bearish' ? 'down' : '';
    return `<section class="panel lean"><span class="kick">MARKET LEAN</span><strong class="${cls}">${d.lean.label}</strong>
      <ul>${d.lean.votes.map(v => `<li><b class="${tone(v.vote)}">${mark(v.vote)}</b>${esc(v.text)}</li>`).join('')}</ul>
      <p class="muted" style="font-size:12px">What ${d.sessionLive ? "today's session shows so far" : `the ${day(d.session)} session showed`}. It is not a forecast.</p></section>`;
  }

  function side(d) {
    let done = [];
    try { done = JSON.parse(localStorage.getItem('ob_lessons') || '[]'); } catch { /* start from none */ }
    const total = 6;
    const count = Math.min(total, Array.isArray(done) ? done.length : 0);
    return `${lean(d)}
      <section class="panel"><header><h2>Start learning</h2><a href="/app/learning">All lessons →</a></header>
        <p style="margin-bottom:10px">How order blocks work and how to read this site.</p>
        <div class="bar"><i style="width:${(count / total) * 100}%"></i></div><p class="muted" style="margin-top:6px;font-size:12px">${count} of ${total} lessons done</p></section>
      <section class="panel actions"><a class="btn" href="/app/board">Open the Board</a><a class="btn" href="/app/trader">Open AI Trader</a><a class="btn" href="/app/community#new">Save a setup</a><a class="btn" href="/app/learning">Browse lessons</a><a class="btn" href="/app/feedback#new">Write feedback</a></section>`;
  }

  function posts(list) {
    return `<section class="panel"><header><h2>Community</h2><a href="/app/community">Open feed →</a></header>${
      list.length
        ? list.map(p => `<div class="post">${p.symbol ? `<b>${esc(p.symbol)}</b> ` : ''}${p.tag ? `<span class="tag">${esc(p.tag)}</span>` : ''}<p class="txt clamp">${esc(p.text)}</p></div>`).join('')
        : '<div class="empty">No setups saved yet.<br><a href="/app/community#new">Save your first setup</a></div>'
    }</section>`;
  }

  function render() {
    const d = data;
    greet(d.broker.name);
    $('notice').innerHTML = notice(d);
    const ms = window.NSEMarketHours?.getMarketStatus(new Date());
    const when = d.sessionLive
      ? `as of ${new Date(d.asOf).toLocaleTimeString('en-IN', { timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit' })}`
      : `at close, ${day(d.session)}`;
    const up = d.lean?.sectorsUp ?? 0;
    const down = d.lean?.sectorsDown ?? 0;
    const list = (arr, label) => arr.length ? arr.map(setup).join('') : `<div class="empty">No ${label} setups right now.</div>`;
    $('main').innerHTML = `
      <section class="panel">
        <header><span class="kick">MARKET DEPTH</span><span class="row"><span class="pill ${ms?.open ? 'open' : ''}">${ms ? esc(ms.open ? `Open · closes in ${ms.countdownText}` : `Closed · opens ${ms.targetTimeText}`) : 'NSE'}</span><span class="muted">${when}</span></span></header>
        <div class="sides"><div><div class="kick">BULLISH</div><b>${d.counts.bull}</b></div><div class="r"><div class="kick">BEARISH</div><b>${d.counts.bear}</b></div></div>
        <div id="depth"></div>
        <div class="setups"><div><div class="kick">TOP BULLISH</div>${list(d.top.bull, 'bullish')}</div><div><div class="kick" style="text-align:right">TOP BEARISH</div>${list(d.top.bear, 'bearish')}</div></div>
      </section>
      <div class="two">
        <section class="panel"><header><h2>Sectors now</h2><a href="/app/orderblock">Open Order Block →</a></header>
          <div class="sides"><div><div class="kick">SECTORS UP</div><b>${up}</b></div><div class="r"><div class="kick">SECTORS DOWN</div><b>${down}</b></div></div>
          <div class="secbar" aria-hidden="true">${d.sectors.map(s => `<i class="${tone(s.chg)}"></i>`).join('')}</div>
          <div class="kick" style="margin-bottom:6px">SECTOR FLOW · average % move</div><div id="flow"></div>
          <details class="data"><summary>All sectors as a table</summary><div class="scroll"><table class="t"><thead><tr><th>Sector</th><th>Average move</th><th>Stocks up</th></tr></thead><tbody>${d.sectors.map(s => `<tr><td>${esc(s.sec)}</td><td class="${tone(s.chg)}">${signed(s.chg)}%</td><td>${s.adv} of ${s.n}</td></tr>`).join('')}</tbody></table></div></details>
        </section>
        ${posts(d.posts)}
      </div>`;
    $('side').innerHTML = side(d);
    charts();
  }

  function charts() {
    if (!data || !$('depth')) return;
    $('depth').innerHTML = depthSvg(data);
    $('flow').innerHTML = flowSvg(data);
    $('depth').querySelectorAll('.hit').forEach(el => {
      el.addEventListener('pointermove', ev => {
        const k = Number(el.dataset.k);
        const bull = el.dataset.side === 'bull';
        const count = data.depth[el.dataset.side][k];
        showTip(ev.clientX, ev.clientY, k ? `${bull ? 'Up' : 'Down'} ${k}% or more` : bull ? 'All bullish' : 'All bearish', [['Stocks', String(count)], ['Share of list', `${Math.round((count / Math.max(1, data.counts.all)) * 100)}%`]]);
      });
      el.addEventListener('pointerleave', hideTip);
    });
    const hit = $('flow').querySelector('.flowhit');
    if (hit) {
      hit.addEventListener('pointermove', ev => flowSvg.at(ev));
      hit.addEventListener('pointerleave', () => {
        hideTip();
        $('flow').querySelector('.cross').setAttribute('visibility', 'hidden');
      });
    }
  }

  async function load() {
    if (loading) return;
    loading = true;
    lastLoad = Date.now();
    try {
      data = await api('/api/home');
      const open = page.querySelector('details.data')?.open;
      hideTip();
      render();
      if (open) page.querySelector('details.data').open = true;
    } catch (err) {
      $('notice').innerHTML = `<div class="banner bad"><span><b>Could not load market data.</b> ${esc(err.message)}. Trying again shortly.</span></div>`;
    } finally {
      loading = false;
    }
  }

  greet('');
  window.TraderHero.mount($('hero'));
  load();
  // the server pushes "state" on every price update: redraw at most every 5 seconds, and only when visible
  const refresh = () => { if (!document.hidden && Date.now() - lastLoad >= 5000) load(); };
  try {
    const live = new EventSource('/api/events');
    live.addEventListener('state', refresh);
    live.addEventListener('agent', () => document.hidden || dispatchEvent(new Event('tradely:agent')));
  } catch { /* the timer covers it */ }
  setInterval(() => { if (Date.now() - lastLoad >= 30000) refresh(); }, 5000);
  document.addEventListener('visibilitychange', refresh);
  let t;
  let width = innerWidth;
  addEventListener('resize', () => { if (innerWidth === width) return; width = innerWidth; clearTimeout(t); t = setTimeout(charts, 120); });
  document.addEventListener('click', ev => { if (ev.target.id === 'obRailToggle') setTimeout(charts, 260); });
})();
