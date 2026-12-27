(function () {
  'use strict';

  const linkError = (el, shown) => {
    const errorId = el.dataset?.error;
    if (!errorId) return;
    const ids = (el.getAttribute('aria-describedby') || '')
      .split(/\s+/)
      .filter(id => id && id !== errorId);
    if (shown) ids.push(errorId);
    if (ids.length) el.setAttribute('aria-describedby', ids.join(' '));
    else el.removeAttribute('aria-describedby');
  };

  // Single polite live-region announcer for field errors (validate-input-after-interaction)
  const announcer = document.createElement('div');
  announcer.setAttribute('aria-live', 'polite');
  announcer.classList.add('visually-hidden');
  document.body.append(announcer);
  let announceTimer;
  let announcedField;

  const spokenText = node => {
    const copy = node.cloneNode(true);
    copy.querySelectorAll('[aria-hidden="true"]').forEach(n => n.remove());
    copy
      .querySelectorAll('[role="img"][aria-label]')
      .forEach(n => n.replaceWith(`${n.getAttribute('aria-label')}: `));
    return copy.textContent.replace(/\s+/g, ' ').trim();
  };

  const announceError = el => {
    const errEl = el.dataset?.error ? document.getElementById(el.dataset.error) : null;
    if (!errEl) return;
    const label = el.labels?.[0] ? `${spokenText(el.labels[0])}: ` : '';
    clearTimeout(announceTimer);
    announcer.textContent = '';
    announcedField = el;
    announceTimer = setTimeout(() => {
      announcer.textContent = label + spokenText(errEl);
    }, 500);
  };

  const supportsUserInvalid = CSS.supports('selector(:user-invalid)');
  const supportsHas = CSS.supports('selector(:has(a))');
  const dirtyState = new WeakMap();
  const flagged = new WeakSet();
  const announced = new WeakSet();

  const updateFallbackClasses = (input, isInvalid) => {
    if (!supportsUserInvalid) {
      input.classList.toggle('user-invalid-fallback', isInvalid);
      input.classList.toggle('user-valid-fallback', !isInvalid);
    }
    if (!supportsHas) {
      for (const selector of ['.field', '.card-section']) {
        const container = input.closest(selector);
        if (container) {
          const anyErr = container.querySelector(':is(:user-invalid, .user-invalid-fallback)');
          container.classList.toggle('has-error-fallback', Boolean(anyErr));
        }
      }
    }
  };

  const syncAria = (el, announce = false, forceInvalid = false) => {
    if (!el.matches?.('input, select, textarea')) return;
    const isInvalid =
      forceInvalid ||
      (supportsUserInvalid ? el.matches(':user-invalid') : el.classList.contains('user-invalid-fallback'));
    if (isInvalid) {
      if (announce && !announced.has(el)) {
        announceError(el);
        announced.add(el);
      }
      el.setAttribute('aria-invalid', 'true');
      linkError(el, true);
      flagged.add(el);
    } else if (flagged.has(el) || el.getAttribute('aria-invalid') !== 'true') {
      el.setAttribute('aria-invalid', 'false');
      linkError(el, false);
      flagged.delete(el);
      announced.delete(el);
      if (announcedField === el) {
        clearTimeout(announceTimer);
        announcer.textContent = '';
      }
    }
  };

  const initValidation = () => {
    document.querySelectorAll('input, select, textarea').forEach(el => {
      el.setAttribute('aria-invalid', 'false');
    });

    if (!supportsUserInvalid) {
      const handleFallback = event => {
        const input = event.target;
        if (!input?.checkValidity) return;
        if (event.type === 'invalid') {
          dirtyState.set(input, { hasInteracted: true, hasBlurred: true });
          updateFallbackClasses(input, !input.validity.valid);
          return;
        }
        const state = dirtyState.get(input) || { hasInteracted: false, hasBlurred: false };
        if (event.type === 'input' || event.type === 'change') {
          state.hasInteracted = true;
          dirtyState.set(input, state);
          if (state.hasBlurred) updateFallbackClasses(input, !input.validity.valid);
        } else if (event.type === 'blur') {
          state.hasBlurred = true;
          dirtyState.set(input, state);
          if (state.hasInteracted) updateFallbackClasses(input, !input.validity.valid);
        }
      };
      document.addEventListener('blur', handleFallback, true);
      document.addEventListener('input', handleFallback);
      document.addEventListener('change', handleFallback);
      document.addEventListener('invalid', handleFallback, true);
    }

    document.addEventListener('blur', e => syncAria(e.target, true), true);
    document.addEventListener('input', e => {
      if (e.target.hasAttribute?.('aria-invalid')) syncAria(e.target, false);
    });
    document.addEventListener('change', e => syncAria(e.target, true), true);
    document.addEventListener(
      'invalid',
      e => {
        announced.add(e.target);
        syncAria(e.target, false, true);
      },
      true
    );
  };

  const setFormStatus = (el, text, kind = '') => {
    if (!el) return;
    el.className = 'form-status' + (kind ? ` ${kind}` : '');
    el.textContent = text;
  };

  const validateFormOrFocus = form => {
    if (form.checkValidity()) return true;
    const firstInvalid = form.querySelector(':invalid');
    if (firstInvalid) {
      updateFallbackClasses(firstInvalid, true);
      syncAria(firstInvalid, false, true);
      firstInvalid.focus();
    }
    return false;
  };

  const bindSecretToggle = (btnId, inputId, label) => {
    const btn = document.getElementById(btnId);
    const input = document.getElementById(inputId);
    if (!btn || !input) return null;
    const setVisible = visible => {
      input.type = visible ? 'text' : 'password';
      btn.setAttribute('aria-pressed', visible ? 'true' : 'false');
      btn.setAttribute('aria-label', visible ? `Hide ${label}` : `Show ${label}`);
      btn.textContent = visible ? 'Hide' : 'Show';
    };
    btn.addEventListener('click', () => setVisible(input.type !== 'text'));
    return { input, reset: () => setVisible(false) };
  };

  let zerodhaTransportDirty = false;
  let zerodhaServerTransport = 'auto';

  // inputs=false (the periodic status refresh) updates only badges and text, never what is typed
  const renderZerodhaStatus = (z, st, { inputs = true } = {}) => {
    const badge = document.getElementById('zerodhaStatusBadge');
    const meta = document.getElementById('zerodhaMeta');
    const urlInput = document.getElementById('zerodhaMcpUrl');
    const transportSel = document.getElementById('zerodhaMcpTransport');
    const feed = document.getElementById('zerodhaFeed');
    const loginBtn = document.getElementById('zerodhaLoginBtn');
    const disBtn = document.getElementById('zerodhaDisconnectBtn');

    if (inputs && urlInput && z.mcpUrl && document.activeElement !== urlInput) urlInput.value = z.mcpUrl;
    if (z.mcpTransport) zerodhaServerTransport = z.mcpTransport;
    if (inputs && transportSel && z.mcpTransport && document.activeElement !== transportSel) {
      transportSel.value = ['auto', 'http', 'sse'].includes(z.mcpTransport) ? z.mcpTransport : 'auto';
      transportSel.disabled = z.mcpTransport === 'stdio';
      zerodhaTransportDirty = false;
    }

    if (badge) {
      let cls = 'status-pill';
      let txt = 'Not connected';
      if (z.connected) {
        cls += ' ok';
        txt = `Connected${z.user?.userName ? ' · ' + z.user.userName : ''}`;
      } else if (z.authFailed || z.tokenExpired) {
        cls += ' err';
        txt = 'Signed out · Log in again';
      }
      badge.className = cls;
      badge.textContent = txt;
    }
    if (loginBtn) loginBtn.textContent = z.connected ? 'Log in again' : 'Log in with Zerodha';

    if (meta) {
      meta.className = 'help-text' + (z.connected || !z.authFailed ? '' : ' is-err');
      meta.textContent = z.connected
        ? 'All prices, candles and open interest come from your Zerodha account. This site only reads market data and never places orders.'
        : z.authFailed || z.tokenExpired
        ? 'Zerodha ended the session, so prices have stopped. Log in again to continue.'
        : 'Log in once to load all F&O stocks with live prices. This site only reads market data and never places orders.';
    }
    if (feed) {
      const tape = st.tape || {};
      const limited = /429|rate limit/i.test(z.lastError || '');
      feed.textContent = !z.connected
        ? ''
        : `${tape.total || 0} stocks and ${z.futuresLive || 0} futures priced · charts loaded for ${tape.ready || 0} of ${tape.total || 0}${
            limited ? ' · waiting for Zerodha’s request limit, then loading continues' : ''
          }`;
    }

    if (disBtn) disBtn.hidden = !(z.connected || z.hasToken);
  };

  // The rule fields are filled once (and again after a save), so a status refresh never wipes an
  // edit in progress; inputs=false refreshes only badges and status text.
  let rulesLoaded = false;
  const refreshState = async ({ inputs = true, rules = false } = {}) => {
    try {
      const res = await fetch('/api/state', { cache: 'no-store' });
      if (!res.ok) return;
      const st = await res.json();
      renderZerodhaStatus(st.zerodhaMcp || {}, st, { inputs });

      if (rulesLoaded && !rules) return;
      rulesLoaded = true;
      const cfg = st.config || {};
      const setVal = (id, val) => {
        const el = document.getElementById(id);
        if (el) el.value = val;
      };
      setVal('cfgPollInterval', cfg.pollIntervalSec ?? 60);
      setVal('cfgTopN', cfg.topN ?? 5);
      setVal('cfgMinAgree', cfg.minAgree ?? 4);
      setVal('cfgObProx', cfg.obProximityPct ?? 0.5);
      setVal('cfgConfirmPolls', cfg.confirmPolls ?? 2);
      setVal('cfgMinPrice', cfg.minPrice ?? 0);
      setVal('cfgWatchlist', (cfg.watchlist || []).join(', '));
      setVal('cfgIgnore', (cfg.ignoreSymbols || []).join(', '));
    } catch {
      // Ignore transient load error
    }
  };

  initValidation();
  refreshState();
  // keep the connection badges current (the live feed can drop or recover while this page is open)
  if (typeof setInterval === 'function') {
    const statusTimer = setInterval(() => refreshState({ inputs: false }), 15000);
    statusTimer?.unref?.();
  }

  const initMarketStatus = () => {
    const pill = document.getElementById('settingsMarketPill');
    if (!pill) return;
    const render = () => {
      if (!window.NSEMarketHours?.getMarketStatus) return;
      const ms = window.NSEMarketHours.getMarketStatus(new Date());
      pill.className = 'market-status-pill ' + (ms.open ? 'is-open' : 'is-closed');
      pill.textContent = `NSE ${ms.shortText}`;
      pill.title = ms.detailText;
      pill.setAttribute('aria-label', ms.detailText);
    };
    render();
    if (typeof setInterval === 'function') setInterval(render, 1000);
  };
  initMarketStatus();

  const initFxControls = () => {
    const toggleBtn = document.getElementById('fxToggleBtn');
    const toggleLabel = document.getElementById('fxToggleLabel');
    const badge = document.getElementById('fxStatusBadge');
    const msgEl = document.getElementById('fxStatusMsg');
    if (!toggleBtn) return;

    const readPaused = () => {
      try {
        return localStorage.getItem('ob_fx_paused') === '1';
      } catch {
        return false;
      }
    };

    const syncFxUi = (paused, announce = false) => {
      const playing = !paused;
      toggleBtn.setAttribute('aria-checked', String(playing));
      toggleBtn.setAttribute('aria-label', playing ? 'Play FX enabled. Click to Pause FX' : 'Pause FX enabled. Click to Play FX');
      toggleBtn.classList.toggle('is-on', playing);
      toggleBtn.classList.toggle('is-paused', paused);
      if (toggleLabel) toggleLabel.textContent = playing ? 'Play FX' : 'Pause FX';
      if (badge) {
        badge.className = 'status-pill ' + (paused ? 'warn' : 'ok');
        badge.textContent = paused ? 'FX Paused' : 'FX Playing';
      }
      if (announce) {
        setFormStatus(
          msgEl,
          paused
            ? 'Ambient FX paused. Order Block stage saves CPU & GPU until resumed.'
            : 'Ambient FX enabled on Order Block stage.',
          'ok'
        );
      }
    };

    const setFxPaused = paused => {
      try {
        localStorage.setItem('ob_fx_paused', paused ? '1' : '0');
      } catch {
        // Ignore storage restrictions
      }
      syncFxUi(Boolean(paused), true);
    };

    syncFxUi(readPaused(), false);
    toggleBtn.addEventListener('click', () => setFxPaused(!readPaused()));
    window.addEventListener?.('storage', e => {
      if (e && e.key === 'ob_fx_paused') syncFxUi(e.newValue === '1', false);
    });
  };
  initFxControls();

  const zerodhaTokenToggle = bindSecretToggle('toggleZerodhaTokenBtn', 'zerodhaMcpToken', 'Zerodha MCP Token');
  const zerodhaTokenInput = zerodhaTokenToggle?.input || document.getElementById('zerodhaMcpToken');
  const zerodhaStatusMsg = document.getElementById('zerodhaStatusMsg');
  const zerodhaTransportEl = document.getElementById('zerodhaMcpTransport');
  if (zerodhaTransportEl) {
    zerodhaTransportEl.addEventListener('change', () => {
      zerodhaTransportDirty = true;
    });
  }

  const buildZerodhaConfigPayload = () => {
    const payload = {
      mcpUrl: document.getElementById('zerodhaMcpUrl')?.value.trim(),
    };
    if (zerodhaTransportDirty && zerodhaServerTransport !== 'stdio' && zerodhaTransportEl) {
      payload.mcpTransport = zerodhaTransportEl.value;
    }
    return payload;
  };

  const zerodhaLoginBtn = document.getElementById('zerodhaLoginBtn');
  if (zerodhaLoginBtn) {
    zerodhaLoginBtn.addEventListener('click', async () => {
      zerodhaLoginBtn.disabled = true;
      setFormStatus(zerodhaStatusMsg, 'Opening the Zerodha login…');
      try {
        const cfgRes = await fetch('/api/zerodha/config', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(buildZerodhaConfigPayload()),
        });
        const cfgData = await cfgRes.json().catch(() => ({}));
        if (!cfgRes.ok || cfgData.ok === false) {
          setFormStatus(zerodhaStatusMsg, cfgData.error || 'Failed to save Zerodha MCP settings.', 'err');
          return;
        }
        const res = await fetch('/api/zerodha/login', { method: 'POST' });
        const data = await res.json().catch(() => ({}));
        if (!res.ok || !data.ok) {
          setFormStatus(zerodhaStatusMsg, data.error || 'Failed to get Kite MCP login URL.', 'err');
          return;
        }
        if (data.loginUrl) {
          if (data.authMode === 'oauth2') {
            setFormStatus(zerodhaStatusMsg, 'Taking you to Zerodha to log in…', 'ok');
            window.location.href = data.loginUrl;
            return;
          }
          window.open?.(data.loginUrl, '_blank', 'noopener');
          setFormStatus(
            zerodhaStatusMsg,
            `Authorize in the opened Kite tab (${data.loginUrl}), then open Advanced and click "Save & check connection".`,
            'ok'
          );
        } else if (data.connected) {
          setFormStatus(zerodhaStatusMsg, 'Already logged in to Zerodha.', 'ok');
          refreshState();
        }
      } catch {
        setFormStatus(zerodhaStatusMsg, 'Network error contacting Zerodha MCP login endpoint.', 'err');
      } finally {
        zerodhaLoginBtn.disabled = false;
      }
    });
  }

  const zerodhaForm = document.getElementById('zerodhaMcpForm');
  const zerodhaVerifyBtn = document.getElementById('zerodhaVerifyBtn');
  if (zerodhaForm) {
    zerodhaForm.addEventListener('submit', async e => {
      e.preventDefault();
      if (zerodhaVerifyBtn) zerodhaVerifyBtn.disabled = true;
      setFormStatus(zerodhaStatusMsg, 'Checking the connection…');
      try {
        const cfgRes = await fetch('/api/zerodha/config', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(buildZerodhaConfigPayload()),
        });
        const cfgData = await cfgRes.json().catch(() => ({}));
        if (!cfgRes.ok || cfgData.ok === false) {
          setFormStatus(zerodhaStatusMsg, cfgData.error || 'Failed to save Zerodha MCP settings.', 'err');
          return;
        }
        const res = await fetch('/api/zerodha/token', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            token: zerodhaTokenInput?.value.trim() || '',
            activate: true,
          }),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok || !data.ok) {
          setFormStatus(
            zerodhaStatusMsg,
            data.error || 'Zerodha did not accept the connection. Click "Log in with Zerodha" first.',
            'err'
          );
          return;
        }
        if (zerodhaTokenInput) zerodhaTokenInput.value = '';
        zerodhaTokenToggle?.reset();
        setFormStatus(
          zerodhaStatusMsg,
          'Connected. Prices are loading.',
          'ok'
        );
        refreshState();
      } catch {
        setFormStatus(zerodhaStatusMsg, 'Network error verifying Zerodha MCP session.', 'err');
      } finally {
        if (zerodhaVerifyBtn) zerodhaVerifyBtn.disabled = false;
      }
    });
  }

  const zerodhaDisBtn = document.getElementById('zerodhaDisconnectBtn');
  if (zerodhaDisBtn) {
    zerodhaDisBtn.addEventListener('click', async () => {
      await fetch('/api/zerodha/disconnect', { method: 'POST' });
      if (zerodhaTokenInput) zerodhaTokenInput.value = '';
      setFormStatus(zerodhaStatusMsg, 'Disconnected from Zerodha.', 'ok');
      refreshState();
    });
  }

  const rulesForm = document.getElementById('rulesForm');
  const rulesStatus = document.getElementById('rulesStatusMsg');
  const saveRulesBtn = document.getElementById('saveRulesBtn');
  if (rulesForm) {
    rulesForm.addEventListener('submit', async e => {
      e.preventDefault();
      if (!validateFormOrFocus(rulesForm)) return;

      const splitList = str =>
        String(str || '')
          .split(',')
          .map(s => s.trim().toUpperCase())
          .filter(Boolean);

      const payload = {
        pollIntervalSec: Number(document.getElementById('cfgPollInterval')?.value || 60),
        topN: Number(document.getElementById('cfgTopN')?.value || 5),
        minAgree: Number(document.getElementById('cfgMinAgree')?.value || 4),
        obProximityPct: Number(document.getElementById('cfgObProx')?.value || 0.5),
        confirmPolls: Number(document.getElementById('cfgConfirmPolls')?.value || 2),
        minPrice: Number(document.getElementById('cfgMinPrice')?.value || 0),
        watchlist: splitList(document.getElementById('cfgWatchlist')?.value),
        ignoreSymbols: splitList(document.getElementById('cfgIgnore')?.value),
      };

      if (saveRulesBtn) saveRulesBtn.disabled = true;
      setFormStatus(rulesStatus, 'Saving rules & refreshing live snapshot…');
      try {
        const res = await fetch('/api/settings', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok || data.ok === false) {
          setFormStatus(rulesStatus, `Rules not saved: ${data.error || `server error (HTTP ${res.status})`}.`, 'err');
          return;
        }
        const pollRes = await fetch('/api/poll', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: '{}',
        });
        setFormStatus(
          rulesStatus,
          pollRes.ok ? 'Rules saved and live feed refreshed.' : 'Rules saved; they apply from the next poll.',
          'ok'
        );
        refreshState({ rules: true }); // show the values as saved (the server clamps them into range)
      } catch {
        setFormStatus(rulesStatus, 'Failed to save rules. Please try again.', 'err');
      } finally {
        if (saveRulesBtn) saveRulesBtn.disabled = false;
      }
    });
  }
})();
