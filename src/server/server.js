'use strict';

const http = require('node:http');
const path = require('node:path');
const express = require('express');
const compression = require('compression');
const { getFontsBundleCss } = require('./fonts-bundle');
const { renderPage, PAGES, FTT_PAGE, SHORT_PATHS, NOT_FOUND } = require('./pages');
const { buildHomeSummary } = require('../engine/home-summary');
const { mountRadar } = require('../radar/routes');
const { mountAgent } = require('../agent/routes');
const { mountSkills } = require('../skills/routes');
const { mountDayTrader } = require('../daytrader/routes');
const { mountFtt } = require('../ftt');
const { mountLogin, readLogin } = require('./login');
const { cleanNote, NOTE_KINDS } = require('../engine/notes');
const {
  getOrderBlockCssBundle,
  getOrderBlockLightCss,
  getOrderBlockJsBundle,
} = require('../client/orderblock');

const PUBLIC_DIR = path.join(__dirname, 'public');
const CLIENT_SITE_DIR = path.resolve(__dirname, '../client/site');
const CLIENT_SETTINGS_DIR = path.resolve(__dirname, '../client/settings');
const NODE_MODULES_DIR = path.join(process.cwd(), 'node_modules');

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function isAllowedLocalHost(hostHeader, boundPort) {
  const raw = String(hostHeader || '').trim().toLowerCase();
  if (!raw) return false;
  if (boundPort) {
    if (raw === `localhost:${boundPort}` || raw === `127.0.0.1:${boundPort}` || raw === `[::1]:${boundPort}`) {
      return true;
    }
    if (Number(boundPort) === 80 && (raw === 'localhost' || raw === '127.0.0.1' || raw === '[::1]')) {
      return true;
    }
    return false;
  }
  return /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(raw);
}

/** The site's own https address when it runs on a server behind a web server that asks for a password (PUBLIC_URL). */
function publicOrigin(value = process.env.PUBLIC_URL) {
  if (!value) return null;
  const url = new URL(value);
  if (url.protocol !== 'https:') throw new Error('PUBLIC_URL must start with https://');
  return url.origin;
}

