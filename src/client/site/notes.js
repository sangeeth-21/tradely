(function () {
  'use strict';
  const { esc, api, confirmDelete, page } = window.OB;
  const community = page.dataset.page === 'Community';
  const cfg = community
    ? { kind: 'setup', title: 'Community', intro: 'Write up a setup and copy it to share with your trading group. Posts are saved only on this computer: nobody else sees them here.', form: 'Save a setup', tags: ['Bullish', 'Bearish', 'Watching', 'Lesson'], place: 'What you see: the zone, the trigger, and what would prove it wrong', empty: 'No setups saved yet.' }
    : { kind: 'feedback', title: 'Feedback', intro: 'Keep a list of problems and ideas for this site. It is saved only on this computer and is not sent to anyone.', form: 'Write feedback', tags: ['Problem', 'Idea', 'Question'], place: 'What happened, or what would help', empty: 'No feedback written yet.' };
  page.classList.add('narrow');
  page.innerHTML = `
    <div class="head"><div><h1>${cfg.title}</h1><p class="muted">${cfg.intro}</p></div></div>
    <div class="stack"><section class="panel" id="new"><header><h2>${cfg.form}</h2></header><form class="form" id="form">
      ${community ? '<label>Symbol (optional)<input name="symbol" maxlength="20" autocapitalize="characters" autocomplete="off" placeholder="RELIANCE"></label>' : ''}
      <label>Type<select name="tag">${cfg.tags.map(t => `<option>${t}</option>`).join('')}</select></label>
      <label class="wide">${community ? 'Your setup' : 'Your feedback'}<textarea name="text" required maxlength="2000" placeholder="${cfg.place}"></textarea></label>
      <div class="wide row"><button class="btn main" id="save">Save</button><span class="msg" id="msg" role="status"></span></div></form></section>
      <section class="panel"><header><h2>${community ? 'Your setups' : 'Your feedback'}</h2></header><div id="list"></div></section></div>`;
  const $ = id => document.getElementById(id);
  const msg = (text, kind = '') => { $('msg').textContent = text; $('msg').className = `msg ${kind}`; };
  let notes = [];

  async function load() {
    try {
      notes = (await api(`/api/notes?kind=${cfg.kind}`)).notes;
      $('list').innerHTML = notes.length
        ? notes.map(n => `<article class="post"><div class="row">${n.symbol ? `<b>${esc(n.symbol)}</b>` : ''}${n.tag ? `<span class="tag">${esc(n.tag)}</span>` : ''}<span class="muted" style="font-size:12px">${esc(new Date(n.at).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }))}</span></div>
            <p class="txt">${esc(n.text)}</p><div class="row"><button class="btn small" data-copy="${n.id}">Copy</button><button class="btn small" data-del="${n.id}">Delete</button></div></article>`).join('')
        : `<div class="empty">${cfg.empty}</div>`;
    } catch (err) {
      $('list').innerHTML = `<div class="empty">Could not load: ${esc(err.message)}</div>`;
    }
  }

  $('form').addEventListener('submit', async ev => {
    ev.preventDefault();
    $('save').disabled = true;
    try {
      await api('/api/notes', 'POST', { kind: cfg.kind, ...Object.fromEntries(new FormData(ev.target)) });
      ev.target.reset();
      msg('Saved.', 'ok');
      await load();
    } catch (err) {
      msg(err.message, 'err');
    } finally {
      $('save').disabled = false;
    }
  });
  $('list').addEventListener('click', async ev => {
    const { copy, del } = ev.target.dataset;
    if (copy) {
      const n = notes.find(x => x.id === Number(copy));
      try {
        await navigator.clipboard.writeText([[n.symbol, n.tag].filter(Boolean).join(' · '), n.text].filter(Boolean).join('\n'));
        ev.target.textContent = 'Copied';
      } catch {
        ev.target.textContent = 'Copy blocked by the browser';
      }
      setTimeout(() => (ev.target.textContent = 'Copy'), 1500);
    } else if (del) {
      confirmDelete(ev.target, () => api(`/api/notes/${del}`, 'DELETE').then(load, err => msg(err.message, 'err')));
    }
  });
  load();
  if (location.hash === '#new') $('form').elements[0].focus();
})();
