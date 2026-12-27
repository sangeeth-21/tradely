(function () {
  'use strict';
  const { esc, inr, money, tone, api, page, confirmDelete } = window.OB;
  const { px, chartUrl, live, toast } = window.Radar;
  page.innerHTML = `<div class="head"><div><h1>Paper trading</h1><p class="muted">Practise with simulated trades. No real order is ever placed.</p></div><a class="btn" href="/app/charts">Open a trade from a chart</a></div><div id="notice"></div><div class="stats" id="stats"></div>
    <div class="stack"><section class="panel"><header><h2>Open and waiting</h2><span class="muted" style="font-size:12px" id="eod"></span></header><div class="scroll" id="open"></div></section>
    <div class="paper2"><section class="panel"><header><h2>Finished</h2></header><div class="scroll" id="done"></div></section><section class="panel"><header><h2>Running P&amp;L</h2></header><div id="curve"></div><p class="muted" id="exits" style="font-size:12px;margin-top:8px"></p></section></div></div>
    <p class="note">Trades fill at the last price seen, about every 10 seconds for stocks and 30 for indices, MCX and options. Stops and targets follow the stock, index or commodity; an option closes at its own price then. Charges and slippage are not included, so real results would be lower.</p>`;
  const $ = id => document.getElementById(id);
  const when = t => new Date(t).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', hour12: false });
  const WHY = { TARGET: 'Target hit', STOP: 'Stop hit', EOD: 'Squared off', MANUAL: 'Closed by you' };
  const name = r => `<a href="${chartUrl(r.symbol)}"><b>${esc(r.label)}</b></a>${r.sample ? ' <span class="tag" title="Opened on sample prices">sample</span>' : ''}`;

  function curve(pts) {
    if (pts.length < 2) return '<div class="empty">The curve appears after two finished trades.</div>';
    const W = Math.max(260, $('curve').clientWidth);
    const H = 160;
    const vals = [0, ...pts.map(p => p.value)];
    const lo = Math.min(...vals);
    const hi = Math.max(...vals);
    const x = i => 8 + (i / (vals.length - 1)) * (W - 90);
    const y = v => 12 + ((hi - v) / (hi - lo || 1)) * (H - 24);
    const last = vals[vals.length - 1];
    return `<svg class="chart" viewBox="0 0 ${W} ${H}" height="${H}" role="img" aria-label="Running profit and loss, now ${money(last)}"><line x1="8" x2="${W - 82}" y1="${y(0)}" y2="${y(0)}" stroke="var(--ink-3)" stroke-dasharray="2 3"/><path d="${vals.map((v, i) => `${i ? 'L' : 'M'}${x(i)} ${y(v)}`).join('')}" fill="none" stroke="var(${last >= 0 ? '--bull' : '--bear'})" stroke-width="2" stroke-linejoin="round"/><text x="${W - 76}" y="${y(last) + 4}" style="fill:var(--ink)">${money(last)}</text></svg>`;
  }

  const load = async () => {
    const d = await api('/api/radar/paper');
    if (page.querySelector('[data-armed]')) return; // a delete is waiting for its second click
    const s = d.stats;
    $('notice').innerHTML = d.status.sample ? '<div class="banner"><span><b>Sample data.</b> New paper trades use simulated prices until you log in to Zerodha.</span></div>'
      : !d.status.connected ? '<div class="banner bad"><span><b>Zerodha is not connected.</b> Open trades are paused until prices return.</span><a class="btn small main" href="/app/settings">Log in with Zerodha</a></div>' : '';
    $('stats').innerHTML = [
      ['Open P&L', `<b class="${tone(s.unrealised)}">${money(s.unrealised)}</b>`], ['Finished P&L', `<b class="${tone(s.realised)}">${money(s.realised)}</b>`], ['Finished trades', `<b>${s.closed}</b>`],
      ['Win rate', `<b>${s.win_rate === null ? '—' : `${s.win_rate}%`}</b>`], ['Profit factor', `<b>${s.profit_factor ?? '—'}</b>`],
    ].map(([k, v]) => `<div class="panel"><span class="muted">${esc(k)}</span>${v}</div>`).join('');
    $('eod').innerHTML = d.eod ? 'Squared off at 15:20 (NSE) and 10 minutes before MCX closes' : 'Not squared off at the close';
    const active = d.rows.filter(r => r.status === 'OPEN' || r.status === 'PENDING');
    const done = d.rows.filter(r => r.status === 'CLOSED' || r.status === 'CANCELLED');
    const cell = (r, v) => `<td class="${tone(v)}">${v === null ? '—' : money(v)}</td>`;
    $('open').innerHTML = active.length ? `<table class="t"><thead><tr><th>Trade</th><th class="l">Side</th><th>Qty</th><th>Filled at</th><th>Now</th><th>P&amp;L</th><th>Underlying</th><th>Stop</th><th>Target</th><th></th></tr></thead><tbody>${active.map(r => `<tr><td>${name(r)}</td><td class="l">${r.side === 'LONG' ? 'Buy' : 'Sell'}</td><td>${inr(r.qty, 0)}</td><td>${r.status === 'PENDING' ? `waiting for ${px(r.u_entry)}` : px(r.fill_price)}</td><td>${r.status === 'PENDING' ? '—' : px(r.last_price)}</td>${cell(r, r.pnl)}<td title="Price of ${esc(r.symbol)}">${px(r.u_ltp)}</td><td>${px(r.u_stop)}</td><td>${px(r.u_target)}</td><td><button class="btn small" data-close="${r.id}">${r.status === 'PENDING' ? 'Cancel' : 'Close'}</button></td></tr>`).join('')}</tbody></table>`
      : '<div class="empty">No paper trades open. Pick a stock on the Board, open its chart, and place one from the card beside it.</div>';
    $('done').innerHTML = done.length ? `<table class="t"><thead><tr><th>Trade</th><th>Finished</th><th>In</th><th>Out</th><th>P&amp;L</th><th class="l">Why</th><th></th></tr></thead><tbody>${done.map(r => `<tr><td>${name(r)}</td><td>${when(r.exit_at)}</td><td>${px(r.fill_price)}</td><td>${px(r.exit_price)}</td>${cell(r, r.pnl)}<td class="l">${esc(r.status === 'CANCELLED' && r.exit_reason === 'MANUAL' ? 'Cancelled by you' : WHY[r.exit_reason] || r.exit_reason)}</td><td><button class="btn small" data-del="${r.id}">Delete</button></td></tr>`).join('')}</tbody></table>`
      : '<div class="empty">Nothing finished yet.</div>';
    $('curve').innerHTML = curve(s.curve);
    $('exits').textContent = Object.entries(s.exits).map(([k, n]) => `${WHY[k] || k}: ${n}`).join(' · ');
  };
  const run = live(load);
  page.addEventListener('click', async ev => {
    const { close, del } = ev.target.dataset;
    const act = async (url, method, text) => {
      try {
        await api(url, method);
        delete ev.target.dataset.armed;
        toast(text);
      } catch (err) {
        toast(err.message, true);
      }
      run();
    };
    if (close) act(`/api/radar/paper/${close}/close`, 'POST', ev.target.textContent === 'Cancel' ? 'Order cancelled.' : 'Paper trade closed.');
    if (del) confirmDelete(ev.target, () => act(`/api/radar/paper/${del}`, 'DELETE', 'Deleted.'));
  });
})();
