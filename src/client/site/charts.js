(function () {
  'use strict';
  const { esc, inr, tone, api, page } = window.OB;
  const { px, pct, chartUrl, side, store, tags, notice, live, seg, toast } = window.Radar;
  const IST = 19800; // the axis shows Indian time
  let sym = (new URLSearchParams(location.search).get('s') || '').toUpperCase();
  let tf = store.get('tf', '5');
  let sessions = store.get('sessions', '2');
  let expiry = '';
  let data = null;
  let options = null;
  let optionsAt = 0;
  let symbols = null;
  let backtest = null;
  let held = null; // the stocks the trader holds, read every second

  const buttons = list => list.map(([v, t]) => `<button type="button" value="${v}">${t}</button>`).join('');
  page.innerHTML = `
    <div id="notice"></div>
    <div class="head"><div><h1 id="title">Charts</h1><p class="muted" id="sub"></p></div>
      <div class="tools"><span class="seg" id="tf" role="group" aria-label="Candle size">${buttons([['5', '5 min'], ['15', '15 min'], ['60', '1 hour']])}</span><span class="seg" id="sessions" role="group" aria-label="Days shown">${buttons([['1', '1 day'], ['2', '2 days'], ['5', '5 days'], ['10', '10 days']])}</span></div></div>
    <div id="held"></div>
    <div class="charts">
      <nav class="panel picker" aria-label="Symbols"><input id="find" placeholder="Search symbol" aria-label="Search symbol" autocomplete="off" spellcheck="false"><div class="list" id="list"></div></nav>
      <div class="stack" style="min-width:0"><section class="panel"><div id="chart" role="img" aria-label="Candlestick chart"></div>
        <div class="legend"><span><i style="background:var(--bull);opacity:.45"></i>Bullish block</span><span><i style="background:var(--bear);opacity:.45"></i>Bearish block</span><span id="zoneKey"><i style="background:var(--amber)"></i>Trade zone</span><span id="vwapKey"><i style="background:var(--vwap);height:2px;vertical-align:middle"></i>VWAP</span><span><i style="border-top:2px dashed var(--ink-3);height:0;vertical-align:middle"></i>Stops probably rest here</span></div></section>
        <section class="panel" id="options"></section></div>
      <aside class="aside" id="aside"></aside>
    </div>`;
  const $ = id => document.getElementById(id);

  // ---- the chart
  const css = name => getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  function fade(hex, a) {
    const n = parseInt(hex.slice(1), 16);
    return `rgba(${n >> 16}, ${(n >> 8) & 255}, ${n & 255}, ${a})`;
  }
  const colors = () => Object.fromEntries(['panel', 'ink', 'ink-2', 'ink-3', 'hair', 'bull', 'bear', 'amber', 'vwap'].map(k => [k, css(`--${k}`)]));

  /** Draws the order-block boxes behind the candles. */
  class Zones {
    constructor() { this.zones = []; }
    attached({ chart, series, requestUpdate }) { Object.assign(this, { chart, series, requestUpdate }); }
    detached() { this.chart = null; }
    set(z) { this.zones = z; this.requestUpdate?.(); }
    updateAllViews() {}
    paneViews() {
      const draw = target => target.useMediaCoordinateSpace(({ context: g, mediaSize }) => {
        if (!this.chart) return;
        const x = t => this.chart.timeScale().timeToCoordinate(t);
        for (const z of this.zones) {
          const x1 = x(z.from) ?? 0;
          const x2 = (z.to && x(z.to)) ?? mediaSize.width;
          const y1 = this.series.priceToCoordinate(z.top);
          const y2 = this.series.priceToCoordinate(z.bottom);
          if (y1 === null || y2 === null || x2 < 0) continue;
          const h = Math.max(2, y2 - y1);
          g.fillStyle = z.fill;
          g.fillRect(x1, y1, x2 - x1, h);
          g.strokeStyle = z.stroke;
          g.setLineDash(z.dash ? [4, 3] : []);
          g.strokeRect(Math.round(x1) + 0.5, Math.round(y1) + 0.5, Math.round(x2 - x1), Math.round(h));
          g.setLineDash([]);
          g.font = '600 11px "Inter Tight", system-ui, sans-serif';
          if (z.label && Math.min(x2, mediaSize.width) - Math.max(x1, 0) > g.measureText(z.label).width + 10) {
            g.fillStyle = z.text;
            g.fillText(z.label, Math.max(x1, 0) + 5, y1 + (h > 15 ? 12 : -4));
          }
        }
      });
      return [{ zOrder: () => 'bottom', renderer: () => ({ draw }) }];
    }
  }

  let ui = null;
  function ensureChart() {
    if (ui) return ui;
    const LC = window.LightweightCharts;
    const chart = LC.createChart($('chart'), { autoSize: true, timeScale: { timeVisible: true, secondsVisible: false, rightOffset: 6 }, rightPriceScale: { scaleMargins: { top: 0.08, bottom: 0.2 } } });
    const candles = chart.addCandlestickSeries({ borderVisible: false });
    const volume = chart.addHistogramSeries({ priceFormat: { type: 'volume' }, priceScaleId: 'vol', lastValueVisible: false, priceLineVisible: false });
    chart.priceScale('vol').applyOptions({ scaleMargins: { top: 0.84, bottom: 0 } });
    const vwap = chart.addLineSeries({ lineWidth: 2, priceLineVisible: false, lastValueVisible: false, crosshairMarkerVisible: false });
    const zones = new Zones();
    candles.attachPrimitive(zones);
    ui = { chart, candles, volume, vwap, zones, lines: [], shown: '' };
    return ui;
  }

  function drawChart() {
    const d = data;
    const u = ensureChart();
    const c = colors();
    u.chart.applyOptions({ layout: { background: { type: 'solid', color: c.panel }, textColor: c['ink-2'], fontFamily: '"Inter Tight", system-ui, sans-serif' }, grid: { vertLines: { color: c.hair }, horzLines: { color: c.hair } } });
    u.chart.timeScale().applyOptions({ borderColor: c.hair });
    u.chart.priceScale('right').applyOptions({ borderColor: c.hair });
    u.candles.applyOptions({ upColor: c.bull, downColor: c.bear, wickUpColor: c.bull, wickDownColor: c.bear });
    u.vwap.applyOptions({ color: c.vwap });
    u.candles.setData(d.candles.map(([t, open, high, low, close]) => ({ time: t + IST, open, high, low, close })));
    u.volume.setData(d.candles.map(([t, o, , , cl, v]) => ({ time: t + IST, value: v, color: fade(cl >= o ? c.bull : c.bear, 0.35) })));
    let day = null;
    let pv = 0;
    let vol = 0;
    const line = [];
    for (const [t, , h, l, cl, v] of d.candles) {
      const k = Math.floor((t + IST) / 86400);
      if (k !== day) { day = k; pv = 0; vol = 0; }
      pv += ((h + l + cl) / 3) * v;
      vol += v;
      if (vol) line.push({ time: t + IST, value: pv / vol });
    }
    u.vwap.setData(line);
    $('vwapKey').hidden = !line.length;
    $('zoneKey').hidden = !d.zone;
    const label = { fresh: 'not tested', tested: 'tested', broken: 'broken' };
    u.zones.set(d.order_blocks.map(o => {
      const trade = d.zone && o.t === d.zone.t && o.kind === d.zone.kind;
      const color = trade ? c.amber : o.kind === 'bull' ? c.bull : c.bear;
      return {
        trade, from: o.t + IST, to: o.broken_t ? o.broken_t + IST : null, top: o.top, bottom: o.bottom, dash: o.status === 'broken',
        fill: fade(color, trade ? 0.22 : o.status === 'broken' ? 0.05 : 0.14), stroke: fade(color, o.status === 'broken' ? 0.4 : 0.9), text: c.ink,
        label: o.status === 'broken' ? '' : `${trade ? 'Trade zone' : o.kind === 'bull' ? 'Bullish block' : 'Bearish block'}, ${label[o.status]}`,
      };
    }).sort((a, b) => a.trade - b.trade));
    u.lines.forEach(l => u.candles.removePriceLine(l));
    const add = (price, title, dashed) => u.candles.createPriceLine({ price, title, color: c['ink-3'], lineWidth: 1, lineStyle: dashed ? 2 : 0, axisLabelVisible: !dashed });
    const wide = innerWidth > 760;
    drawMine();
    u.lines = [add(d.resistance, wide ? 'Resistance' : 'R'), add(d.support, wide ? 'Support' : 'S'), ...d.liquidity.slice(0, 4).map(l => add(l.price, wide ? l.label : '', true))];
    const shown = `${d.symbol}|${tf}|${sessions}`;
    if (u.shown !== shown) u.chart.timeScale().fitContent();
    u.shown = shown;
  }

  // ---- the stocks you hold: their prices are read every second, about ten times as often as the rest
  const mine = () => held?.find(t => t.symbol === sym);

  /** Your own prices as lines: bought, and where it sells. */
  function drawMine() {
    if (!ui) return;
    const t = data && mine();
    const c = colors();
    const want = t ? [[t.entry, 'Bought', c.ink], [t.target, innerWidth > 760 ? 'Sells in profit' : 'Profit', c.bull], [t.stop, innerWidth > 760 ? 'Sells in loss' : 'Loss', c.bear]] : [];
    const key = JSON.stringify(want);
    if (ui.mineKey === key) return;
    ui.mineKey = key;
    (ui.mine || []).forEach(l => ui.candles.removePriceLine(l));
    ui.mine = want.map(([price, title, color]) => ui.candles.createPriceLine({ price, title, color, lineWidth: 2, lineStyle: 0, axisLabelVisible: true }));
  }

  /** The newest price moves the last candle, or starts the next one. */
  function moveCandle(t) {
    if (!data?.open || data.symbol !== t.symbol || !(t.last > 0) || !data.candles.length) return;
    data.ltp = t.last;
    drawTitle();
    const step = Number(tf) * 60;
    let c = data.candles[data.candles.length - 1];
    const now = Date.now() / 1000;
    if (now >= c[0] + 2 * step) return; // a gap: the next full load fills it
    if (now >= c[0] + step) data.candles.push(c = [c[0] + step, t.last, t.last, t.last, t.last, 0]);
    else data.candles[data.candles.length - 1] = c = [c[0], c[1], Math.max(c[2], t.last), Math.min(c[3], t.last), t.last, c[5]];
    ui?.candles.update({ time: c[0] + IST, open: c[1], high: c[2], low: c[3], close: c[4] });
  }

  let heldHtml = '';
  function drawHeld() {
    const t = mine();
    if (window.TraderHero.pressing()) return;
    const html = !held ? '' : !held.length ? '<div class="banner"><span>You hold no stock now. When the AI Trader buys one, its live chart opens here.</span></div>'
      : `${held.length > 1 || !t ? `<div class="seg scrollseg held-tabs" role="group" aria-label="Stocks you hold">${held.map(x => `<button type="button" value="${esc(x.symbol)}" aria-pressed="${x === t}">${esc(x.label)} ${window.TraderHero.pl(x.pnl)}</button>`).join('')}</div>` : ''}${t ? `<div class="holds">${window.TraderHero.holdCard(t)}</div>` : ''}`;
    if (html !== heldHtml) $('held').innerHTML = heldHtml = html;
  }

  async function readHeld() {
    const was = held?.map(t => t.symbol).join();
    held = (await api('/api/agent/status')).open;
    drawHeld();
    if (was !== undefined && was !== held.map(t => t.symbol).join()) drawList();
    const t = mine();
    if (t) moveCandle(t);
    drawMine();
  }
  $('held').addEventListener('click', ev => {
    const b = ev.target.closest('.held-tabs button');
    if (!b || b.value === sym) return;
    history.pushState(null, '', chartUrl(b.value));
    open(b.value);
  });

  // ---- the cards beside it
  function drawAside() {
    const d = data;
    const com = d.kind === 'commodity';
    const z = d.zone;
    const cls = side(d) === 'bull' ? 'up' : side(d) ? 'down' : '';
    const levels = [['Resistance', d.resistance], ['Next stops ahead', d.target_liquidity], ['Last price', d.ltp, 'now'], z && ['Trade zone', (z.top + z.bottom) / 2, 'ob', `${px(z.bottom)}–${px(z.top)}`], ['Support', d.support], ['Stops behind', d.stop_liquidity]]
      .filter(x => x && x[1] !== null).sort((a, b) => b[1] - a[1]);
    const zoneText = d.bias === 'choppy' ? 'Choppy: no clear direction, so no zone.' : !z ? 'No unbroken order block close enough. Wait for price to build one.' : d.in_zone ? 'Price is inside the zone now.' : `The zone is ${z.distance_pct}% away.`;
    const trend = v => (!v ? '—' : `${v.structure > 0 ? 'Up' : v.structure < 0 ? 'Down' : 'Flat'}${v.align > 0 ? ' ✓' : v.align < 0 ? ' ✗' : ''}`);
    const p = d.plan;
    const long = p?.direction === 'bull';
    const past = backtest?.ok && d.kind === 'stock' && backtest.all.plan.n ? `<p>In a test on ${backtest.sessions} past sessions, zone plans like this ${backtest.all.plan.avgR < 0 ? 'lost' : 'made'} ${Math.abs(backtest.all.plan.avgR)}× the risk on average after costs.</p>` : '';
    $('aside').innerHTML = `
      <section class="panel ${side(d)}"><header><h2>Strength</h2><b class="bias ${cls}">${esc(d.bias)}</b></header><div class="score"><b>${d.score}</b><span class="strength"><i style="width:${d.score}%"></i></span></div><div class="line" style="display:flex;flex-wrap:wrap;gap:6px;margin-top:10px">${tags(d)}</div></section>
      <section class="panel"><header><h2>Levels</h2></header><div class="kv">${levels.map(([k, v, c = '', text]) => `<span class="${c}">${k}</span><b>${text || px(v)}</b>`).join('')}</div><p>${zoneText}</p></section>
      <section class="panel"><header><h2>Reading</h2></header><div class="kv">
        <span>Futures positions</span><b>${d.oi ? `${esc(d.oi.label)} ${pct(d.oi.oi_chg)}` : '—'}</b><span>Last break</span><b>${d.structure > 0 ? 'Up' : d.structure < 0 ? 'Down' : '—'}</b>
        <span>15-minute trend</span><b>${trend(d.mtf['15m'])}</b><span>1-hour trend</span><b>${trend(d.mtf['1h'])}</b>
        ${d.has_volume ? `<span>Against VWAP</span><b class="${d.ltp > d.vwap ? 'up' : 'down'}">${d.ltp > d.vwap ? 'Above' : 'Below'} ${px(d.vwap)}</b><span>Volume today</span><b>${d.rvol.toFixed(1)}× usual</b>` : ''}
        <span>Move today</span><b>${Math.abs(d.norm_move).toFixed(1)}× a normal day</b></div>${d.trap ? `<p>${esc(d.trap.text)}.</p>` : ''}</section>
      ${p ? `<section class="panel"><header><h2>Plan, ${long ? 'buy' : 'sell'}</h2></header><div class="kv"><span>Entry</span><b>${px(p.entry)}</b><span>Stop</span><b class="down">${px(p.stop)}</b><span>Target</span><b class="up">${px(p.target)}</b><span>Reward for ₹1 of risk</span><b>₹${p.rr.toFixed(1)}</b></div>
        ${p.rr < 1 ? '<p>The reward is smaller than the risk from here. Wait for a better price.</p>' : ''}${past}</section>` : ''}`;
  }

  // ---- options
  async function loadOptions() {
    optionsAt = Date.now();
    const want = sym;
    let html;
    try {
      const r = await api(`/api/radar/options/${encodeURIComponent(want)}?expiry=${encodeURIComponent(expiry)}`);
      if (want !== sym) return;
      options = r.helper;
      const h = r.helper;
      const pick = r.expiries.length ? `<select id="expiry" aria-label="Expiry">${r.expiries.map(e => `<option value="${e}"${h?.expiry === e ? ' selected' : ''}>${window.OB.day(e)}</option>`).join('')}</select>` : '';
      const n0 = v => (v === null ? '—' : inr(v, v % 1 ? 1 : 0));
      html = `<header><h2>Options${h?.side ? `: ${h.side === 'CE' ? 'calls' : 'puts'}` : ''}</h2><span class="tools">${pick}</span></header>`;
      if (!h) html += `<div class="empty">${esc(r.note)}</div>`;
      else {
        html += `<div class="counts" style="flex-wrap:wrap"><span>Lot <b>${inr(h.lot_size, 0)}</b></span><span>Put to call ratio <b>${h.pcr ?? '—'}</b></span><span>Most puts at <b>${n0(h.oi_support)}</b></span><span>Most calls at <b>${n0(h.oi_resistance)}</b></span><span>${h.days_left} day${h.days_left === 1 ? '' : 's'} left</span></div>${h.warnings.map(w => `<p class="warn">${esc(w)}</p>`).join('')}`;
        if (h.candidates.length) {
          html += `<div class="scroll"><table class="t"><thead><tr><th>Strike</th><th>Price</th><th>Delta</th><th title="Implied volatility">IV</th><th>Entry</th><th>Stop</th><th>Target</th><th>Cost per lot</th><th>Risk per lot</th><th title="Lost per lot each day as time passes">Time decay a day</th></tr></thead><tbody>${h.candidates.map(c => `<tr class="${c.recommended ? 'rec' : ''}"><td><b>${n0(c.strike)}</b> <span class="muted" style="font-family:var(--f-ui)">${{ ITM: 'in the money', ATM: 'at the money', OTM: 'out of the money' }[c.tag]}</span></td><td>${px(c.ltp)}</td><td>${c.delta.toFixed(2)}</td><td>${c.iv === null ? '—' : `${c.iv}%`}</td><td>${px(c.entry)}</td><td class="down">${px(c.stop)}</td><td class="up">${px(c.target)}</td><td>₹${inr(c.cost_per_lot, 0)}</td><td>₹${inr(c.risk_per_lot, 0)}</td><td>₹${inr(Math.abs(c.theta_per_lot), 0)}</td></tr>`).join('')}</tbody></table></div>
            <p class="note">Highlighted: delta nearest 0.55, a balance between cost and how closely it follows the ${data?.kind === 'commodity' ? 'future' : data?.kind === 'index' ? 'index' : 'stock'}. Entry, stop and target are estimates if the move happens today.</p>`;
        }
      }
    } catch (err) {
      html = `<header><h2>Options</h2></header><div class="empty">${esc(err.message)}</div>`;
    }
    if (want === sym && document.activeElement?.id !== 'expiry') $('options').innerHTML = html;
  }
  $('options').addEventListener('change', ev => { if (ev.target.id === 'expiry') { expiry = ev.target.value; ev.target.blur(); loadOptions(); } });

  // ---- symbol list
  function drawList() {
    if (!symbols) return;
    const q = $('find').value.trim().toUpperCase();
    const link = r => `<a href="${chartUrl(r.symbol)}" data-sym="${esc(r.symbol)}"${r.symbol === sym ? ' aria-current="true"' : ''}><span>${esc(r.symbol)}</span><span class="${tone(r.change_pct)}">${pct(r.change_pct)}</span></a>`;
    const all = [...symbols.index, ...symbols.stock, ...symbols.commodity];
    const own = (held || []).map(t => symbols.stock.find(r => r.symbol === t.symbol) || { symbol: t.symbol });
    const top = b => symbols.stock.filter(r => r.bias === b).sort((x, y) => y.score - x.score).slice(0, 10);
    const found = all.filter(r => r.symbol.includes(q) || r.name?.toUpperCase().includes(q)).sort((a, b) => b.symbol.startsWith(q) - a.symbol.startsWith(q)).slice(0, 40);
    $('list').className = `list${q ? ' found' : ''}`;
    $('list').innerHTML = q
      ? found.map(link).join('') || '<div class="empty">No match</div>'
      : own.length ? `<div class="kick">Stocks you hold</div>${own.map(link).join('')}<p class="muted" style="margin:14px 6px;font-size:12px">Search to see any other stock.</p>`
      : [['Indices', symbols.index], ['Top bullish', top('bullish')], ['Top bearish', top('bearish')], ['MCX', symbols.commodity]].filter(x => x[1].length).map(([t, l]) => `<div class="kick">${t}</div>${l.map(link).join('')}`).join('');
  }
  $('find').addEventListener('input', drawList);
  $('find').addEventListener('keydown', ev => { if (ev.key === 'Enter') $('list').querySelector('a')?.click(); });
  $('list').addEventListener('click', ev => {
    const a = ev.target.closest('a');
    if (!a || ev.metaKey || ev.ctrlKey) return;
    ev.preventDefault();
    history.pushState(null, '', a.href);
    $('find').value = '';
    open(a.dataset.sym);
  });
  addEventListener('popstate', () => open((new URLSearchParams(location.search).get('s') || '').toUpperCase()));

  function drawTitle() {
    const d = data;
    const change = d.prev_close > 0 ? Math.round((d.ltp / d.prev_close - 1) * 10000) / 100 : d.change_pct;
    $('title').innerHTML = `${esc(d.symbol)} <span class="num">${px(d.ltp)}</span> <span class="num ${tone(change)}" style="font-size:16px">${pct(change)}</span>`;
  }

  let missing = false;
  async function load() {
    [symbols] = await Promise.all([api('/api/radar/symbols'), held ? null : readHeld().catch(() => {})]);
    if (!sym) sym = held?.[0]?.symbol || (symbols.index[0] || [...symbols.stock].sort((a, b) => b.score - a.score)[0] || symbols.commodity[0])?.symbol || '';
    drawList();
    const known = [...symbols.index, ...symbols.stock, ...symbols.commodity].some(r => r.symbol === sym);
    missing = !known;
    if (!known) {
      $('notice').innerHTML = notice(await api('/api/radar/status'));
      $('title').textContent = sym || 'Charts';
      $('sub').textContent = sym ? 'No candles for this symbol yet. The chart opens as soon as they load.' : 'Charts open as soon as the first candles load.';
      return;
    }
    const want = `${sym}|${tf}|${sessions}`;
    const d = await api(`/api/radar/chart/${encodeURIComponent(sym)}?tf=${tf}&sessions=${sessions}`);
    if (want !== `${sym}|${tf}|${sessions}`) return;
    data = d;
    $('notice').innerHTML = notice(d.status, d.kind === 'commodity' ? 'mcx' : 'nse');
    drawTitle();
    drawHeld();
    $('sub').textContent = [d.name !== d.symbol && d.name, d.sector, d.contract, d.lot_size && (d.kind === 'commodity' ? `₹${inr(d.lot_size, 0)} per point on one lot` : `lot of ${inr(d.lot_size, 0)}`)].filter(Boolean).join(' · ');
    document.title = `${d.symbol} · Tradely`;
    drawChart();
    drawAside();
    if (Date.now() - optionsAt > 30000) loadOptions();
  }
  live(load);
  let reading = false;
  setInterval(async () => {
    if (document.hidden || reading) return;
    reading = true;
    await readHeld().catch(() => {}); // the next second tries again
    reading = false;
  }, 1000);
  async function open(next) {
    sym = next;
    expiry = '';
    options = null;
    data = null;
    optionsAt = 0;
    $('options').innerHTML = '<div class="empty">Loading options…</div>';
    $('aside').innerHTML = '';
    drawList();
    await load().catch(err => toast(err.message, true));
    if (missing && ui) ui.candles.setData([]);
  }
  const redraw = () => load().catch(err => toast(err.message, true));
  seg($('tf'), tf, v => { tf = v; store.set('tf', v); redraw(); });
  seg($('sessions'), sessions, v => { sessions = v; store.set('sessions', v); redraw(); });
  api('/api/radar/backtest').then(b => { backtest = b; if (data) drawAside(); }).catch(() => {});
  new MutationObserver(() => { if (data) drawChart(); }).observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
})();