function createDashboardServer(appController) {
  const site = publicOrigin();
  const sseClients = new Set();

  function broadcast(event, data) {
    const msg = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const client of sseClients) {
      try {
        client.write(msg);
      } catch {
        sseClients.delete(client);
      }
    }
  }

  const app = express();
  app.disable('x-powered-by');
  app.set('etag', 'strong');

  const server = http.createServer(app);

  // Reject DNS-rebinding requests: the Host header must be localhost:<port>, 127.0.0.1:<port> or the site's own address
  app.use((req, res, next) => {
    const boundPort = server.address()?.port;
    if (!isAllowedLocalHost(req.headers.host, boundPort) && !(site && `https://${req.headers.host}` === site)) {
      return res.status(403).json({ error: 'Forbidden: invalid Host header' });
    }
    return next();
  });

  // Another website open in the same browser must not be able to change anything here, or frame a page
  app.use((req, res, next) => {
    res.set({ 'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'SAMEORIGIN', 'Referrer-Policy': 'same-origin' });
    const origin = req.headers.origin;
    if (!['GET', 'HEAD', 'OPTIONS'].includes(req.method) && origin && origin !== `http://${req.headers.host}` && origin !== site) {
      return res.status(403).json({ error: 'Forbidden: request from another site' });
    }
    return next();
  });

  // On a server every page and every request below needs the site's login
  const login = readLogin(path.join(path.dirname(appController.livePathsDir), 'site-login.json'));
  if (site && !login) throw new Error('PUBLIC_URL is set but the site has no password. Run: npm run set-password');
  mountLogin(app, login, { secure: Boolean(site) });

  // Gzip / Deflate compression for all HTML, CSS, JS, fonts, and API JSON (skip SSE stream)
  app.use(
    compression({
      threshold: 512,
      filter: (req, res) => {
        if (req.path === '/api/events') return false;
        return compression.filter(req, res);
      },
    })
  );

  app.use(express.json({ limit: '1mb' }));

  // Handle malformed JSON payloads cleanly
  app.use((err, _req, res, next) => {
    if (err instanceof SyntaxError && err.status === 400 && 'body' in err) {
      return res.status(400).json({ error: 'Invalid JSON body' });
    }
    return next(err);
  });

  // Helper to wrap async handlers cleanly
  const asyncHandler = fn => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

  // SSE endpoint (real-time push)
  app.get('/api/events', (req, res) => {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
    });
    res.write(`event: state\ndata: ${JSON.stringify(appController.getPublicState())}\n\n`);
    sseClients.add(res);
    req.on('close', () => sseClients.delete(res));
  });

  // Full dashboard state
  app.get('/api/state', (_req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json(appController.getPublicState());
  });

  // 5-Stage Visual Funnel Live Snapshot (/api/ob/live/snapshot)
  app.get(
    ['/api/ob/live/snapshot', '/api/ob/sample/snapshot'],
    asyncHandler(async (req, res) => {
      const sector = String(req.query.sector || 'ALL');
      const side = String(req.query.side || 'ALL');
      const sort = String(req.query.sort || 'MAX_GAINS');
      const snap = await appController.getOrderBlockFunnelSnapshot({ sector, side, sort });
      res.set('Cache-Control', 'private, no-cache');
      res.json(snap);
    })
  );

  // Home page: market depth, top setups and sectors
  app.get(
    '/api/home',
    asyncHandler(async (_req, res) => {
      const snap = await appController.getOrderBlockFunnelSnapshot({ sector: 'ALL', side: 'ALL', sort: 'MAX_GAINS' });
      const broker = appController.getBrokerClient().getStatus();
      res.set('Cache-Control', 'no-store');
      res.json({
        ...buildHomeSummary(snap, sym => appController.radar.results.get(sym)?.score),
        broker: { connected: broker.connected, name: broker.user?.userName || '', lastTickAt: broker.lastTickAt, error: broker.lastError },
        tape: appController.tapeProgress(),
        posts: appController.store.listNotes('setup', 3),
      });
    })
  );

  // Setup posts and feedback: stored in the local database only
  const rowId = req => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id < 1) throw Object.assign(new Error('Not found'), { status: 404 });
    return id;
  };
  const found = (res, ok) => (ok ? res.json({ ok: true }) : res.status(404).json({ error: 'Not found' }));
  app.get('/api/notes', (req, res) => {
    const kind = String(req.query.kind || '');
    if (!NOTE_KINDS.has(kind)) return res.status(400).json({ error: 'Unknown note type' });
    res.set('Cache-Control', 'no-store');
    return res.json({ notes: appController.store.listNotes(kind) });
  });
  app.post('/api/notes', (req, res) => {
    res.status(201).json({ ok: true, id: appController.store.addNote(cleanNote(req.body)) });
  });
  app.delete('/api/notes/:id', (req, res) => found(res, appController.store.deleteNote(rowId(req))));

  mountRadar(app, appController.radar);
  mountAgent(app, appController.agent);
  mountSkills(app, appController.agent);
  mountDayTrader(app, appController.dayTrader);
  mountFtt(app, appController.ftt);

  // Stock detail (candles + OBs + depth + profile)
  app.get(
    '/api/stock/:symbol',
    asyncHandler(async (req, res) => {
      const symbol = decodeURIComponent(req.params.symbol).toUpperCase();
      const detail = await appController.getStockDetail(symbol);
      if (!detail) {
        return res.status(404).json({ error: `Stock ${symbol} not found in current snapshot` });
      }
      res.set('Cache-Control', 'no-store');
      res.json(detail);
    })
  );

  // Trigger immediate poll or demo replay
  app.post(
    '/api/poll',
    asyncHandler(async (req, res) => {
      const body = req.body || {};
      const result = await appController.runPollCycle({
        forceDemo: Boolean(body.demo),
        manual: true,
      });
      res.json({ ok: true, ...result, state: appController.getPublicState() });
    })
  );

  // Update settings
  app.post('/api/settings', (req, res) => {
    try {
      const updated = appController.updateConfig(req.body || {});
      res.json({ ok: true, config: updated });
    } catch (err) {
      const status = Number.isInteger(err?.status) && err.status >= 400 ? err.status : 500;
      res.status(status).json({ ok: false, error: err?.message || 'Failed to save settings' });
    }
  });

  // Older brokers: only for a service created without zerodhaOnly (the app itself always sets it)
  if (!appController.zerodhaOnly) {
    // Upstox OAuth2 & Real-time Feed Endpoints
    app.get('/api/upstox/status', (_req, res) => {
      res.set('Cache-Control', 'no-store');
      res.json({ ok: true, status: appController.getUpstoxStatus() });
    });

    app.post('/api/upstox/config', (req, res) => {
      const body = req.body || {};
      const out = appController.updateUpstoxConfig(body);
      res.json(out);
    });

    app.post(
      '/api/upstox/token',
      asyncHandler(async (req, res) => {
        try {
          const token = req.body?.token ?? req.body?.accessToken ?? '';
          const out = await appController.saveUpstoxAccessToken(token);
          res.json(out);
        } catch (err) {
          const status = Number.isInteger(err?.status) && err.status >= 400 ? err.status : 400;
          res.status(status).json({ ok: false, error: err?.message || 'Failed to save Upstox token' });
        }
      })
    );

    app.get('/api/upstox/login', (_req, res) => {
      try {
        const url = appController.upstox.getAuthUrl();
        res.redirect(302, url);
      } catch (err) {
        res.status(400).json({ error: err.message });
      }
    });

    app.get(
      '/api/upstox/callback',
      asyncHandler(async (req, res) => {
        const { code, error, error_description: errorDesc } = req.query;
        if (error) {
          return res
            .status(400)
            .send(
              `<!doctype html><body style="background:#04060A;color:#EEF3FA;font-family:sans-serif;padding:40px">` +
                `<h2 style="color:#FF3B5C">Upstox Authorization Failed</h2>` +
                `<p>${escapeHtml(errorDesc || error)}</p>` +
                `<a href="/" style="color:#19E58C">Return to Terminal</a></body>`
            );
        }
        if (!code) {
          return res.status(400).send('Missing Upstox authorization code.');
        }
        const { profile } = await appController.completeUpstoxOAuth(String(code));
        res.send(
          `<!doctype html><body style="background:#04060A;color:#EEF3FA;font-family:-apple-system,sans-serif;padding:40px">` +
            `<h2 style="color:#19E58C">Upstox Real-Time Feed Connected</h2>` +
            `<p>Signed in as <strong>${escapeHtml(profile.user_name || profile.user_id || 'Upstox User')}</strong>.</p>` +
            `<p>Live quotes &amp; WebSocket V3 feed are now active on your local terminal.</p>` +
            `<div style="margin-top:20px;display:flex;gap:12px">` +
              `<a href="/app/orderblock" style="padding:10px 16px;background:#19E58C;color:#04060A;font-weight:700;border-radius:8px;text-decoration:none">Open Order Block Terminal</a>` +
            `</div>` +
            `<script>setTimeout(function(){ window.location.href = '/app/orderblock'; }, 1600);</script>` +
          `</body>`
        );
      })
    );

    app.post('/api/upstox/disconnect', (_req, res) => {
      const status = appController.disconnectUpstox();
      res.json({ ok: true, status });
    });

    // Market Data Provider Switch & Zerodha Kite MCP Endpoints
    app.post('/api/provider', (req, res) => {
      const provider = req.body?.provider ?? req.body?.marketProvider ?? 'upstox';
      // from the Settings page, only switch to a broker that is connected: switching to one that
      // is not would cut off market data, and the choice is saved to .env for the next start
      const out = appController.setMarketProvider(provider, { requireConnected: true });
      res.status(out.ok === false ? 400 : 200).json(out);
    });
  }

  // Zerodha Kite MCP endpoints
  app.get('/api/zerodha/status', (_req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json({
      ok: true,
      marketProvider: appController.marketProvider,
      status: appController.getZerodhaMcpStatus(),
      problem: appController.brokerProblem(),
    });
  });

  app.post('/api/zerodha/config', (req, res) => {
    const body = req.body || {};
    if ('mcpCommand' in body || 'mcpArgs' in body) {
      return res.status(400).json({
        ok: false,
        error: 'mcpCommand and mcpArgs can only be configured via environment variables (.env)',
      });
    }
    let cleanMcpUrl;
    if (body.mcpUrl !== undefined && String(body.mcpUrl).trim()) {
      const rawUrl = String(body.mcpUrl).trim();
      if (/[\r\n\0\u2028\u2029]/.test(rawUrl)) {
        return res.status(400).json({ ok: false, error: 'ZERODHA_MCP_URL must be a single line' });
      }
      try {
        const parsed = new URL(rawUrl);
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
          return res.status(400).json({ ok: false, error: 'mcpUrl must use http: or https:' });
        }
        cleanMcpUrl = parsed.href;
      } catch {
        return res.status(400).json({ ok: false, error: 'Invalid mcpUrl' });
      }
    }
    const allowedTransport =
      body.mcpTransport !== undefined ? String(body.mcpTransport).trim().toLowerCase() : undefined;
    if (allowedTransport !== undefined && !['auto', 'http', 'sse'].includes(allowedTransport)) {
      return res.status(400).json({ ok: false, error: 'mcpTransport must be auto, http, or sse' });
    }
    try {
      const out = appController.updateZerodhaMcpConfig({
        mcpUrl: cleanMcpUrl,
        mcpTransport: allowedTransport,
        apiKey: body.apiKey,
        apiSecret: body.apiSecret,
        accessToken: body.accessToken,
        pollIntervalMs: body.pollIntervalMs,
        activate: body.activate,
      });
      return res.json(out);
    } catch (err) {
      const status = Number.isInteger(err?.status) && err.status >= 400 ? err.status : 400;
      return res.status(status).json({ ok: false, error: err?.message || 'Invalid Zerodha MCP config' });
    }
  });

  app.post(
    '/api/zerodha/login',
    asyncHandler(async (req, res) => {
      try {
        const host = req.get?.('host');
        const proto = req.protocol || 'http';
        const base = site && `https://${host}` === site ? site : host && `${proto}://${host}`;
        const redirectUri = base ? `${base}/api/zerodha/callback` : undefined;
        const out = await appController.initiateZerodhaMcpLogin(redirectUri);
        res.json(out);
      } catch (err) {
        const status = Number.isInteger(err?.status) && err.status >= 400 ? err.status : 400;
        res.status(status).json({
          ok: false,
          error: err?.message || 'Failed to initiate Zerodha MCP login',
          loginUrl: err?.loginUrl || undefined,
        });
      }
    })
  );

  app.get(
    '/api/zerodha/callback',
    asyncHandler(async (req, res) => {
      const { code, state, error, error_description: errorDesc } = req.query;
      const failed = why =>
        res
          .status(400)
          .send(
            `<!doctype html><body style="background:#04060A;color:#EEF3FA;font-family:sans-serif;padding:40px">` +
              `<h2 style="color:#FF3B5C">Zerodha Kite MCP Authorization Failed</h2>` +
              `<p>${escapeHtml(why)}</p>` +
              `<a href="/app/settings" style="color:#19E58C">Return to Settings</a></body>`
          );
      if (error) return failed(String(errorDesc || error));
      if (!code) return failed('Zerodha did not send a login code. Start the login again from Settings.');
      let profile;
      try {
        ({ profile } = await appController.completeZerodhaMcpOAuth(String(code), state ? String(state) : ''));
      } catch (err) {
        return failed(err.message || 'The login could not be completed. Try again from Settings.');
      }
      const { kite, blocked } = appController.agent;
      if (kite.configured && !kite.connected && !blocked) return res.redirect(302, kite.start()); // the second login of the day, right away
      const who = escapeHtml(profile?.user_name || profile?.user_id || 'Zerodha User');
      res.send(
        `<!doctype html><body style="background:#04060A;color:#EEF3FA;font-family:-apple-system,sans-serif;padding:40px">` +
          `<h2 style="color:#19E58C">Zerodha connected</h2>` +
          `<p>Signed in as <strong>${who}</strong>.</p>` +
          `<p>Live prices, candles and open interest are loading now.</p>` +
          `<div style="margin-top:20px;display:flex;gap:12px">` +
            `<a href="/" style="padding:10px 16px;background:#19E58C;color:#04060A;font-weight:700;border-radius:8px;text-decoration:none">Open Home</a>` +
            `<a href="/app/settings" style="padding:10px 16px;border:1px solid #2A3444;color:#EEF3FA;border-radius:8px;text-decoration:none">Back to Settings</a>` +
          `</div>` +
          `<script>setTimeout(function(){ window.location.href = '/'; }, 1600);</script>` +
        `</body>`
      );
    })
  );

  // the way back from the developer login (Kite Connect)
  app.get(
    ['/api/kite/callback', '/zerodha/callback'], // the second is the address developer apps made for the old bot return to
    asyncHandler(async (req, res) => {
      const one = v => (typeof v === 'string' ? v : undefined);
      let text = 'done';
      try {
        await appController.agent.finishKite({ request_token: one(req.query.request_token), state: one(req.query.state) });
      } catch (err) {
        text = err.message || 'The login could not be completed. Try again.';
      }
      res.set('Cache-Control', 'no-store').redirect(303, `/app/settings?kite=${encodeURIComponent(text.slice(0, 300))}#kiteSection`);
    })
  );

  app.post(
    '/api/zerodha/token',
    asyncHandler(async (req, res) => {
      try {
        const token = req.body?.token ?? req.body?.accessToken ?? '';
        const activate = req.body?.activate !== undefined ? Boolean(req.body.activate) : true;
        const out = await appController.verifyAndSaveZerodhaMcpSession(token, { activate });
        res.json(out);
      } catch (err) {
        const status = Number.isInteger(err?.status) && err.status >= 400 ? err.status : 400;
        res.status(status).json({
          ok: false,
          error: err?.message || 'Failed to verify Zerodha MCP session',
          loginUrl: err?.loginUrl || undefined,
        });
      }
    })
  );

  app.post('/api/zerodha/disconnect', (_req, res) => {
    const status = appController.disconnectZerodhaMcp();
    res.json({ ok: true, status });
  });

  // Local npm-installed vendor assets (immutable aggressive caching)
  const vendorCacheOpts = { maxAge: '365d', immutable: true };
  app.get('/vendor/fonts.css', (_req, res) => {
    res.set('Content-Type', 'text/css; charset=utf-8');
    res.set('Cache-Control', 'public, max-age=31536000, immutable');
    res.send(getFontsBundleCss());
  });
  app.use('/vendor/fonts', express.static(path.join(NODE_MODULES_DIR, '@fontsource'), vendorCacheOpts));
  app.get('/vendor/gsap.min.js', (_req, res) => {
    res.sendFile(path.join(NODE_MODULES_DIR, 'gsap/dist/gsap.min.js'), vendorCacheOpts);
  });

  app.get('/vendor/lightweight-charts.js', (_req, res) => {
    res.sendFile(path.join(NODE_MODULES_DIR, 'lightweight-charts/dist/lightweight-charts.standalone.production.js'), vendorCacheOpts);
  });

  // Modular OrderBlock & Settings client bundles (ETag revalidated)
  app.get('/static/ob/orderblock.css', (_req, res) => {
    res.set('Content-Type', 'text/css; charset=utf-8');
    res.set('Cache-Control', 'public, max-age=0, must-revalidate');
    res.send(getOrderBlockCssBundle());
  });
  app.get('/static/ob/orderblock-light.css', (_req, res) => {
    res.set('Content-Type', 'text/css; charset=utf-8');
    res.set('Cache-Control', 'public, max-age=0, must-revalidate');
    res.send(getOrderBlockLightCss());
  });
  app.get('/static/ob/orderblock.js', (_req, res) => {
    res.set('Content-Type', 'application/javascript; charset=utf-8');
    res.set('Cache-Control', 'public, max-age=0, must-revalidate');
    res.send(getOrderBlockJsBundle());
  });
  app.get('/static/settings/settings.css', (_req, res) => {
    res.sendFile(path.join(CLIENT_SETTINGS_DIR, 'settings.css'));
  });
  app.get(['/settings.js', '/static/settings/settings-controller.js'], (_req, res) => {
    res.sendFile(path.join(CLIENT_SETTINGS_DIR, 'settings-controller.js'));
  });
  app.get('/static/settings/alerts-controller.js', (_req, res) => {
    res.sendFile(path.join(CLIENT_SETTINGS_DIR, 'alerts-controller.js'));
  });
  app.get('/static/settings/login-controller.js', (_req, res) => {
    res.sendFile(path.join(CLIENT_SETTINGS_DIR, 'login-controller.js'));
  });
  app.get('/static/settings/claude-controller.js', (_req, res) => {
    res.sendFile(path.join(CLIENT_SETTINGS_DIR, 'claude-controller.js'));
  });
  app.get('/market-hours.js', (_req, res) => {
    res.sendFile(path.resolve(__dirname, '../market/hours.js'));
  });

  // Site pages (Home, Learning, Community, Feedback) share one shell
  app.use('/static/site', express.static(CLIENT_SITE_DIR, { maxAge: 0 }));
  app.get('/FTT', (_req, res) => res.type('html').set('Cache-Control', 'no-cache').send(FTT_PAGE));
  for (const page of PAGES) {
    app.get(page.paths, (_req, res) => res.type('html').set('Cache-Control', 'no-cache').send(renderPage(page)));
  }

  for (const [from, to] of Object.entries(SHORT_PATHS)) {
    app.get(from, (req, res) => res.redirect(302, to + (req.originalUrl.match(/\?.*$/)?.[0] || '')));
  }

  // The terminal itself: /app/orderblock shows it in a frame, under the site's own bar and menu
  app.get('/app/orderblock/terminal', (_req, res) => {
    res.sendFile(path.join(PUBLIC_DIR, 'orderblock.html'));
  });
  app.get(['/settings', '/app/settings'], (_req, res) => {
    res.sendFile(path.join(PUBLIC_DIR, 'settings.html'));
  });

  // Static assets from src/server/public
  app.use(
    express.static(PUBLIC_DIR, {
      etag: true,
      maxAge: 0,
    })
  );

  // 404 fallback
  app.use((req, res) => {
    res.status(404);
    // a person opening a wrong address gets a page with the menu; scripts get JSON
    if (req.method === 'GET' && !/^\/(api|static|vendor)\//.test(req.path) && /text\/html/.test(req.get('accept') || '')) {
      return res.type('html').send(renderPage(NOT_FOUND));
    }
    res.json({ error: 'Not found' });
  });

  // Central error handler
  app.use((err, _req, res, _next) => {
    res.status(err.status || 500).json({ error: err.message || 'Internal Server Error' });
  });

  return { server, broadcast };
}

module.exports = { createDashboardServer };
