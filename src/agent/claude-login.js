'use strict';

/**
 * Signs this computer's Claude Code in from the Settings page, with Claude Code's own login command: it gives an
 * address to open, the user approves there, and pastes back the code Claude shows. The code goes straight to
 * Claude Code; this app never stores it or sees the login. An existing login stays until a new one succeeds.
 */
const { spawn } = require('node:child_process');
const os = require('node:os');
const { binary, cleanEnv } = require('./claude');

const URL_WAIT = 20000;
const CODE_WAIT = 45000;
const GIVE_UP = 10 * 60000;
const bad = (msg, status = 400) => Object.assign(new Error(msg), { status });

class ClaudeLogin {
  constructor({ command = () => (binary() ? [binary(), ['auth', 'login', '--claudeai']] : null) } = {}) {
    this.command = command;
    this.job = null;
  }

  cancel() {
    this.job?.child.kill('SIGKILL');
    this.job = null;
  }

  /** Returns the address to open. Starting again replaces an unfinished sign-in. */
  async start() {
    const cmd = this.command();
    if (!cmd) throw bad('Claude Code is not installed on this computer. Install it first, or save an API key.');
    this.cancel();
    const child = spawn(cmd[0], cmd[1], { env: cleanEnv(), cwd: os.tmpdir(), stdio: ['pipe', 'pipe', 'pipe'] });
    const job = { child, out: '', err: '' };
    this.job = job;
    child.stdin.on('error', () => {});
    job.done = new Promise(resolve => {
      child.on('error', () => resolve(-1));
      child.on('close', code => resolve(code));
    });
    const timer = setTimeout(() => child.kill('SIGKILL'), GIVE_UP);
    job.done.then(() => clearTimeout(timer));
    const url = await new Promise((resolve, reject) => {
      const late = setTimeout(() => reject(bad('Claude Code did not give a sign-in address. Try again.', 502)), URL_WAIT);
      child.stderr.on('data', d => (job.err = (job.err + d).slice(-2000)));
      child.stdout.on('data', d => {
        job.out = (job.out + d).slice(-8000);
        const m = /(https:\/\/\S+)\s/.exec(job.out);
        if (m) {
          clearTimeout(late);
          resolve(m[1]);
        }
      });
      job.done.then(() => {
        clearTimeout(late);
        reject(bad(this.reason(job), 502));
      });
    }).catch(err => {
      if (this.job === job) this.cancel();
      throw err;
    });
    const { protocol, hostname } = new URL(url);
    if (protocol !== 'https:' || !/(^|\.)(claude\.ai|claude\.com|anthropic\.com)$/.test(hostname)) {
      this.cancel();
      throw bad('Claude Code gave an unexpected sign-in address, so it was not used.', 502);
    }
    return { url };
  }

  /** Hands the pasted code to Claude Code and waits for its answer. */
  async finish(value) {
    const code = String(value ?? '').trim();
    if (!/^[\w#~.+/=-]{8,1000}$/.test(code)) throw bad('That does not look like the code from Claude. Copy all of it and paste it here.');
    const { job } = this;
    if (!job) throw bad('This sign-in has ended. Click “Log in with Claude” to start a new one.', 409);
    job.child.stdin.write(`${code}\n`);
    let timer;
    const exit = await Promise.race([job.done, new Promise(r => (timer = setTimeout(() => r(null), CODE_WAIT)))]);
    clearTimeout(timer);
    if (this.job === job) this.cancel();
    if (exit !== 0) throw bad(exit === null ? 'Claude did not answer in time. Try again.' : this.reason(job));
  }

  reason(job) {
    const line = job.err.replace(/\x1b\[[0-9;]*m/g, '').split('\n').map(s => s.trim()).filter(Boolean).pop() || '';
    return line ? line.slice(0, 300) : 'The Claude sign-in stopped. Try again.';
  }
}

module.exports = { ClaudeLogin };
