'use strict';

/**
 * Claude skills: which ones are on this computer, and the NSE trading skills this app can install.
 * A skill is a folder with a SKILL.md. Installing copies one from ./catalog into the project's .claude/skills, where
 * Claude Code finds it. The AI Trader's Claude has no tools or files, so it gets the text of the chosen skills instead.
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const CATALOG = path.join(__dirname, 'catalog');
const MAX_TEXT = 6000; // characters of one skill sent to the trader
const US_PACK = /^trader-(alerts|analyst|broker|budget|entry|exit|news|pelosi|risk|scanner|timemachine)$/; // day-trader-skill
const bad = (msg, status = 400) => Object.assign(new Error(msg), { status });

const read = file => {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return null;
  }
};

/** The name, description and instructions of a SKILL.md. The description may run over several indented lines. */
function parse(text) {
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(text || '');
  if (!m) return { name: '', description: '', body: String(text || '').trim() };
  const field = key => {
    const f = new RegExp(`^${key}:[ \\t]*(.*(?:\\r?\\n[ \\t]+.*)*)`, 'm').exec(m[1]);
    return f ? f[1].replace(/^[>|][+-]?\s*/, '').replace(/\s+/g, ' ').trim().replace(/^(["'])(.*)\1$/, '$2') : '';
  };
  return { name: field('name'), description: field('description'), body: m[2].trim() };
}

/** Every SKILL.md below a folder. Hidden folders (Claude's trash) are left out. */
function find(dir, depth = 5) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  if (entries.some(e => e.name === 'SKILL.md')) return [path.join(dir, 'SKILL.md')];
  if (!depth) return [];
  return entries.filter(e => (e.isDirectory() || e.isSymbolicLink()) && !e.name.startsWith('.') && e.name !== 'node_modules').flatMap(e => find(path.join(dir, e.name), depth - 1));
}

class Skills {
  constructor({ project = path.resolve(__dirname, '../..'), claudeDir = process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude') } = {}) {
    this.dir = path.join(project, '.claude', 'skills');
    this.claudeDir = claudeDir;
    this.names = fs.readdirSync(CATALOG).filter(n => fs.existsSync(path.join(CATALOG, n, 'SKILL.md'))).sort();
  }

  original(name) {
    if (!this.names.includes(name)) throw bad('That skill is not in the list', 404);
    return read(path.join(CATALOG, name, 'SKILL.md'));
  }

  file(name) {
    return path.join(this.dir, name, 'SKILL.md');
  }

  catalog() {
    return this.names.map(name => {
      const original = this.original(name);
      const mine = read(this.file(name));
      const { description, body } = parse(mine || original);
      return { name, description, body, installed: mine !== null, edited: mine !== null && mine !== original };
    });
  }

  install(name) {
    const text = this.original(name);
    if (read(this.file(name)) !== null) return;
    const dir = path.dirname(this.file(name));
    if (fs.existsSync(dir)) throw bad(`There is already a folder called ${name} in .claude/skills. Rename it first.`, 409);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(this.file(name), text, { flag: 'wx' });
  }

  /** Deletes only what install() wrote: a changed skill, or a folder with more in it, is the user's to delete. */
  remove(name) {
    const text = this.original(name);
    const mine = read(this.file(name));
    if (mine === null) return;
    const dir = path.dirname(this.file(name));
    if (mine !== text || fs.lstatSync(dir).isSymbolicLink() || fs.readdirSync(dir).length > 1) throw bad(`You have changed ${name}, so it was not deleted. Switch it off here, or delete the folder .claude/skills/${name} yourself.`, 409);
    fs.unlinkSync(this.file(name));
    fs.rmdirSync(dir);
  }

  /** The chosen skills that are installed, as text for the AI Trader. */
  texts(names = []) {
    return names.filter(n => this.names.includes(n)).map(name => ({ name, text: parse(read(this.file(name)) || '').body.slice(0, MAX_TEXT) })).filter(s => s.text);
  }

  /** Every skill Claude Code can find from this project, apart from this app's own. */
  installed() {
    let plugins = [];
    try {
      plugins = Object.entries(JSON.parse(read(path.join(this.claudeDir, 'plugins', 'installed_plugins.json'))).plugins || {}).flatMap(([id, list]) => list.map(p => ['Plugin', id.split('@')[0], p.installPath]));
    } catch {
      // no plugins
    }
    const seen = new Set();
    return [['This project', '', this.dir], ['Your computer', '', path.join(this.claudeDir, 'skills')], ...plugins, ['Plugin', '', path.join(this.claudeDir, 'plugins', 'synced')]]
      .flatMap(([source, plugin, dir]) => find(dir).map(file => {
        const { name, description } = parse(read(file));
        const id = name || path.basename(path.dirname(file));
        const synced = path.relative(this.claudeDir, file).split(path.sep).includes('synced');
        return { name: id, description, source: synced ? 'Claude account' : source, plugin, us: US_PACK.test(id) };
      }))
      .filter(s => !this.names.includes(s.name) && !seen.has(s.name) && seen.add(s.name))
      .sort((a, b) => a.name.localeCompare(b.name));
  }
}

module.exports = { Skills, parse };
