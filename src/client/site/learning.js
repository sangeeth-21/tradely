(function () {
  'use strict';
  const { inr, page } = window.OB;
  const zone = `<svg class="chart" viewBox="0 0 520 170" style="max-width:520px" role="img" aria-label="A last red candle, a strong rise that leaves a zone, and a later return to it">
    <rect x="70" y="112" width="420" height="24" fill="var(--bull)" opacity=".18"/>
    ${[[40, 96, 112, 90, 118, 0], [80, 112, 136, 108, 142, 0], [120, 84, 130, 78, 134, 1], [160, 50, 86, 44, 92, 1], [200, 34, 54, 26, 60, 1], [240, 38, 52, 30, 60, 0], [280, 52, 74, 46, 80, 0], [320, 74, 98, 70, 104, 0], [360, 98, 114, 92, 124, 0], [400, 78, 110, 72, 118, 1], [440, 48, 80, 42, 86, 1]].map(([x, a, b, h, l, up]) => `<path d="M${x} ${h}V${l}" stroke="var(--${up ? 'bull' : 'bear'})" stroke-width="2"/><rect x="${x - 9}" y="${a}" width="18" height="${b - a}" rx="2" fill="var(--${up ? 'bull' : 'bear'})"/>`).join('')}
    <text x="62" y="160">block</text><text x="150" y="20">strong move</text><text x="338" y="150">return to zone</text></svg>`;
  const LESSONS = [
    ['block', 'What an order block is', `<p>An order block is the last candle against the move before a strong push. In a rise, it is the last falling candle. The idea is that large orders were filled there and some may be left, so price can react when it comes back.</p>${zone}<p>This site only marks a zone when a finished 5-minute candle closes beyond an earlier high or low and the move is strong. The zone is removed once a candle closes through its far side.</p>`],
    ['card', 'Reading a setup card', `<ul><li><b>Z</b>: the near edge of the zone, where price would first meet it.</li><li><b>S1</b>: the level beyond the zone where the idea is wrong.</li><li><b>R1 and R2</b>: the next levels the price has not tested yet. A popup says so when a level is only projected.</li><li><b>Dotted line</b>: VWAP, the average price paid today.</li></ul><p>“No intact zone” means just that. The site leaves levels out instead of guessing.</p>`],
    ['flow', 'The five flow checks', `<ul><li><b>VWAP</b>: is price above or below the day’s average?</li><li><b>Point of control</b>: is price above or below the most-traded price?</li><li><b>Buy share</b>: is more than half the volume buying?</li><li><b>Cumulative delta</b>: has buying beaten selling over the day?</li><li><b>Book balance</b>: are there more waiting buyers or sellers?</li></ul><p>More checks agreeing means the evidence lines up. It does not mean the trade will work.</p>`],
    ['depth', 'Market depth and sectors', `<p>On Home, the depth chart counts how many stocks have moved at least 1%, 2%, 3% and so on, each way. A long tail on one side shows a broad move.</p><p>Sector flow shows the average move of each sector. A setup that agrees with its sector and with the market has fewer things working against it.</p>`],
    ['risk', 'Decide the risk first', `<p>Choose what you can lose on one trade, then let the distance to your stop set the quantity.</p><form class="form" id="size"><label>Amount you accept losing ₹<input name="risk" type="number" min="1" value="1000" inputmode="decimal"></label><label>Entry price ₹<input name="entry" type="number" min="0.01" step="0.01" value="500" inputmode="decimal"></label><label>Stop price ₹<input name="stop" type="number" min="0.01" step="0.01" value="495" inputmode="decimal"></label></form><p id="sizeOut" role="status"></p>`],
    ['review', 'Review what happened', `<p>Try an idea on the <a href="/app/paper">Paper page</a> before using money, and decide the stop before you enter. Then compare what happened with what you planned.</p><p>The <a href="/app/trader#history">AI Trader’s history</a> shows every paper trade with its reason and its result after charges. Be careful with small samples.</p>`],
  ];
  const KEY = 'ob_lessons';
  let done;
  try { done = new Set(JSON.parse(localStorage.getItem(KEY) || '[]').filter(id => LESSONS.some(l => l[0] === id))); } catch { done = new Set(); }
  page.classList.add('narrow');
  page.innerHTML = `<div class="head"><div><h1>Learning</h1><p class="muted">Six short lessons on how this site reads the market. For learning only, not investment advice.</p></div></div>
    <div class="panel" style="margin-bottom:16px"><p id="count" style="margin-bottom:8px"></p><div class="bar"><i id="bar"></i></div></div>
    <div class="stack">${LESSONS.map(([id, title, body], i) => `<details class="panel lesson" ${i ? '' : 'open'}><summary><span>${i + 1}. ${title}</span><span class="tag" data-state="${id}"></span></summary><div class="in">${body}<div><button class="btn small" data-done="${id}"></button></div></div></details>`).join('')}</div>`;

  function sync() {
    document.getElementById('count').textContent = `${done.size} of ${LESSONS.length} lessons done`;
    document.getElementById('bar').style.width = `${(done.size / LESSONS.length) * 100}%`;
    page.querySelectorAll('[data-state]').forEach(el => { el.textContent = done.has(el.dataset.state) ? '✓ Done' : 'To read'; });
    page.querySelectorAll('[data-done]').forEach(el => { el.textContent = done.has(el.dataset.done) ? 'Mark as not done' : 'Mark as done'; });
  }
  page.addEventListener('click', ev => {
    const id = ev.target.dataset?.done;
    if (!id) return;
    if (!done.delete(id)) done.add(id);
    try { localStorage.setItem(KEY, JSON.stringify([...done])); } catch { /* progress lasts for this visit */ }
    sync();
  });
  const form = document.getElementById('size');
  const size = () => {
    const [risk, entry, stop] = ['risk', 'entry', 'stop'].map(n => Number(form.elements[n].value));
    const gap = Math.abs(entry - stop);
    const qty = risk > 0 && entry > 0 && stop > 0 && gap > 0 ? Math.floor(risk / gap + 1e-9) : null;
    document.getElementById('sizeOut').textContent = qty === null ? 'Enter three amounts, with the stop different from the entry.' : `Up to ${inr(qty, 0)} shares: ₹${inr(gap)} risk per share, ₹${inr(qty * entry, 0)} position. Futures trade in fixed lots, so check the lot size.`;
  };
  form.addEventListener('input', size);
  form.addEventListener('submit', ev => ev.preventDefault());
  size();
  sync();
})();
