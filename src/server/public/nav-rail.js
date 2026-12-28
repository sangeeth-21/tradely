(function () {
  // [group, path, label, icon paths (24x24 stroke)]
  var NAV = [
    ['', '/', 'Home', '<path d="M4 11l8-7 8 7v9h-5v-6H9v6H4z"/>'],
    ['MARKET', '/app/board', 'Board', '<path d="M4 6h10M4 12h16M4 18h7"/>'],
    ['MARKET', '/app/orderblock', 'Order Block', '<path d="M7 3v4m0 8v6m10-18v6m0 8v4"/><rect x="4.5" y="7" width="5" height="8" rx="1"/><rect x="14.5" y="9" width="5" height="8" rx="1"/>'],
    ['MARKET', '/app/charts', 'Charts', '<path d="M4 20V4m0 16h16M8 16l4-5 3 3 5-7"/>'],
    ['MARKET', '/app/mcx', 'MCX', '<path d="M12 3c4 5 6 8 6 11a6 6 0 01-12 0c0-3 2-6 6-11z"/>'],
    ['MARKET', '/app/xray', 'X-Ray', '<circle cx="7" cy="8" r="2"/><circle cx="16" cy="6" r="2.500"/><circle cx="10" cy="16" r="2.500"/><circle cx="18" cy="16" r="1.500"/>'],
    ['TRADE', '/app/daytrader', 'Day Trader', '<circle cx="12" cy="13" r="7.500"/><path d="M12 9v4l3 2M9.500 2.500h5"/>'],
    ['TRADE', '/app/trader', 'AI Trader', '<rect x="5" y="8" width="14" height="11" rx="3"/><path d="M12 8V4m-3 9h.01M15 13h.01M9.5 16h5M2.5 12v3m19-3v3"/>'],
    ['TRADE', '/app/skills', 'Skills', '<path d="M12 3l2.500 5.500L20 11l-5.500 2.500L12 19l-2.500-5.500L4 11l5.500-2.500zM19 17v4m-2-2h4"/>'],
    ['OTHER SITE', '/FTT', 'FTT Signals', '<path d="M7 20V6m0 0L3.500 9.500M7 6l3.500 3.500M17 4v14m0 0l-3.500-3.500M17 18l3.500-3.500"/>'],
    ['ACCOUNT', '/app/settings', 'Settings', '<path d="M4 7h9m5 0h2M4 17h2m5 0h9"/><circle cx="15.500" cy="7" r="2.500"/><circle cx="8.500" cy="17" r="2.500"/>'],
  ];
  var MAIN = ['/', '/app/board', '/app/charts', '/app/trader']; // always on the phone's bar; the rest is under More
  var ALIAS = { '/app': '/', '/app/home': '/', '/settings': '/app/settings' };

  function navHtml(path) {
    var group = '';
    return NAV.map(function (n) {
      var head = '';
      if (n[0] !== group) {
        group = n[0];
        head = '<div class="rail-sep"></div><div class="rail-group">' + group + '</div>';
      }
      var on = path === n[1];
      return head + '<a href="' + n[1] + '" class="rail-item' + (MAIN.indexOf(n[1]) < 0 ? '' : ' rail-main') + (on ? ' active' : '') + '" data-tip="' + n[2] + '" aria-label="' + n[2] + '"' + (on ? ' aria-current="page"' : '') + '>' +
        '<span class="rail-ic" aria-hidden="true"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.800" stroke-linecap="round" stroke-linejoin="round">' + n[3] + '</svg></span>' +
        '<span class="rail-lbl">' + n[2] + '</span></a>';
    }).join('');
  }

  function railStatus(aside) {
    var mkt = aside.querySelector && aside.querySelector('.rail-mkt');
    if (!mkt) return;
    var tick = function () {
      var ms = window.NSEMarketHours && window.NSEMarketHours.getMarketStatus(new Date());
      if (!ms) return;
      mkt.classList.toggle('open', ms.open);
      mkt.title = ms.detailText;
      mkt.querySelector('.rail-lbl').textContent = ms.open ? 'Open · closes in ' + ms.countdownText : 'Closed · opens ' + ms.targetTimeText.replace(' IST', '');
    };
    tick();
    setInterval(tick, 20000);
    zerodhaStatus(aside);
    setInterval(function () { if (!document.hidden) zerodhaStatus(aside); }, 30000);
  }

  /** The account row, and a line on top of every page while Zerodha sends no prices (Order Block has its own). */
  function zerodhaStatus(aside) {
    fetch('/api/zerodha/status', { cache: 'no-store' }).then(function (r) { return r.json(); }).then(function (j) {
      var st = j.status || {};
      var name = (st.user && st.user.userName) || '';
      var initials = name ? name.split(/\s+/).slice(0, 2).map(function (w) { return w[0]; }).join('').toUpperCase() : 'Z';
      document.querySelectorAll('.rail-av').forEach(function (av) { av.textContent = initials; });
      aside.querySelector('.rail-name').textContent = name || 'Zerodha';
      aside.querySelector('.rail-conn').textContent = j.problem ? 'Zerodha not answering' : st.connected ? 'Zerodha connected' : 'Not connected · log in';
      var main = document.querySelector('main');
      var bar = document.getElementById('obProblem');
      if (!j.problem || !main || document.getElementById('obFrame')) return bar && bar.remove();
      if (!bar) {
        bar = document.createElement('div');
        bar.id = 'obProblem';
        bar.setAttribute('role', 'status');
        main.parentNode.insertBefore(bar, main);
      }
      if (bar.textContent !== j.problem) bar.textContent = j.problem;
    }).catch(function () {});
  }

  function mountNavRail() {
    if (!document.body || !document.body.classList.contains('has-ob-rail')) return;
    if (document.getElementById('obSideRail')) return;

    let path = (location.pathname.replace(/\/+$/, '') || '/').toLowerCase();
    path = ALIAS[path] || path;
    let expanded = false;
    if (window.innerWidth >= 1180) {
      try {
        expanded = localStorage.getItem('ob_rail_collapsed') !== '1';
      } catch (_e) {
        expanded = true;
      }
      if (expanded) document.body.classList.toggle('rail-expanded', true);
    }

    const aside = document.createElement('aside');
    aside.className = 'ob-side-rail';
    aside.id = 'obSideRail';
    aside.setAttribute('aria-label', 'Primary Navigation');
    aside.innerHTML =
      '<div class="rail-top">' +
        '<a href="/" class="rail-logo" title="Home">' +
          '<img class="rail-mark" src="/favicon.svg" alt="" width="30" height="30">' +
          '<span class="rail-lbl rail-brand-lbl">Tradely</span>' +
        '</a>' +
        '<button type="button" class="rail-collapse" id="obRailToggle" title="Expand / Collapse sidebar" aria-label="Toggle sidebar">' + (expanded ? '«' : '»') + '</button>' +
        '<nav class="rail-nav">' + navHtml(path) + '<button type="button" class="rail-item rail-more" id="obRailMore" aria-expanded="false"><span class="rail-ic" aria-hidden="true"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M5 7h14M5 12h14M5 17h14"/></svg></span><span class="rail-lbl">More</span></button></nav>' +
      '</div>' +
      '<div class="rail-bottom">' +
        '<div class="rail-mkt" role="status" aria-live="off"><i></i><span class="rail-lbl">NSE</span></div>' +
        '<a href="/app/settings" class="rail-user" title="Zerodha account"><span class="rail-av">Z</span>' +
          '<span class="rail-lbl"><span class="rail-name">Zerodha</span><small class="rail-conn">Checking…</small></span></a>' +
      '</div>';

    document.body.insertBefore(aside, document.body.firstChild);
    var main = document.querySelector('main');
    if (main && !document.getElementById('obFrame')) { // phones: the way to the FTT site on top of every page (Order Block fills the screen, so there it is under More)
      var sw = document.createElement('nav');
      sw.className = 'site-switch';
      sw.setAttribute('aria-label', 'Choose a site');
      sw.innerHTML = '<a href="/" aria-current="page">Tradely</a><a href="/FTT">FTT Signals</a>';
      main.parentNode.insertBefore(sw, main);
    }
    railStatus(aside);

    const syncRailWidthVar = function () {
      document.documentElement.style.setProperty('--rail-w', aside.offsetWidth + 'px');
    };
    syncRailWidthVar();
    requestAnimationFrame(function () {
      document.body.classList.add('rail-ready');
    });

    const more = document.getElementById('obRailMore');
    const openMore = function (on) {
      aside.classList.toggle('open', on);
      more.setAttribute('aria-expanded', String(on));
      more.querySelector('.rail-lbl').textContent = on ? 'Close' : 'More';
    };
    if (more) {
      if (MAIN.indexOf(path) < 0) more.classList.add('active');
      more.addEventListener('click', function () { openMore(!aside.classList.contains('open')); });
      document.addEventListener('click', function (ev) { if (!aside.contains(ev.target)) openMore(false); });
      document.addEventListener('keydown', function (ev) { if (ev.key === 'Escape') openMore(false); });
    }

    const toggleBtn = document.getElementById('obRailToggle');
    if (toggleBtn) {
      toggleBtn.addEventListener('click', function () {
        const exp = document.body.classList.toggle('rail-expanded');
        toggleBtn.textContent = exp ? '«' : '»';
        try {
          localStorage.setItem('ob_rail_collapsed', exp ? '0' : '1');
        } catch (_e) {
          // private mode: the choice just is not remembered
        }
        document.documentElement.style.setProperty('--rail-w', exp ? '232px' : '66px');
      });
    }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', mountNavRail);
  } else {
    mountNavRail();
  }
})();
