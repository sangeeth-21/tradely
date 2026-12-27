'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Skills, parse } = require('../src/skills');
const { TredyeFlowService } = require('../src/service/flow-service');
const { createDashboardServer } = require('../src/server/server');

function rig(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ob-skills-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const put = (rel, text) => {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), text);
  };
  return { dir, put, skills: new Skills({ project: path.join(dir, 'app'), claudeDir: path.join(dir, 'claude') }) };
}
const md = (name, description = 'Does a thing') => `---\nname: ${name}\ndescription: ${description}\n---\nBody of ${name}\n`;

test('SKILL.md: one-line, folded and missing headers', () => {
  assert.deepEqual(parse('---\nname: a\ndescription: >-\n  First line\n  second line.\nargument-hint: "[x]"\n---\n\n# Hi\n'), { name: 'a', description: 'First line second line.', body: '# Hi' });
  assert.equal(parse(md('b', '"Quoted: yes"')).description, 'Quoted: yes');
  assert.deepEqual(parse('just text'), { name: '', description: '', body: 'just text' });
});

test('the list finds project, computer, account and plugin skills, but not the trash', t => {
  const { dir, put, skills } = rig(t);
  put('app/.claude/skills/trader-risk/SKILL.md', md('trader-risk'));
  put('claude/skills/mine/SKILL.md', md('mine'));
  put('claude/skills/synced/id/pdf/SKILL.md', md('pdf'));
  put('claude/skills/.trash/x/old/SKILL.md', md('old'));
  put('cache/tool/1.0/skills/deploy/SKILL.md', md('deploy'));
  put('claude/plugins/installed_plugins.json', JSON.stringify({ plugins: { 'tool@shop': [{ installPath: path.join(dir, 'cache/tool/1.0') }] } }));
  skills.install('nse-time-of-day');
  assert.deepEqual(skills.installed().map(s => [s.name, s.source, s.plugin, s.us]), [
    ['deploy', 'Plugin', 'tool', false], ['mine', 'Your computer', '', false], ['pdf', 'Claude account', '', false], ['trader-risk', 'This project', '', true],
  ]);
});

test('install and remove touch only this app’s own, unchanged files', t => {
  const { put, skills } = rig(t);
  const name = 'nse-time-of-day';
  assert.ok(skills.catalog().length >= 6 && skills.catalog().every(s => s.description && s.body && !s.installed));
  skills.install(name);
  skills.install(name);
  assert.equal(skills.catalog().find(s => s.name === name).installed, true);
  skills.remove(name);
  assert.equal(fs.existsSync(path.dirname(skills.file(name))), false);
  skills.install(name);
  put(`app/.claude/skills/${name}/SKILL.md`, md(name));
  assert.equal(skills.catalog().find(s => s.name === name).edited, true);
  assert.deepEqual(skills.texts([name]), [{ name, text: `Body of ${name}` }]);
  assert.throws(() => skills.remove(name), /changed/);
  for (const n of ['../../x', 'trader-risk', '']) assert.throws(() => skills.install(n), err => err.status === 404);
  assert.deepEqual(skills.texts(['../../x', 'nse-index-options']), [], 'unknown or not installed: nothing is sent');
});

test('Skills page: install, switch off, check with Claude, remove', async t => {
  const { dir, skills } = rig(t);
  const asked = [];
  const svc = new TredyeFlowService({
    zerodhaOnly: true, dbPath: path.join(dir, 'flow.db'), envPath: path.join(dir, 'none.env'),
    upstox: { tokenFile: path.join(dir, 'u.json'), instrumentsFile: path.join(dir, 'ui.json') },
    zerodhaMcp: { accessToken: '', mcpUrl: 'http://127.0.0.1:9/mcp', tokenFile: path.join(dir, 't.json'), instrumentsFile: path.join(dir, 'i.json') },
    agent: { skills, account: async () => ({ ok: true, plan: 'max' }), ask: async q => (asked.push(q), { output: { skills: ['nse-time-of-day'], entry_id: null, confidence: 0, reason: 'none', exit_ids: [], market_view: '' }, tokens: 1, ms: 1 }) },
  });
  const { server } = createDashboardServer(svc);
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  t.after(() => { server.close(); svc.stop(); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = (url, body = {}, headers = {}) => fetch(base + url, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });
  const { agent } = svc;
  const decide = async () => { await agent.consult('ENTRY', agent.riskState()); return asked.at(-1); };

  assert.equal((await fetch(`${base}/app/skills`)).status, 200);
  const plain = (await decide()).system;
  assert.doesNotMatch(plain, /<skill/);
  const one = '/api/skills/nse-time-of-day';
  assert.equal((await post(`${one}/use`, { on: true })).status, 400, 'not installed yet');
  assert.equal((await post(`${one}/install`, {}, { Origin: 'https://evil.example' })).status, 403);
  let d = await (await post(`${one}/install`)).json();
  assert.deepEqual(d.trading.filter(s => s.used).map(s => s.name), ['nse-time-of-day']);

  const q = await decide();
  assert.ok(q.system.startsWith(plain), 'the rules stay first and unchanged');
  assert.match(q.system, /<skill name="nse-time-of-day">/);
  assert.deepEqual(JSON.parse(agent.store.all('SELECT input FROM agent_decisions ORDER BY id DESC LIMIT 1')[0].input).skills_in_use, ['nse-time-of-day']);
  assert.deepEqual(await (await post('/api/skills/check')).json(), { sent: ['nse-time-of-day'], missing: [], ms: 1 });

  d = await (await post(`${one}/use`, { on: false })).json();
  assert.equal(d.trading.some(s => s.used), false);
  assert.equal((await decide()).system, plain);
  d = await (await post(`${one}/remove`)).json();
  assert.equal(d.trading.some(s => s.installed), false);
  assert.equal((await post('/api/skills/trader-risk/install')).status, 404);
});
