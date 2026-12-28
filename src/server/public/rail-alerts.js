/* The bell in the sidebar: zone, trap, top-5 and trade alerts from the radar, on every page. */
(function () {
  'use strict';
  const rail = document.querySelector('#obSideRail .rail-bottom');
  if (!rail) return;
  const esc = v => String(v ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
  const pref = (k, d) => { try { return JSON.parse(localStorage.getItem(k)) ?? d; } catch { return d; } };
  const save = (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* private mode */ } };

  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'rail-bell';
  btn.setAttribute('aria-label', 'Alerts');
  btn.setAttribute('aria-expanded', 'false');
  btn.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M18 9a6 6 0 0 0-12 0c0 6-3 8-3 8h18s-3-2-3-8M13.700 20.500a2 2 0 0 1-3.400 0"/></svg><span class="rail-lbl">Alerts</span><b class="rail-badge" hidden></b>';
  rail.prepend(btn);
  const panel = document.createElement('section');
  panel.className = 'alert-panel';
  panel.hidden = true;
  panel.setAttribute('aria-label', 'Alerts');
  document.body.append(panel);
  const toast = document.createElement('div');
  toast.className = 'alert-toast';
  toast.setAttribute('role', 'status');
  toast.hidden = true;
  document.body.append(toast);

  const isTrade = a => /^(agent|trouble)/.test(a.type);
  let side = pref('ob_alert_side', 'trades'); // the section a phone shows; a wide screen shows both
  let items = [];
  let last = null;
  let toastTimer;
  const seen = () => Number(pref('ob_alert_seen', 0));

  function draw() {
    const unread = items.filter(a => a.t > seen()).length;
    const badge = btn.querySelector('.rail-badge');
    badge.hidden = !unread;
    badge.textContent = unread > 99 ? '99+' : unread;
    btn.setAttribute('aria-label', unread ? `Alerts, ${unread} new` : 'Alerts');
    if (panel.hidden) return;
    const clock = t => new Date(t).toLocaleTimeString('en-IN', { timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit', hour12: false });
    const row = a => `<${a.symbol === 'TEST' ? 'div' : `a href="/app/charts?s=${encodeURIComponent(a.symbol)}"`} class="alert ${a.dir > 0 ? 'bull' : a.dir < 0 ? 'bear' : ''}"><span><b>${/^agent\d+(in|out)$/.test(a.type) ? `<i class="${a.type.endsWith('in') ? 'buy' : 'sell'}">${a.type.endsWith('in') ? 'Buy' : 'Sell'}</i>` : ''}${esc(a.title)}</b><time>${clock(a.t)}</time></span><small>${esc(a.text)}</small></${a.symbol === 'TEST' ? 'div' : 'a'}>`;
    const all = items.slice().reverse();
    const part = (id, title, list, none) => `<section data-side="${id}"${side === id ? ' class="on"' : ''}><h3>${title} <em>${list.length}</em></h3>${list.map(row).join('') || `<p>${none}</p>`}</section>`;
    const tab = (id, title, list) => `<button type="button" data-tab-side="${id}" aria-pressed="${side === id}">${title} <em>${list.length}</em></button>`;
    const [trades, rest] = [all.filter(isTrade), all.filter(a => !isTrade(a))];
    panel.innerHTML = `<header><h2>Alerts</h2><a href="/app/settings#alertsSection">Settings</a></header>
      <div class="alert-tabs">${tab('trades', 'Buy and sell', trades)}${tab('rest', 'Market alerts', rest)}</div>
      <div class="alert-cols">${part('trades', 'Buy and sell', trades, 'No buys or sells today.')}${part('rest', 'Market alerts', rest, 'No market alerts yet. They appear when a strong stock enters its zone.')}</div>`;
  }

  let audio;
  function beep(dir) {
    try {
      audio = audio || new AudioContext();
      (dir > 0 ? [660, 880] : dir < 0 ? [660, 440] : [740, 740]).forEach((f, i) => {
        const o = audio.createOscillator();
        const g = audio.createGain();
        const t = audio.currentTime + i * 0.18;
        o.frequency.value = f;
        g.gain.setValueAtTime(0.0001, t);
        g.gain.exponentialRampToValueAtTime(0.25, t + 0.02);
        g.gain.exponentialRampToValueAtTime(0.0001, t + 0.16);
        o.connect(g).connect(audio.destination);
        o.start(t);
        o.stop(t + 0.17);
      });
    } catch { /* no sound until the page has been clicked */ }
  }

  function announce(fresh) {
    const a = fresh[fresh.length - 1];
    toast.textContent = fresh.length > 1 ? `${a.title} (and ${fresh.length - 1} more)` : a.title;
    toast.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => (toast.hidden = true), 6000);
    // with several tabs open, only one of them makes the sound and the pop-up
    if (Number(pref('ob_alert_told', 0)) >= a.t) return;
    save('ob_alert_told', a.t);
    if (pref('ob_alert_sound', true)) beep(a.dir);
    if (pref('ob_alert_desktop', false) && 'Notification' in window && Notification.permission === 'granted') {
      for (const x of fresh.slice(-3)) {
        const n = new Notification(x.title, { body: x.text, tag: `ob${x.t}${x.id}` });
        n.onclick = () => { window.focus(); if (x.symbol !== 'TEST') location.href = `/app/charts?s=${encodeURIComponent(x.symbol)}`; };
      }
    }
  }

  async function poll() {
    try {
      const res = await fetch(`/api/radar/alerts?since=${last || 0}`, { cache: 'no-store' });
      if (!res.ok) return;
      const d = await res.json();
      if (last !== null && d.last_id < last) { // the server restarted and counts from 1 again
        last = 0;
        items = [];
        return;
      }
      const first = last === null;
      last = d.last_id;
      if (d.items.length) {
        const both = [...items, ...d.items];
        const keep = new Set([...both.filter(isTrade).slice(-60), ...both.filter(a => !isTrade(a)).slice(-60)]);
        items = both.filter(a => keep.has(a));
        const fresh = d.items.filter(a => a.t > Date.now() - 300000); // after a restart the server sends today's trades again
        if (!first && fresh.length) announce(fresh);
      }
      draw();
    } catch { /* the page itself reports a server that is down */ }
  }

  const close = () => { panel.hidden = true; btn.setAttribute('aria-expanded', 'false'); };
  btn.addEventListener('click', () => {
    panel.hidden = !panel.hidden;
    btn.setAttribute('aria-expanded', String(!panel.hidden));
    if (!panel.hidden) save('ob_alert_seen', Date.now());
    draw();
  });
  panel.addEventListener('click', ev => {
    const t = ev.target.closest('[data-tab-side]');
    if (!t) return;
    ev.stopPropagation(); // redrawing removes the button, so the page would take this for a click outside
    side = t.dataset.tabSide;
    save('ob_alert_side', side);
    draw();
  });
  document.addEventListener('click', ev => { if (!panel.hidden && !panel.contains(ev.target) && !btn.contains(ev.target)) close(); });
  document.addEventListener('keydown', ev => { if (ev.key === 'Escape' && !panel.hidden) { close(); btn.focus(); } });
  window.OBAlerts = { poll, beep };
  poll();
  setInterval(poll, 10000);
})();
