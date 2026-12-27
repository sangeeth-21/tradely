(function () {
  'use strict';
  const OB = window.OB;
  const { esc, inr, signed, tone, api, page } = OB;
  const px = (v, d = 2) => (v === null || v === undefined ? '—' : inr(v, d));
  const pct = v => (v === null || v === undefined ? '—' : `${signed(v)}%`);
  const chartUrl = s => `/app/charts?s=${encodeURIComponent(s)}`;
  const side = r => (r.bias === 'bullish' ? 'bull' : r.bias === 'bearish' ? 'bear' : '');
  const store = {
    get(k, d) { try { return JSON.parse(localStorage.getItem(`ob_radar_${k}`)) ?? d; } catch { return d; } },
    set(k, v) { try { localStorage.setItem(`ob_radar_${k}`, JSON.stringify(v)); } catch { /* private mode */ } },
  };

  function tags(r) {
    const out = [];
    const add = (cls, text, title = '') => out.push(`<span class="tag ${cls}"${title ? ` title="${esc(title)}"` : ''}>${esc(text)}</span>`);
    if (r.in_zone) add('a', 'In zone', 'Price is inside the order block now');
    if (r.both) add(r.bias === 'bullish' ? 'g' : 'r', 'Flow agrees', `The Order Block terminal reads this stock the same way (${r.flow.agree} of ${r.flow.checks} order-flow checks)`);
    if (r.trap) add(r.trap.dir > 0 ? 'g' : 'r', 'Trap', r.trap.text);
    if (r.oi && r.oi.label !== 'OI flat') add(r.oi.label === 'Long buildup' || r.oi.label === 'Short covering' ? 'g' : 'r', r.oi.label, `Futures open interest ${pct(r.oi.oi_chg)}`);
    if (r.rvol >= 1.5) add('', `Vol ${r.rvol.toFixed(1)}×`, 'Volume against the same time on earlier days');
    for (const [k, v] of Object.entries(r.mtf || {})) if (v?.align) add(v.align > 0 ? 'g' : 'r', `${k} ${v.align > 0 ? '✓' : '✗'}`, `The ${k} chart ${v.align > 0 ? 'agrees' : 'disagrees'}`);
    if (r.htf_confluence?.length) add('a', 'Bigger zone', `The zone overlaps a ${r.htf_confluence.join(' and ')} order block`);
    return out.join('');
  }

  function row(r, i) {
    const com = r.kind === 'commodity';
    return `<a class="radar-row ${side(r)}" href="${chartUrl(r.symbol)}">
      <span class="rk">${i + 1}</span><span><span class="sym">${esc(r.symbol)}</span> <span class="sec">${esc(r.sector)}${com ? ` · ₹${inr(r.lot_size, 0)} per point` : ''}</span></span>
      <span class="px">${px(r.ltp)} <span class="${tone(r.change_pct)}">${pct(r.change_pct)}</span></span>
      <span class="line"><span class="strength"><i style="width:${r.score}%"></i></span><b class="num" title="Strength, 0 to 100">${r.score}</b>${tags(r)}</span>
      <span class="lv"><span>Resistance <b>${px(r.resistance)}</b></span><span>Zone <b class="${r.zone ? 'gold' : ''}">${r.zone ? `${px(r.zone.bottom)}–${px(r.zone.top)}` : '—'}</b></span><span>Support <b>${px(r.support)}</b></span><span title="Where stops probably rest behind the trade">Stops near <b>${px(r.stop_liquidity)}</b></span></span></a>`;
  }

  /** Says plainly when the data is sample data, still loading, or not updating. */
  function notice(s, market = 'nse') {
    const box = (text, extra = '', cls = '') => `<div class="banner ${cls}"><span>${text}</span>${extra}</div>`;
    const login = '<a class="btn small main" href="/app/settings">Log in with Zerodha</a>';
    if (s.sample) return box('<b>Sample data.</b> These prices are simulated so you can try the page.', login);
    if (!s.connected) return box('<b>Zerodha is not connected.</b> Prices have stopped updating.', login, 'bad');
    if (market === 'nse' && s.ready < s.total) return box(`<b>Loading past candles: ${s.ready} of ${s.total} stocks ready.</b> The biggest movers come first. This takes about 4 minutes, once a day.`);
    if (market === 'mcx' && !s.mcx_open) return box(`MCX is closed. This is its last session. Trading hours are ${esc(s.mcx_hours)} IST.`);
    if (market === 'nse' && !s.nse_open) return box(`NSE is closed. This is the ${esc(OB.day(s.session))} session.`);
    return s.error ? box(esc(s.error), '', 'bad') : '';
  }

  /** Loads now, on every scan the server announces, and on a slow timer in case the stream drops. */
  function live(load) {
    let busy = false;
    let at = 0;
    const run = async () => {
      if (busy) return;
      busy = true;
      at = Date.now();
      try {
        await load();
        document.getElementById('radarError')?.remove();
      } catch (err) {
        let el = document.getElementById('radarError');
        if (!el) {
          el = document.createElement('div');
          el.id = 'radarError';
          el.className = 'banner bad';
          page.prepend(el);
        }
        el.textContent = `Could not load this page's data: ${err.message}. Trying again shortly.`;
      } finally {
        busy = false;
      }
    };
    const refresh = () => { if (!document.hidden && Date.now() - at > 3000) run(); };
    run();
    try { new EventSource('/api/events').addEventListener('radar', refresh); } catch { /* the timer covers it */ }
    setInterval(() => { if (Date.now() - at > 20000) refresh(); }, 5000);
    document.addEventListener('visibilitychange', refresh);
    return run;
  }

  function seg(el, value, onPick) {
    const show = v => el.querySelectorAll('button').forEach(b => b.setAttribute('aria-pressed', String(b.value === v)));
    show(value);
    el.addEventListener('click', ev => {
      const b = ev.target.closest('button');
      if (!b) return;
      show(b.value);
      onPick(b.value);
    });
  }

  let toastTimer;
  function toast(text, bad = false) {
    let el = document.getElementById('pageToast');
    if (!el) {
      el = document.createElement('div');
      el.id = 'pageToast';
      el.className = 'alert-toast';
      el.setAttribute('role', 'status');
      document.body.append(el);
    }
    el.textContent = text;
    el.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => (el.hidden = true), bad ? 7000 : 3500);
  }

  window.Radar = { px, pct, chartUrl, side, store, tags, row, notice, live, seg, toast, api };
})();
