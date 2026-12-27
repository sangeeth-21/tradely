(function () {
  'use strict';
  const esc = v => String(v ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
  const inr = (v, d = 2) => Number(v).toLocaleString('en-IN', { minimumFractionDigits: d, maximumFractionDigits: d });
  const signed = (v, d = 2) => `${v > 0 ? '+' : v < 0 ? '−' : ''}${Math.abs(v).toFixed(d)}`;
  const money = v => `${v > 0 ? '+' : v < 0 ? '−' : ''}₹${inr(Math.abs(v), 0)}`;
  const tone = v => (v > 0 ? 'up' : v < 0 ? 'down' : '');
  const day = iso => new Date(`${iso}T00:00:00Z`).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });
  const today = () => new Date(Date.now() + 330 * 60000).toISOString().slice(0, 10);

  async function api(url, method = 'GET', body) {
    const res = await fetch(url, {
      method,
      cache: 'no-store',
      headers: body ? { 'Content-Type': 'application/json' } : undefined,
      body: body ? JSON.stringify(body) : undefined,
    });
    const out = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(out.error || `The local server answered HTTP ${res.status}`);
    return out;
  }

  // one shared tooltip; el.dataset.tip-free: callers pass text lines
  let tip;
  function showTip(x, y, title, rows = []) {
    if (!tip) {
      tip = document.createElement('div');
      tip.className = 'tip';
      document.body.append(tip);
    }
    tip.innerHTML = `<b>${esc(title)}</b>${rows.map(r => `<div><span>${esc(r[0])}</span><strong>${esc(r[1])}</strong></div>`).join('')}`;
    tip.hidden = false;
    const w = tip.offsetWidth;
    const h = tip.offsetHeight;
    tip.style.left = `${Math.max(8, Math.min(innerWidth - w - 8, x + 14))}px`;
    tip.style.top = `${Math.max(8, Math.min(innerHeight - h - 8, y - h - 10))}px`;
  }
  const hideTip = () => tip && (tip.hidden = true);

  /** A two-step delete button: the first click asks, the second deletes. */
  function confirmDelete(btn, run) {
    if (btn.dataset.armed) return run();
    btn.dataset.armed = '1';
    const label = btn.textContent;
    btn.textContent = 'Click again to delete';
    setTimeout(() => {
      delete btn.dataset.armed;
      btn.textContent = label;
    }, 3500);
  }

  window.OB = { esc, inr, signed, money, tone, day, today, api, showTip, hideTip, confirmDelete, page: document.getElementById('page') };
})();
