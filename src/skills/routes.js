'use strict';

/** The Skills page's data and buttons, under /api/skills. */
function mountSkills(app, agent) {
  const { skills } = agent;
  const wrap = fn => async (req, res, next) => {
    try {
      const out = await fn(req);
      res.set('Cache-Control', 'no-store').json(out);
    } catch (err) {
      next(err);
    }
  };
  const list = () => ({
    claude: agent.claudeAccount || null,
    trader: { enabled: agent.settings.enabled },
    trading: skills.catalog().map(s => ({ ...s, used: s.installed && agent.settings.skills.includes(s.name) })),
    installed: skills.installed(),
  });
  const act = fn => wrap(async req => {
    await fn(String(req.params.name), req.body || {});
    return list();
  });
  app.get('/api/skills', wrap(list));
  app.post('/api/skills/check', wrap(() => agent.checkSkills()));
  app.post('/api/skills/:name/install', act(name => {
    skills.install(name);
    agent.useSkill(name, true);
  }));
  app.post('/api/skills/:name/remove', act(name => {
    skills.remove(name);
    agent.useSkill(name, false);
  }));
  app.post('/api/skills/:name/use', act((name, body) => agent.useSkill(name, body.on === true)));
}

module.exports = { mountSkills };
