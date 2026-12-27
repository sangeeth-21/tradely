/* The AI Trader card on Home and on the AI Trader page: on/off, the market clock, the user's margins and the balances. */
(function () {
  'use strict';
  const { esc, inr, tone, api } = window.OB;
  const rs = v => (v === null || v === undefined ? '—' : `${v < 0 ? '−' : ''}₹${inr(Math.abs(v), 2)}`);
  const pl = v => `<span class="${tone(v)}">${v > 0 ? '+' : ''}${rs(v)}</span>`;
  const pct = v => String(Math.round(v * 100) / 100);

  function clock(ms) {
    const s = Math.max(0, Math.floor(ms / 1000));
    const two = n => String(n).padStart(2, '0');
    const d = Math.floor(s / 86400);
    return `${d ? `${d}d ` : ''}${two(Math.floor(s / 3600) % 24)}:${two(Math.floor(s / 60) % 60)}:${two(s % 60)}`;
  }

  /** Draws into el. onChange runs after the user switched the trader or saved the margins. */
  function mount(el, { onChange = () => {} } = {}) {
    el.innerHTML = `<div class="hero-grid">
      <section class="hero" aria-label="AI Trader">
        <p class="hero-title" id="hTitle">Loading…</p>
        <p class="hero-clock num" id="hClock" role="timer" aria-live="off">--:--:--</p>
        <p class="hero-sub" id="hSub"></p>
        <div class="dial" id="hDial"><button type="button" id="hPower" disabled><svg viewBox="0 0 24 24" aria-hidden="true" fill="currentColor"><path class="ic-pause" d="M7 5h3.500v14H7zM13.500 5H17v14h-3.500z"/><path class="ic-play" d="M8 5l11 7-11 7z"/></svg></button></div>
        <p class="hero-press" id="hPress" aria-hidden="true"></p>
      </section>
      <div class="hero-side">
        <section class="panel glow"><header><h2>Profit and loss margin</h2><span class="tag g">Paper money</span></header>
          <form id="hForm" class="margins" novalidate>
            <label><span>Sell in profit at</span><span class="step up"><i>+</i><input name="profit_pct" type="number" inputmode="decimal" step="0.1" required><i>%</i></span></label>
            <label><span>Sell in loss at</span><span class="step down"><i>−</i><input name="loss_pct" type="number" inputmode="decimal" step="0.1" required><i>%</i></span></label>
            <button class="btn main">Save margins</button>
          </form>
          <p class="say" id="hSay" role="status"></p><p class="note" id="hNote"></p></section>
        <section class="panel balances"><div><span class="muted">Zerodha balance</span><b id="hReal">—</b><small id="hRealNote" class="muted"></small></div><div><span class="muted">Paper balance</span><b id="hPaper">—</b><small id="hDay" class="muted"></small></div></section>
      </div></div>`;
    const $ = id => el.querySelector(`#${id}`);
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
      $('hTitle').textContent = s.killed ? 'Emergency stop is on' : !s.enabled ? 'AI Trader is off' : !a.zerodha.connected ? 'Waiting for Zerodha' : hold ? `Holding ${hold.label}` : m.open ? 'AI Trader is working' : 'AI Trader is ready';
      $('hSub').innerHTML = `${m.open ? 'until the market closes' : 'until the market opens'}<br><span>${hold ? `${pl(hold.pnl)} so far` : esc(s.enabled ? s.activity : 'Press the button to let Claude trade')}</span>`;
      const btn = $('hPower');
      btn.disabled = Boolean(s.blocked);
      btn.setAttribute('aria-label', s.enabled ? 'Turn the AI Trader off' : 'Turn the AI Trader on');
      $('hDial').classList.toggle('on', s.enabled);
      $('hDial').style.setProperty('--done', m.open ? Math.max(0, Math.min(1, 1 - (m.next - Date.now()) / 22500000)) : 1);
      $('hPress').textContent = s.enabled ? 'Press to turn off' : 'Press to turn on';
      if (!dirty) for (const k of ['profit_pct', 'loss_pct']) {
        form[k].value = pct(c[k]);
        [form[k].min, form[k].max] = s.ranges[k];
      }
      if (!dirty) $('hSay').innerHTML = c.exit_mode === 'percent' ? (Date.now() - savedAt < 8000 ? '<b>Saved for the next trade.</b> ' : '') + words() : 'Off now: each trade uses its setup’s own stop and target. Saving margins switches them on.';
      const row = test?.margins?.find(r => r.profit_pct === c.profit_pct && r.loss_pct === c.loss_pct);
      $('hNote').innerHTML = `${c.exit_mode === 'percent' && row ? `<b>Tested on ${test.sessions} past sessions: ₹10,000 became ₹${inr(10000 + row.all.net, 0)}</b> after charges. ` : ''}Prices are checked every 2 seconds, and everything is sold by ${esc(m.flat_by)}. A fast fall can sell lower than your margin.${c.options ? ' Index options keep their own exits.' : ''}`;
      const f = a.zerodha.funds;
      $('hReal').textContent = f ? rs(f.net) : '—';
      $('hRealNote').innerHTML = f ? 'Read only' : a.zerodha.connected ? 'Zerodha has not sent it yet' : '<a class="link" href="/app/settings">Log in with Zerodha</a>';
      $('hPaper').textContent = rs(p.equity);
      $('hDay').innerHTML = `Today ${pl(p.day)}`;
      tick();
    }
    async function load() {
      try {
        s = await api('/api/agent/status');
        draw();
      } catch (err) {
        $('hSub').textContent = `Could not load: ${err.message}`;
      }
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
    $('hPower').addEventListener('click', async () => {
      $('hPower').disabled = true;
      try {
        s = await api('/api/agent/enabled', 'POST', { on: !s.enabled });
        onChange();
      } catch (err) {
        $('hSub').textContent = err.message;
      }
      draw();
    });
    load();
    api('/api/agent/backtest').then(t => { test = t; if (s) draw(); }).catch(() => {});
    setInterval(tick, 1000);
    setInterval(() => document.hidden || load(), 15000);
    addEventListener('tradely:agent', load); // from the page's own live connection, or the chat: a browser allows only six per site
    return { load };
  }
  window.TraderHero = { mount };
})();
