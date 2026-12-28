'use strict';

/** The AI Trader page's data and buttons, under /api/agent. */
function mountAgent(app, agent) {
  const wrap = fn => async (req, res, next) => {
    try {
      const out = await fn(req);
      res.set('Cache-Control', 'no-store').json(out);
    } catch (err) {
      next(err);
    }
  };
  app.get('/api/agent/status', wrap(() => agent.status()));
  app.get('/api/agent/next', wrap(() => agent.nextBuys()));
  app.get('/api/agent/offers', wrap(() => agent.offers()));
  app.get('/api/agent/history', wrap(() => ({ trades: agent.history() })));
  app.get('/api/agent/log', wrap(() => agent.log()));
  app.get('/api/agent/backtest', wrap(() => agent.backtest()));
  app.get('/api/agent/chat', wrap(() => ({ messages: agent.chat.messages(), busy: Boolean(agent.chat.busy) })));
  app.post('/api/agent/chat', wrap(req => agent.chat.send(req.body?.text)));
  app.post('/api/agent/chat/apply', wrap(req => agent.chat.apply(req.body?.id)));
  app.get('/api/agent/history.csv', (_req, res) => {
    const cols = ['id', 'day', 'label', 'kind', 'strategy', 'side', 'qty', 'entry', 'exit', 'stop', 'target', 'exit_reason', 'gross', 'charges', 'net', 'opened_at', 'closed_at', 'confidence', 'why'];
    // a leading = + - @ in text would run as a formula in a spreadsheet
    const cell = v => (typeof v === 'number' ? v : `"${String(v ?? '').replace(/^([=+\-@])/, "'$1").replace(/"/g, '""')}"`);
    const rows = agent.history().map(t => ({ ...t, side: t.dir > 0 ? 'BUY' : 'SELL', opened_at: new Date(t.opened_at).toISOString(), closed_at: new Date(t.closed_at).toISOString() }));
    res.set({ 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': 'attachment; filename="trades.csv"' });
    res.send([cols.join(','), ...rows.map(r => cols.map(c => cell(r[c])).join(','))].join('\r\n'));
  });
  app.post('/api/agent/enabled', wrap(req => agent.setEnabled(req.body?.on === true, req.body?.real === true)));
  app.post('/api/agent/allow-orders', wrap(() => agent.askPermission()));
  app.post('/api/kite/keys', wrap(req => agent.saveKite(req.body)));
  app.post('/api/kite/login', wrap(() => ({ url: agent.kite.start() })));
  app.post('/api/kite/test-order', wrap(() => agent.testOrder()));
  app.post('/api/agent/stop', wrap(req => agent.setKilled(req.body?.on === true)));
  app.post('/api/agent/close', wrap(async () => ({ closed: await agent.closeAll() })));
  app.post('/api/agent/buy', wrap(req => agent.buyOne(req.body?.symbol)));
  app.post('/api/agent/sell', wrap(req => agent.sellOne(req.body?.id)));
  app.post('/api/agent/settings', wrap(req => agent.updateSettings(req.body)));
  app.post('/api/agent/claude-key', wrap(req => agent.setClaudeKey(req.body?.key)));
  app.post('/api/agent/claude-login', wrap(() => agent.claudeLogin.start()));
  app.post('/api/agent/claude-login/code', wrap(req => agent.finishClaudeLogin(req.body?.code)));
  app.post('/api/agent/test-claude', wrap(() => agent.testClaude()));
}

module.exports = { mountAgent };
