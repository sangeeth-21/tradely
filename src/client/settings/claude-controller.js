/* Settings: the Claude account and model behind the AI Trader. */
(function () {
  'use strict';
  const form = document.getElementById('claudeForm');
  if (!form) return;
  const $ = id => document.getElementById(id);
  const say = (text, kind = '') => {
    $('claudeMsg').className = `form-status ${kind}`;
    $('claudeMsg').textContent = text;
  };
  async function call(url, body) {
    const res = await fetch(url, body === undefined ? { cache: 'no-store' } : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const out = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(out.error || `The local server answered HTTP ${res.status}`);
    return out;
  }
  function show(s) {
    const c = s.accounts.claude;
    const model = $('claudeModel');
    if (!model.options.length) for (const [id, name] of Object.entries(s.models)) model.add(new Option(name, id));
    model.value = s.settings.model;
    $('claudeBadge').className = `status-pill ${c ? (c.ok ? 'ok' : 'err') : ''}`;
    $('claudeBadge').textContent = c ? (c.ok ? 'Connected' : 'Not connected') : 'Checking…';
    $('claudeMeta').textContent = !c ? '' : !c.ok ? c.note : c.via === 'key' ? 'Connected with your API key. Each request is billed to your Claude Platform account.' : `Logged in with Claude Code${c.plan ? ` (${c.plan} plan)` : ''}. Requests use your plan’s allowance.${c.until ? ` This login lasts until ${new Date(c.until).toLocaleDateString('en-IN', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'Asia/Kolkata' })}.` : ''}`;
    $('claudeRemove').hidden = c?.via !== 'key';
    $('claudeLogin').hidden = !c || c.via === 'key'; // a saved key is used first, so a login would change nothing
    $('claudeLogin').textContent = c?.ok ? 'Log in again' : 'Log in with Claude';
    $('claudeMode').textContent = s.blocked || `The AI Trader is ${s.enabled ? 'on' : 'off'}. It trades with the real money in your Zerodha account.`;
  }
  /** One action at a time, with its result in words. */
  async function run(btn, busy, work, done) {
    btn.disabled = true;
    say(busy);
    try {
      const out = await work();
      say(done(out), 'ok');
    } catch (err) {
      say(err.message, 'err');
    }
    btn.disabled = false;
  }
  const load = () => call('/api/agent/status').then(s => {
    show(s);
    if (!s.accounts.claude) setTimeout(load, 2000);
  }).catch(err => say(err.message, 'err'));

  $('claudeModel').addEventListener('change', ev => run(ev.target, 'Saving…', async () => show(await call('/api/agent/settings', { model: ev.target.value })), () => `The AI Trader now uses ${ev.target.selectedOptions[0].text}.`));
  form.addEventListener('submit', ev => {
    ev.preventDefault();
    const key = $('claudeKey').value.trim();
    if (!key) return say('Paste an API key first.', 'err');
    run($('claudeSave'), 'Checking the key…', async () => {
      show(await call('/api/agent/claude-key', { key }));
      $('claudeKey').value = '';
    }, () => 'The key works and is saved.');
  });
  $('claudeRemove').addEventListener('click', ev => run(ev.target, 'Removing…', async () => show(await call('/api/agent/claude-key', { key: '' })), () => 'API key removed.'));
  $('claudeTest').addEventListener('click', ev => run(ev.target, 'Asking Claude…', () => call('/api/agent/test-claude', {}), r => `Claude answered in ${(r.ms / 1000).toFixed(1)} seconds.`));
  const codeForm = $('claudeCodeForm');
  $('claudeLogin').addEventListener('click', ev => run(ev.target, 'Asking Claude for a login page…', async () => {
    const { url } = await call('/api/agent/claude-login', {});
    $('claudeLoginLink').href = url;
    $('claudeCode').value = '';
    codeForm.hidden = false;
    $('claudeLoginLink').focus();
  }, () => 'Ready. The login page works for 10 minutes.'));
  codeForm.addEventListener('submit', ev => {
    ev.preventDefault();
    const code = $('claudeCode').value.trim();
    if (!code) return say('Paste the code first.', 'err');
    run($('claudeCodeSend'), 'Finishing the login…', async () => {
      codeForm.hidden = true; // a code works once, right or wrong
      show(await call('/api/agent/claude-login/code', { code }));
    }, () => 'Claude is logged in.');
  });
  $('claudeCodeCancel').addEventListener('click', () => { codeForm.hidden = true; say(''); });
  load();
})();

