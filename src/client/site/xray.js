(function () {
  'use strict';
  const { esc, tone, api, page, showTip, hideTip } = window.OB;
  const { pct, chartUrl, notice, live } = window.Radar;
  let data = null;
  page.innerHTML = `<div class="head"><div><h1>X-Ray</h1><p class="muted">The whole F&amp;O market on one map.</p></div></div><div id="notice"></div><div class="stats" id="stats"></div>
    <div class="xray"><section class="panel"><header><h2>Every stock</h2><span class="muted" style="font-size:12px">Right: up today. Higher: stronger bullish setup. Lower: stronger bearish.</span></header><div id="map"></div></section>
    <section class="panel"><header><h2>Sectors</h2><span class="muted" style="font-size:12px">Average move today</span></header><div id="sectors"></div></section></div>`;
  const $ = id => document.getElementById(id);

  function map() {
    const pts = data.points;
    if (!pts.length) return ($('map').innerHTML = '<div class="empty">No stocks analysed yet.</div>');
    const W = Math.max(300, $('map').clientWidth);
    const H = Math.max(320, Math.min(540, W * 0.7));
    const max = Math.max(1, ...pts.map(p => Math.abs(p.change_pct))) * 1.06;
    const x = v => 38 + ((v + max) / (2 * max)) * (W - 56);
    const y = v => 12 + ((100 - v) / 200) * (H - 42);
    const val = p => (p.bias === 'bullish' ? p.score : p.bias === 'bearish' ? -p.score : 0);
    let s = '';
    for (const v of [-100, -50, 0, 50, 100]) s += `<line x1="38" x2="${W - 18}" y1="${y(v)}" y2="${y(v)}" stroke="var(${v ? '--hair' : '--ink-3'})"/><text x="31" y="${y(v) + 4}" text-anchor="end">${Math.abs(v)}</text>`;
    const step = [0.5, 1, 2, 5, 10].find(k => max / k <= (W < 520 ? 3 : 5)) || 20;
    for (let v = -Math.floor(max / step) * step; v <= max; v += step) s += `<line y1="12" y2="${H - 30}" x1="${x(v)}" x2="${x(v)}" stroke="var(${v ? '--hair' : '--ink-3'})"/><text x="${x(v)}" y="${H - 12}" text-anchor="middle">${v > 0 ? '+' : ''}${v}%</text>`;
    const boxes = [];
    let labels = '';
    for (const p of [...pts].sort((a, b) => Math.abs(val(a)) - Math.abs(val(b)))) {
      s += `<circle class="dot" data-sym="${esc(p.symbol)}" cx="${x(p.change_pct).toFixed(1)}" cy="${y(val(p)).toFixed(1)}" r="${p.bias === 'choppy' ? 3 : 5}" fill="var(${p.bias === 'bullish' ? '--bull' : p.bias === 'bearish' ? '--bear' : '--ink-3'})" fill-opacity="${p.bias === 'choppy' ? 0.5 : 0.8}"/>`;
    }
    for (const p of [...pts].sort((a, b) => Math.abs(val(b)) - Math.abs(val(a))).slice(0, 24)) {
      const w = p.symbol.length * 7;
      const left = x(p.change_pct) + 8 + w > W;
      const b = { x: left ? x(p.change_pct) - 8 - w : x(p.change_pct) + 8, y: y(val(p)), w };
      if (boxes.length >= 12 || boxes.some(o => Math.abs(o.y - b.y) < 13 && b.x < o.x + o.w && o.x < b.x + b.w)) continue;
      boxes.push(b);
      labels += `<text x="${b.x}" y="${b.y + 4}" style="fill:var(--ink)" pointer-events="none">${esc(p.symbol)}</text>`;
    }
    $('map').innerHTML = `<svg class="chart" viewBox="0 0 ${W} ${H}" height="${H}" role="img" aria-label="Each stock by today's move and setup strength">${s}${labels}</svg>`;
  }
  $('map').addEventListener('pointermove', ev => {
    const p = data?.points.find(q => q.symbol === ev.target.dataset.sym);
    if (p) showTip(ev.clientX, ev.clientY, p.symbol, [['Sector', p.sector], ['Today', pct(p.change_pct)], ['Setup', p.score ? `${p.bias} ${p.score}` : p.bias]]);
    else hideTip();
  });
  $('map').addEventListener('pointerleave', hideTip);
  $('map').addEventListener('click', ev => { if (ev.target.dataset.sym) location.href = chartUrl(ev.target.dataset.sym); });

  function render() {
    const { breadth: b, sectors, status } = data;
    $('notice').innerHTML = notice(status);
    const all = b.bullish + b.choppy + b.bearish || 1;
    const lead = sectors[0];
    const lag = sectors[sectors.length - 1];
    $('stats').innerHTML = `<div class="panel"><span class="muted">Stocks up / down</span><b><span class="up">${b.advancing}</span> / <span class="down">${b.declining}</span></b></div>
      <div class="panel"><span class="muted">Bullish, choppy, bearish setups</span><b><span class="up">${b.bullish}</span> · ${b.choppy} · <span class="down">${b.bearish}</span></b><div class="breadth" aria-hidden="true"><i style="width:${(b.bullish / all) * 100}%;background:var(--bull)"></i><i style="width:${(b.choppy / all) * 100}%;background:var(--ink-3)"></i><i style="width:${(b.bearish / all) * 100}%;background:var(--bear)"></i></div></div>
      <div class="panel"><span class="muted">Leading sector</span><b>${lead ? `${esc(lead.sector)} <span class="${tone(lead.avg_change)}">${pct(lead.avg_change)}</span>` : '—'}</b></div>
      <div class="panel"><span class="muted">Lagging sector</span><b>${lag ? `${esc(lag.sector)} <span class="${tone(lag.avg_change)}">${pct(lag.avg_change)}</span>` : '—'}</b></div>`;
    const max = Math.max(0.5, ...sectors.map(s => Math.abs(s.avg_change)));
    $('sectors').innerHTML = sectors.map(s => `<div class="sec-row"><span>${esc(s.sector)}</span><span class="track"><i style="${s.avg_change >= 0 ? 'left' : 'right'}:50%;width:${(Math.abs(s.avg_change) / max) * 50}%;background:var(${s.avg_change >= 0 ? '--bull' : '--bear'})"></i></span><span class="num ${tone(s.avg_change)}">${pct(s.avg_change)}</span><small>${s.n} stock${s.n === 1 ? '' : 's'}: ${s.bullish} bullish, ${s.bearish} bearish, ${s.choppy} choppy</small></div>`).join('') || '<div class="empty">No sectors yet.</div>';
    map();
  }
  live(async () => { data = await api('/api/radar/xray'); render(); });
  let t;
  let width = innerWidth;
  addEventListener('resize', () => { if (innerWidth === width) return; width = innerWidth; clearTimeout(t); t = setTimeout(() => data && map(), 120); });
  document.addEventListener('click', ev => { if (ev.target.id === 'obRailToggle') setTimeout(() => data && map(), 260); });
})();
