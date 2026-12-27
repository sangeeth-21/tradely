/* The chat button on every page: talk with Claude about the AI Trader. */
(function () {
  'use strict';
  if (!document.body || document.getElementById('chatBtn')) return;
  const make = (tag, props, html) => { const e = Object.assign(document.createElement(tag), props); if (html) e.innerHTML = html; return e; };
  const btn = make('button', { id: 'chatBtn', type: 'button', title: 'Ask Claude' }, '<svg viewBox="0 0 24 24" aria-hidden="true" fill="currentColor"><path d="M10 3c4.400 0 8 2.900 8 6.500S14.400 16 10 16c-.8 0-1.600-.1-2.300-.3L4 17.500l.8-3.100C3.100 13.200 2 11.500 2 9.500 2 5.900 5.600 3 10 3z"/><path opacity=".6" d="M19.500 9.300c1.500 1 2.500 2.600 2.500 4.400 0 1.500-.7 2.900-1.800 3.900l.6 2.900-3.200-1.500c-.6.1-1.100.2-1.700.2-2.100 0-4-.8-5.200-2.100 4.900-.2 8.800-3.500 8.800-7.600z"/></svg>');
  btn.setAttribute('aria-label', 'Ask Claude about the AI Trader');
  btn.setAttribute('aria-expanded', 'false');
  const box = make('section', { id: 'chatBox', hidden: true }, `
    <header><div><b>Ask Claude</b><small id="chatState">About your AI Trader</small></div><button type="button" id="chatClose" aria-label="Close chat">✕</button></header>
    <div id="chatLog" role="log" aria-live="polite" tabindex="0"></div>
    <div id="chatHints"></div>
    <form id="chatForm"><textarea id="chatText" rows="1" maxlength="1000" placeholder="Write a message" aria-label="Your message"></textarea><button type="submit" aria-label="Send"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.200" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 19V5M6 11l6-6 6 6"/></svg></button></form>`);
  box.setAttribute('role', 'dialog');
  box.setAttribute('aria-label', 'Chat with Claude');
  document.body.append(btn, box);
  const $ = id => document.getElementById(id);
  const HINTS = ['What are you doing now?', 'What did you buy today?', 'Set 3% profit and 1.5% loss', 'What is my Zerodha balance?'];
  let messages = [];
  let waiting = false;
  let loaded = false;

  async function call(url, body) {
    const r = await fetch(url, body ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : { cache: 'no-store' });
    const out = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(out.error || `The server answered HTTP ${r.status}`);
    return out;
  }
  const label = p => [p.profit_pct !== undefined && `sell at +${p.profit_pct}%`, p.loss_pct !== undefined && `sell at −${p.loss_pct}%`, p.trader_on !== undefined && `turn the trader ${p.trader_on ? 'on' : 'off'}`].filter(Boolean).join(', ');
  const time = t => new Date(t).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', hour12: false });

  function draw(pending, error) {
    const log = $('chatLog');
    log.replaceChildren();
    const bubble = (who, text) => { const d = make('div', { className: `msg-${who}` }); d.append(make('p', { textContent: text })); log.append(d); return d; };
    if (!messages.length && !pending) bubble('claude', 'Hi, I am Claude. Ask me what the trader is doing, what it bought and why, or ask me to change your profit and loss margins.');
    for (const m of messages) {
      const d = bubble(m.role === 'user' ? 'user' : 'claude', m.text);
      if (m.proposal) {
        const text = label(m.proposal);
        const b = make('button', { type: 'button', className: 'chat-do', textContent: text[0].toUpperCase() + text.slice(1) });
        b.addEventListener('click', () => apply(m.id, b));
        d.append(b);
      }
      d.append(make('time', { textContent: time(m.at) }));
    }
    if (pending) { bubble('user', pending); bubble('claude', 'Thinking…').classList.add('wait'); }
    if (error) bubble('claude', error).classList.add('bad');
    $('chatHints').replaceChildren(...(messages.length || pending ? [] : HINTS.map(h => { const b = make('button', { type: 'button', textContent: h }); b.addEventListener('click', () => send(h)); return b; })));
    log.scrollTop = log.scrollHeight;
  }
  async function apply(id, b) {
    b.disabled = true;
    try {
      ({ messages } = await call('/api/agent/chat/apply', { id }));
      draw();
      $('chatState').textContent = 'Done. Your change is saved.';
      dispatchEvent(new Event('tradely:agent'));
    } catch (err) {
      draw(null, err.message);
    }
  }
  async function send(text) {
    if (waiting || !text.trim()) return;
    waiting = true;
    $('chatText').value = '';
    size();
    $('chatState').textContent = 'Claude is answering…';
    draw(text);
    try {
      ({ messages } = await call('/api/agent/chat', { text }));
      draw();
    } catch (err) {
      draw(null, err.message);
      $('chatText').value = text; // nothing the user wrote is lost
      size();
    }
    waiting = false;
    $('chatState').textContent = 'About your AI Trader';
  }
  const size = () => { const t = $('chatText'); t.style.height = 'auto'; t.style.height = `${Math.min(120, t.scrollHeight)}px`; };
  function toggle(open) {
    box.hidden = !open;
    btn.setAttribute('aria-expanded', String(open));
    document.body.classList.toggle('chat-open', open);
    if (!open) return btn.focus();
    draw();
    $('chatText').focus();
    if (!loaded) call('/api/agent/chat').then(r => { loaded = true; if (!waiting) { ({ messages } = r); draw(); } }).catch(err => draw(null, err.message));
  }
  btn.addEventListener('click', () => toggle(box.hidden));
  $('chatClose').addEventListener('click', () => toggle(false));
  $('chatForm').addEventListener('submit', ev => { ev.preventDefault(); send($('chatText').value); });
  $('chatText').addEventListener('input', size);
  $('chatText').addEventListener('keydown', ev => { if (ev.key === 'Enter' && !ev.shiftKey && !ev.isComposing) { ev.preventDefault(); send(ev.target.value); } });
  document.addEventListener('keydown', ev => { if (ev.key === 'Escape' && !box.hidden) toggle(false); });
})();
