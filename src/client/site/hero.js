/* The AI Trader card on Home and on the AI Trader page: on/off, the market clock, the user's margins and the balances. */
(function () {
  'use strict';
  const { esc, inr, tone, api } = window.OB;
  const rs = v => (v === null || v === undefined ? '—' : `${v < 0 ? '−' : ''}₹${inr(Math.abs(v), 2)}`);
  const pl = v => `<span class="${tone(v)}">${v > 0 ? '+' : ''}${rs(v)}</span>`;
  const WHY = { ENTRY: 'Bought by the AI Trader', TARGET: 'Profit margin reached', STOP: 'Loss margin reached', EOD: 'Closed at 15:15', CLAUDE: 'Closed early by Claude', MANUAL: 'Closed by you', LATE: 'Closed by Zerodha', OUTSIDE: 'Closed in Kite' };
  const why = o => (o.purpose === 'ENTRY' && o.strategy === 'manual' ? 'Bought by you' : WHY[o.purpose] || '');
  const IST = { timeZone: 'Asia/Kolkata' };
  const time = t => new Date(t).toLocaleTimeString('en-IN', { ...IST, hour: '2-digit', minute: '2-digit', hour12: false });
  const sec = t => new Date(t).toLocaleTimeString('en-IN', { ...IST, hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false });
  const date = t => new Date(t).toLocaleDateString('en-IN', { ...IST, day: 'numeric', month: 'short' });
  const pct = v => String(Math.round(v * 100) / 100);

  function clock(ms) {
    const s = Math.max(0, Math.floor(ms / 1000));
    const two = n => String(n).padStart(2, '0');
    const d = Math.floor(s / 86400);
    return `${d ? `${d}d ` : ''}${two(Math.floor(s / 3600) % 24)}:${two(Math.floor(s / 60) % 60)}:${two(s % 60)}`;
  }

  const sending = new Set(); // trades whose Sell now was just pressed
  const failed = new Map(); // trade id -> why its sale did not go out
  const sellRow = t => {
    const busy = t.selling || sending.has(t.id);
    return `<div class="hold-sell"><button type="button" class="btn sell-now" data-sell="${t.id}" ${busy ? 'disabled' : ''}>${busy ? 'Selling…' : t.dir > 0 ? 'Sell now' : 'Buy back now'}</button>${failed.has(t.id) ? `<small class="down" role="alert">${esc(failed.get(t.id))}</small>` : ''}</div>`;
  };
  document.addEventListener('click', async ev => { // works for the cards on Home and on the AI Trader page
    const btn = ev.target.closest?.('[data-sell]');
    if (!btn || btn.disabled) return;
    const id = Number(btn.dataset.sell);
    sending.add(id);
    failed.delete(id);
    btn.disabled = true;
    btn.textContent = 'Selling…';
    try {
      await api('/api/agent/sell', 'POST', { id });
      setTimeout(() => sending.delete(id), 3000); // by then the status itself says it
    } catch (err) {
      sending.delete(id);
      failed.set(id, err.message);
      setTimeout(() => failed.delete(id), 15000);
    }
  });

  // while a finger is on a Sell button its card must not be redrawn, or the tap would be lost
  let down = false;
  document.addEventListener('pointerdown', ev => { down = Boolean(ev.target.closest?.('[data-sell]')); });
  for (const e of ['pointerup', 'pointercancel']) document.addEventListener(e, () => setTimeout(() => (down = false), 80));
  const pressing = () => down;

  /** One held stock: its result, and where the price stands between the two selling prices. */
  function holdCard(t) {
    const [lo, hi] = [Math.min(t.stop, t.target), Math.max(t.stop, t.target)];
    const at = v => Math.max(0, Math.min(100, ((v - lo) / (hi - lo || 1)) * 100)).toFixed(1);
    const end = v => `<span class="${v === t.target ? 'up' : 'down'}">${rs(v)}<small>${v === t.target ? 'sells in profit' : 'sells in loss'}</small></span>`;
    return `<article class="hold"><div class="hold-top"><b>${esc(t.label)}</b><b>${pl(t.pnl)}</b></div>
      <div class="hold-top muted"><span>${inr(t.qty, 0)} ${t.dir > 0 ? 'bought' : 'sold short'} at ${rs(t.entry)}</span><span>now <b>${rs(t.last)}</b></span></div>
      <div class="track" role="img" aria-label="Price ${rs(t.last)}, between ${rs(lo)} and ${rs(hi)}"><u style="left:${at(t.entry)}%"></u><i class="${t.pnl >= 0 ? 'good' : 'poor'}" style="left:${at(t.last)}%"></i></div>
      <div class="hold-top ends">${end(lo)}${end(hi)}</div>${sellRow(t)}</article>`;
  }

  /** Draws into el. onChange runs after the user switched the trader or saved the margins. */
  function mount(el, { onChange = () => {}, brief = false } = {}) {
    el.classList.toggle('brief', brief); // the AI Trader page has its own list of positions and trades
    el.innerHTML = `<p class="live" id="hLive">Connecting…</p><section class="today" id="hDay" aria-label="Today"></section><div id="hHold" class="holds"></div><div id="hAllow"></div><div class="hero-grid">
      <section class="hero" aria-label="AI Trader">
        <p class="hero-title" id="hTitle">Loading…</p>
        <p class="hero-clock num" id="hClock" role="timer" aria-live="off">--:--:--</p>
        <p class="hero-sub" id="hSub"></p>
        <div class="dial" id="hDial"><button type="button" id="hPower" disabled><svg viewBox="0 0 24 24" aria-hidden="true" fill="currentColor"><path class="ic-pause" d="M7 5h3.500v14H7zM13.500 5H17v14h-3.500z"/><path class="ic-play" d="M8 5l11 7-11 7z"/></svg></button></div>
        <p class="hero-press" id="hPress" aria-hidden="true"></p>
      </section>
      <div class="hero-side">
        <section class="panel glow"><header><h2>Profit and loss margin</h2><span class="tag g">Real money</span></header>
          <form id="hForm" class="margins" novalidate>
            <label><span>Sell in profit at</span><span class="step up"><i>+</i><input name="profit_pct" type="number" inputmode="decimal" step="0.1" required><i>%</i></span></label>
            <label><span>Sell in loss at</span><span class="step down"><i>−</i><input name="loss_pct" type="number" inputmode="decimal" step="0.1" required><i>%</i></span></label>
            <button class="btn main">Save margins</button>
          </form>
          <p class="say" id="hSay" role="status"></p><p class="note" id="hNote"></p></section>
        <section class="panel wallet"><header><h2>Zerodha wallet</h2><span class="muted" id="hAsOf"></span></header>
          <p class="wallet-sum"><b id="hReal">—</b><span class="muted" id="hRealNote"></span></p>
          <div class="wallet-row" id="hFunds"></div></section>
      </div></div>
      <section class="panel fills"><header><h2>Buys and sells</h2><span class="tag g">Real money</span><a class="link" href="/app/trader#history">All trades</a></header>
        <div id="hFills"></div><p class="note" id="hSkills"></p></section>`;
    const $ = id => el.querySelector(`#${id}`);
    const put = (id, html) => { const x = $(id); if (x.shown !== html) x.innerHTML = x.shown = html; }; // redrawn every second: leave what did not change alone
    const form = $('hForm');
    let s = null;
    let test = null;
    let dirty = false;
    let tried = 0;
    let savedAt = 0;

    function words() {
      const p = Number(form.profit_pct.value);
      const l = Number(form.loss_pct.value);
      if (!(p > 0) || !(l > 0)) return '';
      return `A stock bought at ₹10 is sold at <b class="up">₹${inr(10 * (1 + p / 100), 2)}</b> in profit or at <b class="down">₹${inr(10 * (1 - l / 100), 2)}</b> in loss.`;
    }
    function tick() {
      if (!s) return;
      const left = s.market.next - Date.now();
      $('hClock').textContent = clock(left);
      if (left < -2000 && Date.now() - tried > 5000) { tried = Date.now(); load(); }
    }
    function draw() {
      const { market: m, accounts: a, account: p, settings: c } = s;
      const on = s.enabled && !s.blocked && !s.killed;
      const hold = s.open[0];
      el.querySelector('.hero').classList.toggle('off', !on);
      $('hTitle').textContent = s.blocked ? 'Runs on the server only' : s.killed ? 'Emergency stop is on' : !s.enabled ? 'AI Trader is off' : !a.zerodha.connected ? 'Waiting for Zerodha' : hold ? `Holding ${s.open.length > 1 ? `${s.open.length} stocks` : hold.label}` : m.open ? 'AI Trader is working' : 'AI Trader is ready';
      $('hSub').innerHTML = `${m.open ? 'until the market closes' : 'until the market opens'}<br><span>${hold ? `${pl(Math.round(s.open.reduce((x, t) => x + t.pnl, 0) * 100) / 100)} so far` : esc(s.blocked ? s.blocked : !s.enabled ? 'Press the button to let Claude trade with real money' : on && a.zerodha.connected && a.zerodha.orders_allowed && !m.open ? 'Starts by itself at 09:30, no approval needed' : s.activity)}</span>`;
      const btn = $('hPower');
      btn.disabled = Boolean(s.blocked);
      btn.setAttribute('aria-label', s.enabled ? 'Turn the AI Trader off' : 'Turn the AI Trader on');
      $('hDial').classList.toggle('on', s.enabled);
      $('hDial').style.setProperty('--done', m.open ? Math.max(0, Math.min(1, 1 - (m.next - Date.now()) / 22500000)) : 1);
      $('hPress').textContent = s.blocked ? '' : s.enabled ? 'Press to turn off' : 'Press to turn on';
      if (!dirty) for (const k of ['profit_pct', 'loss_pct']) {
        form[k].value = pct(c[k]);
        [form[k].min, form[k].max] = s.ranges[k];
      }
      if (!dirty) $('hSay').innerHTML = c.buy_rule === 'breakout' ? 'Not used now: the breakout rule sells at each trade’s own stop and target.' : c.exit_mode === 'percent' ? (c.buy_rule.startsWith('mix') ? 'For rising stocks; breakouts have their own stop and target. ' : '') + (Date.now() - savedAt < 8000 ? '<b>Saved for the next trade.</b> ' : '') + words() : 'Off now: each trade uses its setup’s own stop and target. Saving margins switches them on.';
      const row = test?.margins?.find(r => r.profit_pct === c.profit_pct && r.loss_pct === c.loss_pct);
      put('hNote', `${c.buy_rule === 'strength' && c.exit_mode === 'percent' && row ? `<b>Tested on ${test.sessions} past sessions: ₹10,000 became ₹${inr(10000 + row.all.net, 0)}</b> after charges. ` : ''}Prices are checked every 2 seconds, and everything is sold by ${esc(m.flat_by)}. A fast fall can sell lower than your margin.`);
      const f = a.zerodha.funds;
      const cells = l => l.map(([k, v]) => `<div><span class="muted">${k}</span><b>${v}</b></div>`).join('');
      $('hReal').textContent = f ? rs(f.net) : '—';
      $('hAsOf').textContent = f ? `Updated ${time(f.at)}` : '';
      put('hRealNote', f ? 'available. The AI Trader buys with this money.' : a.zerodha.connected ? 'Zerodha has not sent it yet.' : '<a class="btn small main" href="/app/settings">Log in with Zerodha</a>');
      put('hFunds', f ? cells([['Cash', rs(f.cash)], ['Opening', rs(f.opening)], ['Used today', rs(f.used)]]) : '');
      const d = s.today;
      const n = (k, word) => `${k} ${word}${k === 1 ? '' : 's'}`;
      const card = (cls, k, v, note) => `<div class="${cls}"><span>${k}</span><b>${v}</b><small>${note}</small></div>`;
      put('hDay', [
        card(`net ${d.net > 0 ? 'good' : d.net < 0 ? 'poor' : ''}`, 'Today’s result', pl(d.net), `${d.finished ? 'After tax and charges' : 'No finished trade yet'}${d.held ? `<br>${n(d.held, 'stock')} still held: ${pl(d.held_pnl)}` : ''}`),
        card('', 'Trades today', `${d.trades} <i>of ${c.max_trades}</i>`, `${d.finished} finished, ${d.held} held`),
        card('', 'Profit', `<span class="up">+${rs(d.profit)}</span>`, n(d.won, 'trade')),
        card('', 'Loss', `<span class="${d.loss ? 'down' : ''}">${rs(d.loss)}</span>`, n(d.lost, 'trade')),
        card('', 'Tax and charges', d.charges ? `−${rs(d.charges)}` : rs(0), 'STT, GST, brokerage and fees, estimated'),
      ].join(''));
      if (!down) put('hHold', s.open.map(holdCard).join(''));
      put('hFills', s.orders.length
        ? `<ul class="fill-list">${s.orders.slice(0, 10).map(o => `<li><span class="side ${o.side === 'BUY' ? 'buy' : 'sell'}">${o.side === 'BUY' ? 'Buy' : 'Sell'}</span><span class="what"><b>${esc(o.label)}</b><small>${inr(o.qty, 0)} at ${rs(o.price)}<em> · ${why(o)}</em></small></span><span class="why">${why(o)}</span><span class="res"><b>${o.net === null ? '' : pl(o.net)}</b><small>${date(o.at)}, ${time(o.at)}</small></span></li>`).join('')}</ul>`
        : `<div class="empty">No trades yet. ${on ? 'The first buy and its sale appear here by themselves.' : 'Turn the AI Trader on to start.'}</div>`);
      put('hSkills', `Claude uses ${c.skills.length} <a class="link" href="/app/skills">${c.skills.length === 1 ? 'skill' : 'skills'}</a> for its reviews. ${c.full_wallet ? 'The trader puts the whole wallet in one stock at a time.' : `By itself the trader buys only stocks under ${rs(c.max_price)}.`} It buys and sells without asking you, and passes when no setup is good enough.`);
      put('hAllow', !s.blocked && a.zerodha.connected && !a.zerodha.orders_allowed
        ? a.zerodha.developer.configured
          ? '<div class="banner bad"><span><b>Log in with Zerodha developer.</b> Zerodha ends this login every morning. The AI Trader cannot buy without it.</span><button type="button" class="btn small main" id="hAllowBtn">Log in</button></div>'
          : '<div class="banner bad"><span><b>Connect Zerodha developer.</b> It lets the AI Trader buy and sell without asking you each time. You set it up once, in Settings.</span><a class="btn small main" href="/app/settings#kiteSection">Set it up</a></div>' : '');
      tick();
    }
    let loading = false;
    let okAt = 0;
    async function load() {
      if (loading) return;
      loading = true;
      try {
        const fresh = await api('/api/agent/status');
        okAt = Date.now();
        if (s && !s.blocked && $('hPower').disabled) return; // the trader is being switched: that answer comes first
        s = fresh;
        draw();
      } catch (err) {
        $('hSub').textContent = `Could not load: ${err.message}`;
      } finally {
        loading = false;
        live();
      }
    }
    function live() {
      const ok = Date.now() - okAt < 6000;
      $('hLive').className = `live${ok ? ' ok' : ''}`;
      $('hLive').textContent = !okAt ? 'Connecting…' : ok ? `Live · ${sec(okAt)}` : `Not updating since ${sec(okAt)}. Trying again.`;
    }
    form.addEventListener('input', () => { dirty = true; $('hSay').className = 'say'; $('hSay').innerHTML = words(); });
    form.addEventListener('submit', async ev => {
      ev.preventDefault();
      const btn = form.querySelector('button');
      btn.disabled = true;
      try {
        s = await api('/api/agent/settings', 'POST', { exit_mode: 'percent', profit_pct: form.profit_pct.value, loss_pct: form.loss_pct.value });
        dirty = false;
        savedAt = Date.now();
        $('hSay').className = 'say';
        draw();
        onChange();
      } catch (err) {
        $('hSay').className = 'say down';
        $('hSay').textContent = err.message;
      }
      btn.disabled = false;
    });
    $('hAllow').addEventListener('click', async ev => {
      if (ev.target.id !== 'hAllowBtn') return;
      ev.target.disabled = true;
      ev.target.textContent = 'Asking Zerodha…';
      try {
        const r = await api('/api/agent/allow-orders', 'POST', {});
        if (r.url) location.href = r.url;
        else await load();
      } catch (err) {
        ev.target.disabled = false;
        ev.target.textContent = 'Try again';
        $('hSub').textContent = err.message;
      }
    });
    $('hPower').addEventListener('click', async () => {
      if (!s.enabled && !confirm(`Turn on trading with real money?\n\nClaude will buy and sell NSE stocks with the money in your Zerodha account, without asking you each time. You can lose money. In the past test, these rules lost money.\n\nWallet now: ${s.accounts.zerodha.funds ? rs(s.accounts.zerodha.funds.net) : 'not known'}. Loss limit a day: ${s.settings.daily_loss_pct}% of it.`)) return;
      $('hPower').disabled = true;
      try {
        s = await api('/api/agent/enabled', 'POST', { on: !s.enabled, real: true });
        onChange();
      } catch (err) {
        $('hSub').textContent = err.message;
      }
      draw();
    });
    load();
    api('/api/agent/backtest').then(t => { test = t; if (s) draw(); }).catch(() => {});
    setInterval(tick, 1000);
    setInterval(() => document.hidden || load(), 1000);
    document.addEventListener('visibilitychange', () => document.hidden || load());
    addEventListener('tradely:agent', load); // from the page's own live connection, or the chat: a browser allows only six per site
    return { load };
  }
  window.TraderHero = { mount, holdCard, pressing, pl };
})();
