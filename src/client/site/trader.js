(function () {
  'use strict';
  const { esc, inr, tone, day, api, page } = window.OB;
  const { px, chartUrl, seg, toast, store } = window.Radar;
  const TABS = [['now', 'Overview'], ['history', 'History'], ['log', 'Decisions'], ['test', 'Past test'], ['settings', 'Settings']];
  let tab = TABS.some(t => `#${t[0]}` === location.hash) ? location.hash.slice(1) : 'now';
  let s = null;
  let shown = store.get('trader_rows', 25);
  const IST = { timeZone: 'Asia/Kolkata' };
  const when = t => new Date(t).toLocaleString('en-IN', { ...IST, day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', hour12: false });
  const full = t => new Date(t).toLocaleString('en-IN', { ...IST, weekday: 'long', day: 'numeric', month: 'long', year: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false });
  const rs = v => (v === null || v === undefined ? '—' : `${v < 0 ? '−' : ''}₹${inr(Math.abs(v), 2)}`);
  const pl = v => `<span class="${tone(v)}">${v > 0 ? '+' : ''}${rs(v)}</span>`;
  const WHY = { TARGET: 'Target hit', STOP: 'Stop hit', EOD: 'Closed at 15:15', CLAUDE: 'Claude closed it', MANUAL: 'Closed by you', LATE: 'Closed by Zerodha', OUTSIDE: 'Closed in Kite' };
  const RULE = { breakout: 'Opening breakout', zone: 'Order-block zone', strength: 'Strength', manual: 'Your buy' };

  page.innerHTML = `<div class="head"><div><h1>AI Trader <span class="tag g" style="vertical-align:middle">Real money</span></h1><p class="muted" id="activity">Loading…</p></div>
      <div class="tools"><button class="btn" id="stop"></button></div></div>
    <div id="notice"></div><div id="hero"></div><div class="stats" id="stats"></div>
    <div class="tools" style="margin-bottom:16px"><span class="seg scrollseg" id="tabs" role="group" aria-label="Section">${TABS.map(([v, t]) => `<button type="button" value="${v}">${t}</button>`).join('')}</span></div>
    <div id="view" class="stack"></div>`;
  const $ = id => document.getElementById(id);

  function curve(pts, start, label) {
    if (!pts.length) return '<div class="empty">The balance line starts after the first finished trade.</div>';
    const W = Math.max(280, Math.min(1100, page.clientWidth - 40));
    const H = 190;
    const v = [start, ...pts.map(p => p.value)];
    const pad = Math.max(1, (Math.max(...v) - Math.min(...v)) * 0.08);
    const lo = Math.min(...v) - pad;
    const hi = Math.max(...v) + pad;
    const x = i => 8 + (i / (v.length - 1)) * (W - 104);
    const y = n => 10 + ((hi - n) / (hi - lo)) * (H - 20);
    const last = v[v.length - 1];
    return `<svg class="chart" viewBox="0 0 ${W} ${H}" height="${H}" role="img" aria-label="${esc(label)}, now ${rs(last)}"><line x1="8" x2="${W - 96}" y1="${y(start)}" y2="${y(start)}" stroke="var(--ink-3)" stroke-dasharray="2 3"/><path d="${v.map((n, i) => `${i ? 'L' : 'M'}${x(i).toFixed(1)} ${y(n).toFixed(1)}`).join('')}" fill="none" stroke="var(${last >= start ? '--bull' : '--bear'})" stroke-width="2" stroke-linejoin="round"/><text x="${W - 90}" y="${y(last) + 4}" style="fill:var(--ink)">₹${inr(last, 0)}</text></svg>`;
  }

  function head() {
    const { account: a, stats: t, accounts: c } = s;
    $('activity').textContent = s.enabled || s.blocked ? s.activity : 'Switched off. Turn it on to let Claude trade with the money in your Zerodha account.';
    $('stop').textContent = s.killed ? 'Release emergency stop' : 'Emergency stop';
    $('stop').classList.toggle('danger', !s.killed);
    const box = (text, extra = '', cls = '') => `<div class="banner ${cls}"><span>${text}</span>${extra}</div>`;
    $('notice').innerHTML = [
      s.blocked && box(esc(s.blocked), '', 'bad'),
      s.killed && box('<b>Emergency stop is on.</b> No new trades. Open positions keep their stops and targets.', '', 'bad'),
      !c.zerodha.connected && box('<b>Zerodha is not connected.</b> The agent needs live prices and does not trade on sample data.', '<a class="btn small main" href="/app/settings">Log in with Zerodha</a>', 'bad'),
      c.claude && !c.claude.ok && box(`<b>Claude is not ready.</b> ${esc(c.claude.note)}`, '', 'bad'),
      s.claude_error && box(`<b>Claude did not answer last time.</b> ${esc(s.claude_error)}`, '', 'bad'),
    ].filter(Boolean).join('');
    $('stats').innerHTML = [
      ['Total result', pl(Math.round((a.equity - a.capital) * 100) / 100)],
      ['Win rate', t.win_rate === null ? '—' : `${t.win_rate}%`], ['Finished trades', t.closed], ['Charges paid', rs(t.charges)],
    ].map(([k, v]) => `<div class="panel"><span class="muted">${k}</span><b>${v}</b></div>`).join('');
  }

  const kv = rows => `<div class="kv">${rows.filter(Boolean).map(([k, v]) => `<span>${k}</span><b>${v}</b>`).join('')}</div>`;

  /** The next stock in line, and the reason for every strong one that is not bought. */
  function nextBuys(n) {
    const x = n.next;
    const mix = n.rule.startsWith('mix');
    const strength = mix || n.rule === 'strength';
    const reasons = r => (r.why.length ? r.why.map(esc).join('. ') : r === x || r.symbol === x?.symbol ? '<b class="up">Next in line</b>' : `Fits. A ${n.prefer === 'cheap' ? 'cheaper' : 'stronger'} stock goes first`);
    const rule = strength ? `${mix ? `Also trades the first close above the 09:15 to 09:30 range${n.rule === 'mixshort' ? ', and sells short the first close below it' : ''}, with that trade’s own stop and target. ` : ''}${n.full_wallet ? 'Puts the whole wallet in one stock, as many shares as the money buys, and buys the next after a sale. ' : ''}Buys rising stocks ${n.max_price < n.wallet || !n.full_wallet ? `under ${rs(n.max_price)} and ` : ''}over strength ${n.min} that fit your limits, the ${n.prefer === 'cheap' ? 'cheapest first, in as many shares as fit' : 'strongest first'}. It holds ${n.held} of up to ${n.max_open} stocks now, with ${rs(n.free)} free. Checked every 5 minutes.` : n.rule === 'breakout' ? `Trades the first close beyond the opening range (09:15 to 09:30) with strength 60 or more, in stocks under ${rs(n.max_price)}: it buys an upward break and sells short a downward one. Each trade has its own stop and target, so your profit and loss margins are not used. Checked every 5 minutes. The list below is about the strength rule, which is off.` : 'Claude picks from breakout and zone setups, or none. The strength rule is off in Settings below.';
    return `<section class="panel" style="margin-bottom:16px"><header><h2>Next buy</h2><span class="muted" style="font-size:12px">${n.updated ? `Strength at ${when(n.updated)}` : 'Strength is loading'}</span></header>
      ${x && strength ? `<p style="font-size:17px"><a class="link" href="${chartUrl(x.symbol)}"><b>${esc(x.symbol)}</b></a> · strength <b>${x.score}</b> · ${inr(x.qty, 0)} share${x.qty === 1 ? '' : 's'} at ${px(x.price)} = ${rs(x.cost)}</p><p class="muted">Sells at <span class="up">${px(x.target)}</span> in profit or <span class="down">${px(x.stop)}</span> in loss.</p>` : `<p style="font-size:15px"><b>${strength ? 'No stock to buy now.' : n.rule === 'breakout' ? 'Waiting for the next breakout.' : 'Claude decides at the next check.'}</b> ${n.rule === 'breakout' ? '' : esc(n.why_none || '')}</p>`}
      ${n.waiting.length ? `<p style="margin-top:8px"><b>Not buying now:</b> ${n.waiting.map(esc).join('. ')}.</p>` : ''}
      <p class="note">${rule}</p>
      ${n.list.length ? `<div class="scroll" style="margin-top:10px"><table class="t nextbuy"><thead><tr><th>Stock</th><th>Strength</th><th>Price</th><th>Today</th><th class="l">Why it is not bought</th></tr></thead><tbody>${n.list.map(r => `<tr class="${r.symbol === x?.symbol ? 'rec' : ''}"><td><a href="${chartUrl(r.symbol)}"><b>${esc(r.symbol)}</b></a></td><td>${r.score}</td><td>${px(r.price)}</td><td class="${tone(r.change_pct)}">${r.change_pct > 0 ? '+' : ''}${inr(r.change_pct, 2)}%</td><td class="l" style="white-space:normal;min-width:230px">${reasons(r)}</td></tr>`).join('')}</tbody></table></div>` : '<div class="empty">No rising stock right now.</div>'}
      ${n.falling ? `<p class="note">${n.falling} more ${n.falling === 1 ? 'stock is' : 'stocks are'} over ${n.min} but falling. The trader buys rising stocks only.</p>` : ''}</section>`;
  }

  const VIEWS = {
    async now() {
      const m = s.market;
      const c = s.accounts;
      const [{ events }, n] = await Promise.all([api('/api/agent/log'), api('/api/agent/next')]);
      const open = s.open.map(t => `${window.TraderHero.holdCard(t)}<p class="muted" style="margin:6px 2px 14px;font-size:12px">Why: ${esc(t.why)}</p>`).join('');
      const held = `<section class="panel" style="margin-bottom:16px"><header><h2>Open positions${s.open.length ? ` (${s.open.length})` : ''}</h2>${s.open.length ? `<button class="btn small" id="closeAll">${s.open.length > 1 ? 'Close all now' : 'Close now'}</button>` : ''}</header>${open || '<div class="empty">Nothing open.</div>'}</section>`;
      return `${s.open.length ? held : ''}${nextBuys(n)}${s.open.length ? '' : held}<div class="trader2">
        <section class="panel"><header><h2>Market</h2><b class="${m.open ? 'up' : ''}">${m.open ? 'Open' : 'Closed'}</b></header>${kv([
          [m.open ? 'Closes' : 'Opens', full(m.next)], ['In', esc(m.countdown)], ['Trading hours', `${m.hours} IST`], ['New trades', m.entries], ['Everything closed by', m.flat_by], m.holidays[0] && ['Next holiday', day(m.holidays[0])],
        ])}</section>
        <section class="panel"><header><h2>Accounts</h2><button class="btn small" id="testClaude">Test Claude</button></header>${kv([
          ['Claude', c.claude ? (c.claude.ok ? `${c.claude.via === 'key' ? 'Connected with an API key' : 'Signed in'}${c.claude.plan ? ` · ${esc(c.claude.plan)} plan` : ''}` : 'Not ready') : 'Checking…'], ['Model', esc(s.models[s.settings.model])],
          ['Zerodha', c.zerodha.connected ? 'Connected' : 'Not connected'], c.zerodha.funds && ['Funds available', rs(c.zerodha.funds.cash)], ['Orders', s.blocked ? 'Off on this computer' : c.zerodha.orders_allowed ? 'Allowed' : 'Not allowed yet'],
        ])}</section>
        <section class="panel"><header><h2>Limits</h2><a class="link" href="#settings" data-tab="settings">Change</a></header>${kv([
          ['Risk per trade', rs(s.limits.risk)], ['Daily loss limit', rs(s.limits.day)], ['Weekly loss limit', rs(s.limits.week)], ['Trades today', `${s.account.trades_today} of ${s.settings.max_trades}`], ['Stocks held now', `${s.open.length} of ${s.settings.max_open}`], ['Losses in a row', `${s.account.losses_in_row} of ${s.settings.max_losses}`],
        ])}</section></div>
        <section class="panel"><header><h2>Balance</h2><span class="muted" style="font-size:12px">After every trade, with estimated charges</span></header>${curve(s.stats.curve, s.account.capital, 'Wallet with results')}</section>
        <section class="panel"><header><h2>Latest activity</h2></header>${list(events.slice(0, 12))}</section>`;
    },

    async history() {
      const { trades } = await api('/api/agent/history');
      const t = s.stats;
      return `<section class="panel"><header><h2>All finished trades</h2>${trades.length ? '<a class="btn small" href="/api/agent/history.csv" download>Download CSV</a>' : ''}</header>
        ${trades.length ? `<div class="counts" style="flex-wrap:wrap;margin-bottom:10px"><span>Charges paid <b>${rs(t.charges)}</b></span><span>Average trade <b>${rs(t.expectancy)}</b></span><span>Profit factor <b>${t.profit_factor ?? '—'}</b></span><span>Deepest fall <b>${t.drawdown}%</b></span></div>
        <div class="scroll"><table class="t"><thead><tr><th>Trade</th><th class="l">Side</th><th>Qty</th><th>Opened</th><th>Closed</th><th>In</th><th>Out</th><th>Before charges</th><th>Charges</th><th>Result</th><th class="l">How it ended</th></tr></thead><tbody>${trades.slice(0, shown).map(x => `<tr><td><a href="${chartUrl(x.symbol)}"><b>${esc(x.label)}</b></a></td><td class="l">${x.dir > 0 ? 'Buy' : 'Sell short'}</td><td>${inr(x.qty, 0)}</td><td>${when(x.opened_at)}</td><td>${when(x.closed_at)}</td><td>${px(x.entry)}</td><td>${px(x.exit)}</td><td>${pl(x.gross)}</td><td>${rs(x.charges)}</td><td>${pl(x.net)}</td><td class="l">${WHY[x.exit_reason] || esc(x.exit_reason)}</td></tr><tr class="why"><td colspan="11">${esc(x.why)}</td></tr>`).join('')}</tbody></table></div>
        ${trades.length > shown ? `<div class="pager"><span>${shown} of ${trades.length}</span><button class="btn small" id="more">Show more</button></div>` : ''}` : '<div class="empty">No finished trades yet. Every trade stays here for good, with its reason, charges and result.</div>'}</section>`;
    },

    async log() {
      const d = await api('/api/agent/log');
      const mark = c => `<li class="${c.ok ? '' : 'no'}"><b>${c.ok ? '✓' : '✗'} ${esc(c.name)}</b> <span class="muted">${esc(c.detail)}</span></li>`;
      return `<section class="panel"><header><h2>What Claude said</h2></header>${d.decisions.length ? d.decisions.map(x => `<details class="dec"><summary><span class="muted num">${when(x.at)}</span> <b>${x.error ? 'No answer' : x.kind === 'ENTRY' ? (x.output.entry_id ? `Chose ${esc(x.output.entry_id.split('-')[0])} (confidence ${x.output.confidence})` : 'Passed') : x.kind === 'REVIEW' ? (x.output.exit_ids.length ? 'Asked to close early' : 'Kept the position') : 'Day review'}</b> <span>${esc(x.error || x.output.reason || x.output.summary)}</span></summary>${x.output?.market_view ? `<p>${esc(x.output.market_view)}</p>` : ''}<p class="muted">Setups shown: ${x.input.setups.map(q => esc(`${q.instrument} (${RULE[q.strategy] || q.strategy}, strength ${q.strength})`)).join(', ') || 'none'}${x.ms ? ` · answered in ${(x.ms / 1000).toFixed(1)} s` : ''}</p></details>`).join('') : '<div class="empty">Claude is asked only when a setup passes every limit.</div>'}</section>
        <section class="panel"><header><h2>Risk checks</h2><span class="muted" style="font-size:12px">Code, not AI. A refusal is final.</span></header>${d.checks.length ? d.checks.map(x => `<details class="dec"><summary><span class="muted num">${when(x.at)}</span> <b class="${x.approved ? 'up' : 'down'}">${x.approved ? 'Passed' : 'Refused'}</b> <span>${esc(x.signal.label)} · ${RULE[x.signal.strategy]}${x.stage === 'FINAL' ? ' · final check' : ''}${x.approved ? '' : ` · ${esc(x.result.checks.filter(c => !c.ok).map(c => c.name.toLowerCase()).join(', '))}`}</span></summary><ul class="checks">${x.result.checks.map(mark).join('')}</ul></details>`).join('') : '<div class="empty">No setups checked yet.</div>'}</section>
        <section class="panel"><header><h2>Orders</h2></header>${d.orders.length ? `<div class="scroll"><table class="t"><thead><tr><th>Time</th><th class="l">Order</th><th>Asked</th><th>Filled</th><th>Price</th><th class="l">Status</th><th class="l">Note</th></tr></thead><tbody>${d.orders.map(o => `<tr><td>${when(o.at)}</td><td class="l">${o.side === 'BUY' ? 'Buy' : 'Sell'} ${esc(o.key.split(':')[1])}</td><td>${o.qty}</td><td>${o.filled}</td><td>${px(o.price)}</td><td class="l">${esc(o.status.toLowerCase())}</td><td class="l">${esc(o.note || '')}</td></tr>`).join('')}</tbody></table></div>` : '<div class="empty">No orders yet.</div>'}</section>
        <section class="panel"><header><h2>Full log</h2></header>${list(d.events)}</section>`;
    },

    async test() {
      const t = await api('/api/agent/backtest');
      if (!t.ok) return '<section class="panel"><div class="empty">Not tested yet. Run <code>npm run backtest:agent</code>.</div></section>';
      const main = t.main || t.rows[t.rows.length - 1];
      const cell = p => `<td>${p.n}</td><td>${p.n ? pl(p.net) : '—'}</td>`;
      const up = main.all.net > 0 && main.test.net > 0;
      return `<section class="panel"><header><h2>These rules on past prices</h2><span class="muted" style="font-size:12px">${t.stocks} stocks · ${day(t.from)} to ${day(t.to)}</span></header>
        <p style="font-size:15px"><b>₹10,000 would have become ₹${inr(main.all.equity, 0)}</b> after charges, over ${main.all.n} trades. ${up ? 'The last, untouched part also made money, but the sample is small.' : 'The rules lost money, so do not use them with real money.'}</p>
        <p class="muted" style="margin-top:8px">Taken one by one, ${inr(t.every.n, 0)} setups made ${t.every.grossR}× the risk before charges and slippage, and ${t.every.avgR}× after them. Charges are the main problem at this account size.</p>
        <div style="margin-top:14px">${curve(t.curve.map(p => ({ value: 10000 + p.value })), 10000, 'Tested balance')}</div>
        <div class="scroll"><table class="t"><thead><tr><th></th><th colspan="2">First half</th><th colspan="2">Next quarter</th><th colspan="2">Last quarter</th><th>All</th><th>Won</th><th>Deepest fall</th><th>Charges and slippage</th></tr></thead><tbody>${[...(t.main ? [t.main] : []), ...(t.margins || []).filter(m => !t.main || !(m.profit_pct === t.main.profit_pct && m.loss_pct === t.main.loss_pct)), ...t.rows, t.baseline].map(r => `<tr class="${r === main ? 'rec' : ''}"><td><b>${esc(r.name)}</b></td>${cell(r.train)}${cell(r.validation)}${cell(r.test)}<td>${pl(r.all.net)}</td><td>${r.all.win ?? '—'}%</td><td>${r.all.drawdown}%</td><td>${rs(r.all.cost)}</td></tr>`).join('')}</tbody></table></div>
        <p class="note">Each pair is the number of trades and the result. The highlighted row is the strength rule. The “Sell at” rows are the same rule with other margins. The rows below them are the older setups Claude picks from. Futures positions, and Claude’s own choices and early exits, are not in this test. Only the record from now on can show whether Claude helps. Repeat with <code>npm run backtest:radar</code>, then <code>npm run backtest:agent</code>.</p></section>`;
    },

    async settings() {
      const c = s.settings;
      const R = s.ranges;
      const num = (k, label, step = 1) => `<label>${label}<input name="${k}" type="number" step="${step}" min="${R[k]?.[0] ?? 0}" max="${R[k]?.[1] ?? 100}" value="${c[k]}" required inputmode="decimal"></label>`;
      return `<section class="panel"><header><h2>Settings</h2></header><form class="form" id="form">
        <label>What to buy<select name="buy_rule"><option value="mix"${c.buy_rule === 'mix' ? ' selected' : ''}>Rising stocks and breakouts (most trades)</option><option value="mixshort"${c.buy_rule === 'mixshort' ? ' selected' : ''}>The same, and sell short too</option><option value="strength"${c.buy_rule === 'strength' ? ' selected' : ''}>Rising stocks over my strength</option><option value="breakout"${c.buy_rule === 'breakout' ? ' selected' : ''}>Breakouts, up or down (own stop and target)</option><option value="claude"${c.buy_rule === 'claude' ? ' selected' : ''}>Claude picks a setup, or none</option></select></label><label>Money for one stock<select name="full_wallet"><option value="true"${c.full_wallet ? ' selected' : ''}>The whole wallet, one stock at a time</option><option value="false"${c.full_wallet ? '' : ' selected'}>Share the wallet between stocks</option></select></label><label>Which of them first<select name="prefer"><option value="cheap"${c.prefer === 'cheap' ? ' selected' : ''}>The cheapest, in more shares</option><option value="strong"${c.prefer === 'strong' ? ' selected' : ''}>The strongest</option></select></label><label>A stock already sold today<select name="retrade"><option value="true"${c.retrade ? ' selected' : ''}>Buy it again if it is still strong</option><option value="false"${c.retrade ? '' : ' selected'}>Leave it until tomorrow</option></select></label>${num('max_price', 'Buy only stocks under ₹')}${num('min_strength', 'Buy when strength is over')}${num('risk_pct', 'Risk per trade % (shared wallet)', 0.1)}${num('daily_loss_pct', 'Daily loss limit %', 0.1)}${num('weekly_loss_pct', 'Weekly loss limit %', 0.1)}${num('max_trades', 'Trades a day')}${num('max_open', 'Most stocks at once (shared wallet)')}${num('max_losses', 'Stop after losses in a row')}${num('min_rr', 'Least reward for ₹1 of risk', 0.1)}${num('max_cost_share', 'Most charges, as a share of the risk', 0.01)}<label>When to sell a stock<select name="exit_mode"><option value="percent"${c.exit_mode === 'percent' ? ' selected' : ''}>At my profit and loss margins</option><option value="plan"${c.exit_mode === 'plan' ? ' selected' : ''}>At the setup’s own target and stop</option></select></label>${num('profit_pct', 'Profit margin %', 0.1)}${num('loss_pct', 'Loss margin %', 0.1)}${num('min_confidence', 'Least confidence from Claude')}
        <label>Claude model<select name="model">${Object.entries(s.models).map(([k, v]) => `<option value="${k}"${k === c.model ? ' selected' : ''}>${esc(v)}</option>`).join('')}</select></label>
        <div class="wide row"><button class="btn main">Save</button></div></form>
        <p class="note">Connect Claude on the <a class="link" href="/app/settings">Settings page</a>. For trades it answers at most 80 short requests a day and receives market numbers only. The chat answers up to 60 messages a day and also sees your balances and trades, so it can answer about them. Claude never gets your Zerodha login or keys. It only names a setup; the code checks the limits and places the order.</p></section>`;
    },
  };
  const NAMES = { ENTRY: 'Opened', EXIT: 'Closed', SKIP: 'No trade', REFUSED: 'Refused', ORDER: 'Order', CLAUDE: 'Claude', REPORT: 'Day review', SETTINGS: 'Setting', RESTART: 'Restart', LOGIN: 'Zerodha', FEED: 'Prices', ERROR: 'Error' };
  const list = l => (l.length ? `<ul class="feed">${l.map(e => `<li><span class="muted num">${when(e.at)}</span><b>${NAMES[e.type] || e.type}</b><span>${esc(e.text)}</span></li>`).join('')}</ul>` : '<div class="empty">Nothing yet.</div>');

  let busy = false;
  let again = false;
  async function load(force) {
    if (busy) return void (again ||= Boolean(force));
    busy = true;
    try {
      s = await api('/api/agent/status');
      head();
      const reading = $('view').querySelector('details[open]') || $('view').contains(document.activeElement) && /INPUT|SELECT/.test(document.activeElement.tagName);
      if (force || (!reading && tab !== 'settings' && tab !== 'test')) {
        const at = tab;
        const html = await VIEWS[at]();
        const view = $('view');
        if (at === tab && view.shown !== html && !window.TraderHero.pressing()) { // redrawn every second: leave an unchanged page alone, and keep sideways scrolling
          const left = [...view.querySelectorAll('.scroll')].map(x => x.scrollLeft);
          view.innerHTML = view.shown = html;
          view.querySelectorAll('.scroll').forEach((x, i) => (x.scrollLeft = left[i] || 0));
        }
      }
    } catch (err) {
      $('notice').innerHTML = `<div class="banner bad"><span>Could not load: ${esc(err.message)}. Trying again shortly.</span></div>`;
    } finally {
      busy = false;
      if (again) {
        again = false;
        load(true);
      }
    }
  }
  const act = async (fn, text) => {
    try {
      const r = await fn();
      toast(typeof text === 'function' ? text(r) : text);
    } catch (err) {
      toast(err.message, true);
    }
    load(true);
  };
  const go = v => {
    tab = v;
    history.replaceState(null, '', `#${v}`);
    $('tabs').querySelectorAll('button').forEach(b => b.setAttribute('aria-pressed', String(b.value === v)));
    load(true);
  };
  seg($('tabs'), tab, go);
  window.TraderHero.mount($('hero'), { brief: true, onChange: () => load(true) });
  $('stop').addEventListener('click', () => act(() => api('/api/agent/stop', 'POST', { on: !s.killed }), s.killed ? 'Emergency stop released.' : 'Stopped. No new trades will open.'));
  $('view').addEventListener('click', ev => {
    const { id } = ev.target;
    if (ev.target.dataset.tab) { ev.preventDefault(); go(ev.target.dataset.tab); }
    if (id === 'closeAll') act(() => api('/api/agent/close', 'POST', {}), r => (r.closed ? 'Sell order sent to Zerodha.' : 'Zerodha did not take the order. Trying again.'));
    if (id === 'more') { shown += 50; load(true); }
    if (id === 'testClaude') {
      ev.target.disabled = true;
      ev.target.textContent = 'Asking…';
      act(() => api('/api/agent/test-claude', 'POST', {}), r => `Claude answered in ${(r.ms / 1000).toFixed(1)} s.`);
    }
  });
  $('view').addEventListener('submit', ev => {
    ev.preventDefault();
    const f = ev.target.elements;
    const body = Object.fromEntries([...f].filter(x => x.name).map(x => [x.name, x.type === 'checkbox' ? x.checked : x.value]));
    act(() => api('/api/agent/settings', 'POST', body), 'Saved.');
  });
  addEventListener('hashchange', () => { if (TABS.some(t => `#${t[0]}` === location.hash)) go(location.hash.slice(1)); });
  load(true);
  try { new EventSource('/api/events').addEventListener('agent', () => document.hidden || (load(), dispatchEvent(new Event('tradely:agent')))); } catch { /* the timer covers it */ }
  setInterval(() => document.hidden || load(), 1000);
  document.addEventListener('visibilitychange', () => document.hidden || load());
})();
