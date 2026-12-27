'use strict';

/** The Day Trader page's data, under /api/day. */
function mountDayTrader(app, day) {
  const wrap = fn => async (req, res, next) => {
    try {
      const out = await fn(req);
      res.set('Cache-Control', 'no-store');
      res.json(out);
    } catch (err) {
      next(err);
    }
  };
  const sym = req => String(req.params.symbol).toUpperCase();
  app.get('/api/day/scan', wrap(() => day.scan()));
  app.get('/api/day/stock/:symbol', wrap(req => day.stock(sym(req), { stop: req.query.stop === 'far' ? 'far' : 'mid', r: [1, 2, 3].includes(Number(req.query.r)) ? Number(req.query.r) : 2 })));
  app.get('/api/day/news/:symbol', wrap(req => day.headlines(sym(req))));
}

module.exports = { mountDayTrader };
