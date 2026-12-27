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
    $('claudeMeta').textContent = !c ? '' : !c.ok ? c.note : c.via === 'key' ? 'Connected with your API key. Each request is billed to your Claude Platform account.' : `Connected through the Claude Code login on this computer${c.plan ? ` (${c.plan} plan)` : ''}. Requests use your plan’s allowance.`;
    $('claudeRemove').hidden = c?.via !== 'key';
    $('claudeMode').textContent = `The AI Trader is ${s.enabled ? 'on' : 'off'} and uses paper money. It cannot place real Zerodha orders.`;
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
  load();
})();