/* Settings: the Zerodha developer login that carries the AI Trader's orders. */
(function () {
  'use strict';
  const $ = id => document.getElementById(id);
  if (!$('kiteForm')) return;
  const say = (text, kind = '') => {
    $('kiteMsg').className = `form-status ${kind}`;
    $('kiteMsg').textContent = text;
  };
  async function call(url, body) {
    const res = await fetch(url, body === undefined ? { cache: 'no-store' } : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const out = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(out.error || `The server answered HTTP ${res.status}`);
    return out;
  }
  function show(s) {
    const d = s.accounts.zerodha.developer;
    $('kiteBadge').className = `status-pill ${d.connected ? 'ok' : d.configured ? 'err' : ''}`;
    $('kiteBadge').textContent = d.connected ? 'Connected' : d.configured ? 'Login needed' : 'Not set up';
    $('kiteMeta').textContent = s.blocked ? s.blocked : d.connected ? `Logged in as ${d.user}. The AI Trader sends its orders here without asking you each time.` : d.configured ? 'Zerodha ends this login every morning. Log in once each trading day.' : 'Zerodha’s official way for an app to buy and sell without asking you each time. Set it up below.';
    $('kiteLogin').hidden = !d.configured || Boolean(s.blocked);
    $('kiteLogin').textContent = d.connected ? 'Log in again' : 'Log in with Zerodha developer';
    $('kiteTest').hidden = !d.connected || Boolean(s.blocked);
    $('kiteRemove').hidden = !d.configured;
    $('kiteRedirect').textContent = `${location.origin}/api/kite/callback`;
    $('kiteIp').textContent = d.ip || 'the fixed internet address of this server';
    if (!d.configured) $('kiteSetup').open = true;
  }
  async function run(btn, busy, work) {
    btn.disabled = true;
    say(busy);
    try {
      say(await work(), 'ok');
    } catch (err) {
      say(err.message, 'err');
    }
    btn.disabled = false;
  }
  $('kiteForm').addEventListener('submit', ev => {
    ev.preventDefault();
    run($('kiteSave'), 'Saving…', async () => {
      show(await call('/api/kite/keys', { key: $('kiteKey').value, secret: $('kiteSecret').value }));
      $('kiteKey').value = $('kiteSecret').value = '';
      return 'Saved. Now log in with Zerodha developer.';
    });
  });
  $('kiteRemove').addEventListener('click', ev => run(ev.target, 'Removing…', async () => {
    show(await call('/api/kite/keys', { key: '', secret: '' }));
    return 'Keys removed.';
  }));
  $('kiteLogin').addEventListener('click', ev => run(ev.target, 'Opening Zerodha…', async () => {
    location.href = (await call('/api/kite/login', {})).url;
    return 'Opening Zerodha…';
  }));
  $('kiteTest').addEventListener('click', ev => {
    if (!confirm('Send one real test order to Zerodha?\n\nIt asks for one share at 5% below the price and is cancelled at once, so it should buy nothing.')) return;
    run(ev.target, 'Sending the test order…', async () => {
      const r = await call('/api/kite/test-order', {});
      if (!r.ok) throw new Error(r.text);
      return r.text;
    });
  });
  const back = new URLSearchParams(location.search).get('kite');
  if (back) {
    say(back === 'done' ? 'Zerodha developer is connected.' : back, back === 'done' ? 'ok' : 'err');
    history.replaceState(null, '', location.pathname + location.hash);
  }
  call('/api/agent/status').then(show).catch(err => say(err.message, 'err'));
})();
