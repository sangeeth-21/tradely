(function () {
  'use strict';
  const $ = id => document.getElementById(id);
  const frame = $('obFrame');
  const OPEN_SEC = 9 * 3600 + 15 * 60;
  const FIRST_RANKS_SEC = OPEN_SEC + 60; // the first 1-minute candle has to finish before anything can be ranked
  const started = Date.now();
  let skipWait = false;

  const setText = (el, text) => el.textContent !== text && (el.textContent = text);

  /** The framed terminal's live feed; null while the frame is still loading. */
  function feed() {
    try {
      return frame.contentWindow.OBF_FEED || null;
    } catch {
      return null;
    }
  }

  function reveal() {
    if (frame.classList.contains('ready')) return;
    let drawn = false;
    try {
      const d = frame.contentDocument;
      drawn = Boolean(d.querySelector('#tickets > *, #stack > *, #obWaiting'));
    } catch {
      drawn = true;
    }
    if (drawn || Date.now() - started > 8000) frame.classList.add('ready');
  }

  function wait(ms) {
    const sec = ms.ist.secondsOfDay;
    const early = ms.phase === 'PRE_OPEN' || (ms.open && sec < FIRST_RANKS_SEC);
    const show = early && !skipWait;
    $('obWait').hidden = !show;
    frame.inert = show;
    if (!show) return;
    setText($('obWaitTitle'), ms.open ? 'The session is open' : 'Session starts at 09:15');
    setText($('obWaitText'), ms.open ? 'Waiting for the first minute of trading to finish.' : 'Rankings appear here a minute after the open and keep refreshing.');
    const left = (ms.open ? FIRST_RANKS_SEC : OPEN_SEC) - sec;
    setText($('obCount'), `${String(Math.floor(left / 60)).padStart(2, '0')}:${String(left % 60).padStart(2, '0')}`);
    $('obWaitSkip').hidden = ms.open;
  }

  function status(f) {
    const meta = f?.data?.meta;
    const badge = f?.badge;
    const tape = meta?.tape;
    const login = badge?.kind === 'expired' || badge?.kind === 'sample';
    $('obLogin').hidden = !login;
    $('obLive').hidden = badge?.kind !== 'live';
    $('obClose').hidden = badge?.kind !== 'closed';
    if (badge?.kind === 'closed') setText($('obClose'), badge.text);

    let text = '';
    let bad = true;
    if (f?.failed) text = 'Cannot reach the local server. Retrying…';
    else if (badge?.kind === 'expired') text = 'Zerodha signed you out. Log in again for live prices.';
    else if (badge?.kind === 'sample') text = 'Sample stocks, not live prices. Log in with Zerodha.';
    else if (badge?.kind === 'stalled') text = 'Prices have stopped updating. Reconnecting…';
    else if (meta?.problem) text = meta.problem;
    else if (tape && tape.ready < tape.total * 0.95) {
      text = `Loading charts: ${tape.ready} of ${tape.total}`;
      bad = false;
    }
    $('obStatus').hidden = !text;
    $('obStatus').classList.toggle('bad', bad);
    setText($('obStatusText'), text);
  }

  function tick() {
    const ms = window.NSEMarketHours.getMarketStatus(new Date());
    const mkt = $('obMkt');
    mkt.classList.toggle('open', ms.open);
    mkt.title = ms.detailText;
    setText(mkt, ms.shortText);
    wait(ms);
    status(feed());
    reveal();
  }

  $('obWaitSkip').addEventListener('click', () => {
    skipWait = true;
    tick();
    frame.focus();
  });
  // the search box lives in the frame: its shortcut works from the page around it too
  document.addEventListener('keydown', e => {
    if ((e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 'k') {
      e.preventDefault();
      frame.focus();
      frame.contentWindow.postMessage({ t: 'ob-find' }, location.origin);
    }
  });
  tick();
  setInterval(tick, 1000);
  const fast = setInterval(() => {
    reveal();
    if (frame.classList.contains('ready')) clearInterval(fast);
  }, 100);
})();
