/* Settings: radar alerts, Telegram and paper trading. */
(function () {
  'use strict';
  const form = document.getElementById('alertsForm');
  if (!form) return;
  const $ = id => document.getElementById(id);
  const BOXES = ['zone', 'trap', 'top', 'mcx', 'paper', 'paper_eod'];
  const read = (k, d) => { try { return JSON.parse(localStorage.getItem(k)) ?? d; } catch { return d; } };
  const write = (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* private mode */ } };
  const say = (text, kind = '') => {
    $('alertsStatusMsg').className = `form-status ${kind}`;
    $('alertsStatusMsg').textContent = text;
  };
  async function call(url, body) {
    const res = await fetch(url, body === undefined ? { cache: 'no-store' } : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const out = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(out.error || `The local server answered HTTP ${res.status}`);
    return out;
  }
  function show(s) {
    for (const k of BOXES) form.elements[k].checked = s[k];
    form.elements.min_score.value = s.min_score;
    form.elements.cooldown_min.value = s.cooldown_min;
    form.elements.telegram_chat.value = s.telegram_chat;
    form.elements.telegram_token.value = '';
    form.elements.telegram_token.placeholder = s.telegram_saved ? 'Saved. Leave blank to keep it' : 'from @BotFather';
    $('telegramClear').hidden = !s.telegram_saved;
    $('telegramStatus').textContent = s.telegram_status ? `Last message: ${s.telegram_status}.` : '';
  }

  const canPopUp = 'Notification' in window;
  $('alertSound').checked = read('ob_alert_sound', true);
  $('alertDesktop').checked = read('ob_alert_desktop', false) && canPopUp && Notification.permission === 'granted';
  $('alertSound').addEventListener('change', ev => {
    write('ob_alert_sound', ev.target.checked);
    if (ev.target.checked) window.OBAlerts?.beep(1);
  });
  $('alertDesktop').addEventListener('change', async ev => {
    const on = ev.target.checked && canPopUp && (await Notification.requestPermission()) === 'granted';
    if (ev.target.checked && !on) say('This browser blocked pop-ups. Allow notifications for this site, then try again.', 'err');
    ev.target.checked = on;
    write('ob_alert_desktop', on);
  });

  form.addEventListener('submit', async ev => {
    ev.preventDefault();
    const f = form.elements;
    const body = Object.fromEntries(BOXES.map(k => [k, f[k].checked]));
    for (const k of ['min_score', 'cooldown_min', 'telegram_token', 'telegram_chat']) body[k] = f[k].value.trim();
    try {
      show(await call('/api/radar/settings', body));
      say('Alerts saved.', 'ok');
    } catch (err) {
      say(`Not saved: ${err.message}`, 'err');
    }
  });
  $('telegramClear').addEventListener('click', async () => {
    try {
      show(await call('/api/radar/settings', { telegram_clear: true }));
      say('Telegram token removed.', 'ok');
    } catch (err) {
      say(err.message, 'err');
    }
  });
  $('alertsTestBtn').addEventListener('click', async () => {
    try {
      await call('/api/radar/alerts/test', {});
      say('Test alert sent. It appears under the bell in the sidebar.', 'ok');
      window.OBAlerts?.poll();
      setTimeout(async () => {
        const s = await call('/api/radar/settings').catch(() => null);
        if (s?.telegram_status) $('telegramStatus').textContent = `Last message: ${s.telegram_status}.`;
      }, 3000);
    } catch (err) {
      say(err.message, 'err');
    }
  });
  call('/api/radar/settings').then(show).catch(err => say(`Could not load alert settings: ${err.message}`, 'err'));
})();
