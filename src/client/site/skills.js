(function () {
  'use strict';
  const { esc, api, page, confirmDelete } = window.OB;
  const { toast } = window.Radar;
  const TITLE = {
    'nse-market-direction': 'Trade with the market', 'nse-volume-and-futures': 'Volume and futures', 'nse-time-of-day': 'Time of day',
    'nse-index-options': 'Index options', 'nse-exit-discipline': 'When to exit early', 'nse-confidence-check': 'Confidence check',
  };
  let d = null;

  page.innerHTML = `
    <div class="head"><div><h1>Skills</h1><p class="muted">Written instructions Claude follows. Install the trading ones to give the AI Trader more checks before it picks a trade.</p></div>
      <button class="btn" type="button" id="check">Check with Claude</button></div>
    <div id="state"></div>
    <section class="panel"><header><h2>Trading skills for NSE</h2><span class="muted" id="count"></span></header><div class="skills" id="trading"><div class="empty">Loading…</div></div>
      <p class="note">These are common trading checks, not a tested strategy, and they do not make trades win. The limits on risk, loss and number of trades are separate code that no skill can change.</p></section>
    <section class="panel" style="margin-top:16px"><header><h2>Other skills Claude has here</h2><input id="skillFind" placeholder="Search skills" aria-label="Search skills" autocomplete="off" spellcheck="false"></header>
      <p class="muted">Found on this computer. You can use them in Claude Code; the AI Trader does not use them.</p><div id="others"></div></section>`;
  const $ = id => document.getElementById(id);

  function drawState() {
    const c = d.claude;
    const used = d.trading.filter(s => s.used).length;
    const how = c?.via === 'key' ? 'your API key' : `the Claude Code login on this computer${c?.plan ? ` (${esc(c.plan)} plan)` : ''}`;
    $('state').innerHTML = !c ? '<div class="banner"><span>Checking the Claude connection…</span></div>'
      : !c.ok ? `<div class="banner bad"><span><b>Claude is not connected.</b> ${esc(c.note || '')}</span><a class="btn small main" href="/app/settings">Open Settings</a></div>`
        : `<div class="banner good"><span><b>Claude is connected</b> through ${how}. The AI Trader ${d.trader.enabled ? 'is on' : 'is off'} and uses ${used} skill${used === 1 ? '' : 's'}.</span><a class="btn small" href="/app/trader">Open AI Trader</a></div>`;
    $('count').textContent = `${d.trading.filter(s => s.installed).length} of ${d.trading.length} installed`;
  }

  function drawTrading() {
    const open = new Set([...document.querySelectorAll('.skill details[open]')].map(x => x.closest('.skill').dataset.name));
    $('trading').innerHTML = d.trading.map(s => `<article class="skill" data-name="${esc(s.name)}">
        <div class="row"><h3>${esc(TITLE[s.name] || s.name)}</h3>${s.installed ? '<span class="tag g">Installed</span>' : '<span class="tag">Not installed</span>'}${s.edited ? '<span class="tag a">Edited by you</span>' : ''}</div>
        <p>${esc(s.description)}</p>
        <details${open.has(s.name) ? ' open' : ''}><summary>Read the instructions</summary><pre>${esc(s.body.replace(/\*\*/g, '').replace(/^#+ /gm, ''))}</pre></details>
        <div class="row">${s.installed
          ? `<label class="use"><input type="checkbox" data-do="use"${s.used ? ' checked' : ''}> AI Trader uses it</label><button class="btn small" type="button" data-do="remove">Remove</button>`
          : '<button class="btn small main" type="button" data-do="install">Install</button>'}</div>
      </article>`).join('');
  }

  function drawOthers() {
    const q = $('skillFind').value.trim().toLowerCase();
    const hit = d.installed.filter(s => !q || `${s.name} ${s.description}`.toLowerCase().includes(q));
    const row = s => `<details class="other"><summary><b>${esc(s.name)}</b><span class="tag${s.us ? ' a' : ''}">${s.us ? 'US market' : esc(s.plugin || s.source)}</span></summary><p>${esc(s.description || 'No description.')}</p></details>`;
    const us = hit.filter(s => s.us);
    const rest = hit.filter(s => !s.us);
    $('others').innerHTML = (us.length ? `<h3 class="kick">Day-trading skills for US shares (${us.length})</h3><p class="muted">They run their own scripts on New York hours and US prices, so do not use them for NSE trades. The <a href="/app/daytrader">Day Trader</a> page has parts of this pack rewritten for NSE.</p>${us.map(row).join('')}` : '')
      + (rest.length ? `<h3 class="kick">General skills (${rest.length})</h3>${rest.map(row).join('')}` : '')
      || `<div class="empty">${q ? 'No skill matches.' : 'No other skills found.'}</div>`;
  }

  function show(data) {
    d = data;
    drawState();
    drawTrading();
    drawOthers();
  }

  async function act(el, name, what, body = {}) {
    el.disabled = true;
    const title = TITLE[name] || name;
    try {
      show(await api(`/api/skills/${encodeURIComponent(name)}/${what}`, 'POST', body));
      toast(what === 'install' ? `${title} is installed, and the AI Trader uses it.` : what === 'remove' ? `${title} is removed.` : `The AI Trader ${body.on ? 'now uses' : 'no longer uses'} ${title}.`);
    } catch (err) {
      toast(err.message, true);
      drawTrading();
    }
  }

  $('trading').addEventListener('click', ev => {
    const b = ev.target.closest('button[data-do]');
    if (!b) return;
    const { name } = b.closest('.skill').dataset;
    if (b.dataset.do === 'remove') confirmDelete(b, () => act(b, name, 'remove'));
    else act(b, name, 'install');
  });
  $('trading').addEventListener('change', ev => {
    if (ev.target.dataset.do === 'use') act(ev.target, ev.target.closest('.skill').dataset.name, 'use', { on: ev.target.checked });
  });
  $('skillFind').addEventListener('input', () => d && drawOthers());
  $('check').addEventListener('click', async () => {
    const b = $('check');
    b.disabled = true;
    b.textContent = 'Asking Claude…';
    try {
      const r = await api('/api/skills/check', 'POST', {});
      const names = l => l.map(n => TITLE[n] || n).join(', ');
      if (!r.sent.length) toast('Claude answered, but the AI Trader has no skills switched on yet.', true);
      else if (r.missing.length) toast(`Claude did not see: ${names(r.missing)}. Try again.`, true);
      else toast(`Claude has read ${r.sent.length === 1 ? 'the skill' : `${r.sent.length} skills`}: ${names(r.sent)}.`);
    } catch (err) {
      toast(err.message, true);
    }
    b.disabled = false;
    b.textContent = 'Check with Claude';
  });

  const load = () => api('/api/skills').then(data => {
    show(data);
    if (!data.claude) setTimeout(load, 2000);
  }).catch(err => {
    $('state').innerHTML = `<div class="banner bad"><span>${esc(err.message)}</span></div>`;
    $('trading').innerHTML = '';
  });
  load();
})();
