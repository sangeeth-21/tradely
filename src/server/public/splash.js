/* The opening screen: once per browser tab, until the first page has something to show (at most 8 seconds). */
(function () {
  try {
    if (window.top !== window || sessionStorage.getItem('tradely_opened')) return;
    sessionStorage.setItem('tradely_opened', '1');
  } catch (_e) {
    return; // private mode cannot remember, and a splash on every page would only get in the way
  }
  var box = document.createElement('div');
  box.id = 'splash';
  box.setAttribute('role', 'status');
  box.innerHTML =
    '<style>' +
    '#splash{position:fixed;inset:0;z-index:9999;display:grid;place-content:center;justify-items:center;gap:18px;background:#04060A;color:#EEF3FA;font:500 14px/1.5 "Inter Tight",system-ui,sans-serif;text-align:center;transition:opacity .25s}' +
    ':root[data-theme="light"] #splash{background:#F4F6F9;color:#0B1220}' +
    '#splash.bye{opacity:0;pointer-events:none}' +
    '#splash b{font-size:30px;font-weight:700;letter-spacing:.01em}' +
    '#splash p{margin:0;max-width:min(420px,84vw);opacity:.75}' +
    '#splash span{display:grid;gap:7px;justify-items:center}' +
    '#splash i{display:block;height:6px;border-radius:3px;animation:splash 1s ease-in-out infinite alternate}' +
    '#splash i:nth-child(1){width:46px;background:#19E58C}#splash i:nth-child(2){width:32px;background:currentColor;animation-delay:.15s}#splash i:nth-child(3){width:46px;background:#FF3B5C;animation-delay:.3s}' +
    '@keyframes splash{to{transform:scaleX(.55)}}' +
    '@media (prefers-reduced-motion:reduce){#splash i{animation:none}}' +
    '</style><span aria-hidden="true"><i></i><i></i><i></i></span><b>Tradely</b><p>Loading the market…</p>';
  document.documentElement.appendChild(box);
  var started = Date.now();

  fetch('/api/zerodha/status', { cache: 'no-store' }).then(function (r) { return r.json(); }).then(function (j) {
    if (j.problem) box.querySelector('p').textContent = j.problem;
    else if (!j.status.connected) box.querySelector('p').textContent = 'Zerodha is not connected. Log in on the Settings page.';
  }).catch(function () {});

  function drawn() {
    if (document.readyState === 'loading') return false;
    var frame = document.getElementById('obFrame');
    if (frame) return frame.classList.contains('ready');
    var page = document.getElementById('page');
    return !page || page.innerText.trim().length > 80;
  }
  var timer = setInterval(function () {
    var ms = Date.now() - started;
    if (ms < 8000 && (ms < 700 || !drawn())) return;
    clearInterval(timer);
    box.classList.add('bye');
    setTimeout(function () { box.remove(); }, 300);
  }, 100);
})();
