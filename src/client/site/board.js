(function () {
  'use strict';
  const { esc, inr, tone, api, page } = window.OB;
  const { px, pct, chartUrl, side, store, tags, row, notice, live, seg, toast } = window.Radar;
  const mcx = page.dataset.page === 'MCX';
  const PAGE = 20;
  const at = { bullish: 0, bearish: 0 };
  let data = null;
  let sector = '';
  let show = store.get('show', 'all');
  let group = store.get('group', '');
  let size = store.get('size', 'all');
  let phoneSide = 'bullish';
  let offers = null; // what the trader could buy now
  const buying = new Set();
  const rs = v => `₹${inr(v, 2)}`;

  const buttons = list => list.map(([v, t]) => `<button type="button" value="${v}">${t}</button>`).join('');
  page.innerHTML = `
    <div class="head"><div><h1>${mcx ? 'MCX commodities' : 'Board'}</h1><p class="muted">${mcx ? 'Near-month futures, ranked by setup strength.' : 'Every F&amp;O stock with a clear direction, strongest first. Choppy stocks are left out.'}</p></div>
      <div class="tools">${mcx
        ? `<span class="seg" id="group" role="group" aria-label="Commodity group">${buttons([['', 'All'], ['Energy', 'Energy'], ['Bullion', 'Bullion'], ['Base Metals', 'Base metals']])}</span><span class="seg" id="size" role="group" aria-label="Contract size">${buttons([['all', 'All sizes'], ['main', 'Main only']])}</span>`
        : `<span class="seg scrollseg" id="show" role="group" aria-label="Which setups">${buttons([['all', 'All setups'], ['both', 'Flow agrees'], ['zone', 'In zone'], ['low', 'Low price'], ['alerts', 'Alerts']])}</span><select id="sector" aria-label="Sector"><option value="">All sectors</option></select>`}</div></div>
    <div id="notice"></div><div id="buyNote"></div><div class="idx" id="idx"></div>
    <div class="head" style="margin-bottom:12px"><div class="counts" id="counts"></div><span class="seg phone" id="side" role="group" aria-label="Side">${buttons([['bullish', 'Bullish'], ['bearish', 'Bearish']])}</span></div>
    <div class="sides2"><section class="panel" id="bullish"></section><section class="panel" id="bearish"></section></div>
    <div id="choppy"></div>
    <p class="note">${mcx
      ? 'Mini and micro contracts follow the same commodity at a smaller size. “Per point” is the profit or loss on one lot when the price moves ₹1. The contract changes to the next month 3 days before expiry.'
      : 'Strength measures how one-sided the chart, volume and futures positions are now. It is not the chance of a winning trade: on past sessions it was right about half the time.'}</p>`;
  const $ = id => document.getElementById(id);

  const keep = r => (mcx ? (!group || r.sector === group) && (size === 'all' || r.main) : (!sector || r.sector === sector) && (show === 'all' || { both: r.both, zone: r.in_zone, low: r.ltp <= (offers?.low ?? 100), alerts: Boolean(data.alerts?.[r.symbol]) }[show]));
  const time = t => new Date(t).toLocaleTimeString('en-IN', { timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit', hour12: false });

  /** Under a stock: its alert, and on rising stocks the Buy button or why there is none. */
  function extra(r) {
    if (mcx) return '';
    const o = offers?.stocks[r.symbol];
    const a = show === 'alerts' && data.alerts[r.symbol];
    const picking = show === 'low' || show === 'alerts';
    const buy = !o ? '' : !o.why.length && o.qty
      ? `<button type="button" class="btn small main" data-buy="${esc(r.symbol)}" ${offers.waiting.length || buying.has(r.symbol) ? 'disabled' : ''}>${buying.has(r.symbol) ? 'Buying…' : `Buy ${inr(o.qty, 0)} for ${rs(o.cost)}`}</button>`
      : picking ? `<span>${esc(o.why.join('. '))}</span>` : '';
    return a || buy ? `<div class="buy-row">${a ? `<span><b>${time(a.t)}</b> ${esc(a.title)}</span>` : ''}${buy}</div>` : '';
  }

  function column(id, title) {
    const all = data[id].filter(keep);
    if (show === 'low' && !mcx) all.sort((a, b) => a.ltp - b.ltp);
    const pages = Math.max(1, Math.ceil(all.length / PAGE));
    at[id] = Math.min(at[id], pages - 1);
    const from = at[id] * PAGE;
    const rows = all.slice(from, from + PAGE);
    $(id).classList.toggle('off', phoneSide !== id);
    $(id).innerHTML = `<header><h2 class="${id === 'bullish' ? 'up' : 'down'}">${title}</h2><span class="muted">${all.length}</span></header>${
      rows.length ? rows.map((r, i) => row(r, from + i) + extra(r)).join('') : `<div class="empty">${mcx && !data.bullish.length && !data.bearish.length && !data.choppy.length ? 'MCX prices have not loaded from Zerodha yet.' : `No ${id} setups match right now.`}</div>`}${
      pages > 1 ? `<div class="pager"><button class="btn small" data-go="-1" data-side="${id}" ${at[id] ? '' : 'disabled'}>Previous</button><span>${from + 1}–${from + rows.length} of ${all.length}</span><button class="btn small" data-go="1" data-side="${id}" ${at[id] < pages - 1 ? '' : 'disabled'}>Next</button></div>` : ''}`;
  }

  function render() {
    if (!data) return;
    $('notice').innerHTML = notice(data.status, mcx ? 'mcx' : 'nse');
    const count = b => (Array.isArray(data[b]) ? data[b].filter(keep).length : data[b]);
    $('counts').innerHTML = `<span><b class="up">${count('bullish')}</b>bullish</span><span><b class="down">${count('bearish')}</b>bearish</span><span><b>${count('choppy')}</b>choppy</span>`;
    const first = show === 'low' && !mcx ? 'Cheapest' : 'Strongest';
    column('bullish', `${first} bullish`);
    column('bearish', `${first} bearish`);
    if (mcx) {
      const list = data.choppy.filter(keep);
      $('choppy').innerHTML = list.length ? `<h2 style="margin-top:22px">No clear setup</h2><div class="cards">${list.map(r => `<a href="${chartUrl(r.symbol)}"><b>${esc(r.symbol)}</b><span class="num">${px(r.ltp)}</span><span class="muted">₹${inr(r.lot_size, 0)} per point</span><span class="num ${tone(r.change_pct)}">${pct(r.change_pct)}</span></a>`).join('')}</div>` : '';
      return;
    }
    const about = { low: `Stocks up to ${rs(offers?.low ?? 100)} a share, ${offers ? 'one stock’s part of your wallet' : 'cheapest first'}.`, alerts: 'Stocks with a market alert today.' }[show];
    $('buyNote').innerHTML = about ? `<div class="banner"><span>${about} ${!offers ? '' : offers.waiting.length ? `<b>You cannot buy now:</b> ${esc(offers.waiting.join('. '))}.` : 'Only rising stocks can be bought. Your profit and loss margins apply.'}</span></div>` : '';
    $('idx').innerHTML = data.indices.map(r => `<a class="panel ${side(r)}" href="${chartUrl(r.symbol)}"><span class="line"><b class="big">${esc(r.name)}</b><b class="num">${px(r.ltp)}</b><span class="num ${tone(r.change_pct)}">${pct(r.change_pct)}</span></span>
      <span class="line"><b class="bias ${side(r) === 'bull' ? 'up' : side(r) ? 'down' : 'muted'}">${esc(r.bias)}${r.score ? ` ${r.score}` : ''}</b>${tags(r)}<span class="muted">${r.zone ? `Zone <b class="num">${px(r.zone.bottom)}–${px(r.zone.top)}</b>` : `Support <b class="num">${px(r.support)}</b> · Resistance <b class="num">${px(r.resistance)}</b>`}</span></span></a>`).join('');
    const names = [...new Set([...data.bullish, ...data.bearish].map(r => r.sector))].sort();
    if (sector && !names.includes(sector)) names.push(sector);
    const html = `<option value="">All sectors</option>${names.map(s => `<option${s === sector ? ' selected' : ''}>${esc(s)}</option>`).join('')}`;
    if ($('sector') !== document.activeElement && $('sector').innerHTML !== html) $('sector').innerHTML = html;
  }

  const refilter = () => { at.bullish = at.bearish = 0; render(); };
  if (mcx) {
    seg($('group'), group, v => { group = v; store.set('group', v); refilter(); });
    seg($('size'), size, v => { size = v; store.set('size', v); refilter(); });
  } else {
    seg($('show'), show, v => { show = v; store.set('show', v); refilter(); });
    $('sector').addEventListener('change', ev => { sector = ev.target.value; refilter(); });
  }
  seg($('side'), phoneSide, v => { phoneSide = v; render(); });
  page.addEventListener('click', async ev => {
    const buy = ev.target.closest('[data-buy]');
    if (buy) {
      const sym = buy.dataset.buy;
      const o = offers.stocks[sym];
      if (!confirm(`Buy ${o.qty} ${sym} for about ${rs(o.cost)} with real money?\n\nIt is sold by itself at about ${rs(o.target)} in profit or ${rs(o.stop)} in loss, and by 15:15 at the latest.`)) return;
      buying.add(sym);
      render();
      try {
        const r = await api('/api/agent/buy', 'POST', { symbol: sym });
        toast(`Bought ${r.qty} ${sym} at ${rs(r.entry)}.`);
      } catch (err) {
        toast(err.message, true);
      }
      buying.delete(sym);
      offers = await api('/api/agent/offers').catch(() => offers);
      render();
      return;
    }
    const b = ev.target.closest('[data-go]');
    if (!b) return;
    at[b.dataset.side] += Number(b.dataset.go);
    render();
    $(b.dataset.side).scrollIntoView({ block: 'start' });
  });
  live(async () => {
    [data, offers] = await Promise.all([api(mcx ? '/api/radar/mcx' : '/api/radar/board'), mcx ? null : api('/api/agent/offers').catch(() => null)]);
    render();
  });
})();
