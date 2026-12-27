'use strict';

const fs = require('node:fs');
const path = require('node:path');

/** The radar's data for the Board, MCX, Charts, X-Ray, Paper and Settings pages, under /api/radar. */
function mountRadar(app, radar) {
  const wrap = fn => async (req, res, next) => {
    try {
      const out = await fn(req);
      res.set('Cache-Control', 'no-store');
      if (out === null) res.status(404).json({ error: 'Not found' });
      else res.json(out);
    } catch (err) {
      next(err);
    }
  };
  const id = req => (/^\d{1,12}$/.test(req.params.id) ? Number(req.params.id) : 0);
  app.get('/api/radar/status', wrap(() => radar.status()));
  app.get('/api/radar/board', wrap(() => radar.board()));
  app.get('/api/radar/mcx', wrap(() => radar.mcx()));
  app.get('/api/radar/xray', wrap(() => radar.xray()));
  app.get('/api/radar/symbols', wrap(() => radar.symbols()));
  app.get('/api/radar/chart/:symbol', wrap(req => radar.chart(req.params.symbol, req.query)));
  app.get('/api/radar/options/:symbol', wrap(req => radar.options(req.params.symbol, String(req.query.expiry || ''))));
  app.get('/api/radar/paper', wrap(() => radar.paperSummary()));
  app.post('/api/radar/paper', wrap(async req => ({ ok: true, id: await radar.openPaper(req.body) })));
  app.post('/api/radar/paper/:id/close', wrap(req => radar.closePaper(id(req))));
  app.delete('/api/radar/paper/:id', wrap(req => (radar.paper.remove(id(req)) ? { ok: true } : null)));
  app.get('/api/radar/alerts', wrap(req => ({ items: radar.alerts.since(Number(req.query.since) || 0).slice(-60), last_id: radar.alerts.nextId - 1 })));
  app.post('/api/radar/alerts/test', wrap(async () => {
    const a = radar.alerts.add('TEST', 'test', 'Test alert', 'Alerts are working.', 1, true);
    return { ok: true, id: a.id };
  }));
  app.get('/api/radar/settings', wrap(() => radar.publicSettings()));
  app.post('/api/radar/settings', wrap(req => radar.updateSettings(req.body)));
  app.get('/api/radar/backtest', wrap(() => {
    try {
      return { ok: true, ...JSON.parse(fs.readFileSync(path.join(radar.dir, 'radar-backtest.json'), 'utf8')) };
    } catch {
      return { ok: false };
    }
  }));
}

module.exports = { mountRadar };
