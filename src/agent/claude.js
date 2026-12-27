'use strict';

/**
 * Asks Claude with the API key saved in Settings (ANTHROPIC_API_KEY), or else through the Claude Code login on
 * this computer. Either way it gets no tools, no project files and no broker key: all it can do is read the
 * numbers it is given and answer in the required shape.
 */
const Anthropic = require('@anthropic-ai/sdk');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const MODELS = { 'claude-opus-5-6': 'Opus 5.6 (deeper)', 'claude-sonnet-5-6': 'Sonnet 5.6 (faster)' };
const TIMEOUT = 60000;
const KEEP_ENV = ['PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'LANG', 'TMPDIR', 'CLAUDE_CONFIG_DIR'];

function binary() {
  const dirs = [...String(process.env.PATH || '').split(path.delimiter), path.join(os.homedir(), '.local', 'bin'), '/opt/homebrew/bin', '/usr/local/bin'];
  return dirs.map(d => path.join(d, 'claude')).find(f => fs.existsSync(f)) || null;
}

const cleanEnv = () => Object.fromEntries(KEEP_ENV.filter(k => process.env[k]).map(k => [k, process.env[k]]));

function run(args, input = '', timeout = TIMEOUT) {
  const file = binary();
  if (!file) return Promise.reject(new Error('Claude Code is not installed on this computer'));
  return new Promise((resolve, reject) => {
    const p = spawn(file, args, { env: cleanEnv(), cwd: os.tmpdir(), stdio: ['pipe', 'pipe', 'ignore'] });
    let out = '';
    const timer = setTimeout(() => {
      p.kill('SIGKILL');
      reject(new Error(`Claude did not answer within ${timeout / 1000} seconds`));
    }, timeout);
    p.on('error', err => { clearTimeout(timer); reject(err); });
    p.stdin.on('error', () => {});
    p.stdout.on('data', d => (out += d));
    p.on('close', () => { clearTimeout(timer); resolve(out); });
    p.stdin.end(input);
  });
}

const apiKey = () => String(process.env.ANTHROPIC_API_KEY || '').trim();
// one quick retry at most: a trade setup is stale after a minute
const api = (key, opts) => new Anthropic({ apiKey: key, authToken: null, timeout: 30000, maxRetries: 1, ...opts });

/** The API's errors in words a trader can act on. */
function explain(err) {
  if (err instanceof Anthropic.AuthenticationError) return new Error('Claude refused the API key. Add a new one on the Settings page.');
  if (err instanceof Anthropic.PermissionDeniedError || err instanceof Anthropic.NotFoundError) return new Error('This API key may not use the chosen Claude model.');
  if (err instanceof Anthropic.RateLimitError) return new Error('Claude is rate limiting this API key. It works again shortly.');
  if (err instanceof Anthropic.APIConnectionError) return new Error('Could not reach Claude. Check the internet connection.');
  if (err instanceof Anthropic.APIError) return new Error(`Claude answered with an error: ${String(err.error?.error?.message || err.status).slice(0, 200)}`);
  return err;
}

async function askApi(client, { model, system, schema, input }) {
  const t0 = Date.now();
  let r;
  try {
    r = await client.messages.create({
      model, system, max_tokens: 16000, messages: [{ role: 'user', content: JSON.stringify(input) }],
      output_config: { effort: 'medium', format: { type: 'json_schema', schema } },
    });
  } catch (err) {
    throw explain(err);
  }
  if (r.stop_reason !== 'end_turn') throw new Error(`Claude gave no usable answer (${r.stop_reason})`);
  const output = JSON.parse(r.content.find(b => b.type === 'text')?.text || 'null');
  if (!output) throw new Error('Claude gave no usable answer');
  const u = r.usage;
  return { output, tokens: u.input_tokens + (u.cache_creation_input_tokens || 0) + u.output_tokens, ms: Date.now() - t0 };
}

/** Throws unless the key works for the model. Reading a model's details costs nothing. */
async function checkKey(key, model, opts) {
  try {
    await api(key, opts).models.retrieve(model);
  } catch (err) {
    throw explain(err);
  }
}

/** Returns { output, tokens, ms }. Anything but a complete answer in the right shape is an error. */
async function ask({ model, system, schema, input }) {
  if (apiKey()) return askApi(api(apiKey()), { model, system, schema, input });
  const t0 = Date.now();
  const out = await run(
    ['-p', '--model', model, '--restricted', '--tools', '', '--strict-mcp-config', '--setting-sources', '', '--disable-slash-commands', '--no-session-persistence',
      '--output-format', 'json', '--json-schema', JSON.stringify(schema), '--system-prompt', system],
    JSON.stringify(input)
  );
  let r;
  try {
    r = JSON.parse(out);
  } catch {
    throw new Error('Claude gave no readable answer. Check the login on this computer.');
  }
  if (r.is_error || !r.structured_output) throw new Error(`Claude could not answer: ${String(r.result || r.subtype || 'unknown').slice(0, 200)}`);
  return { output: r.structured_output, tokens: (r.usage?.input_tokens || 0) + (r.usage?.cache_creation_input_tokens || 0) + (r.usage?.output_tokens || 0), ms: Date.now() - t0 };
}

/** Is Claude ready here? { ok, via, plan, note }. */
async function account(model = Object.keys(MODELS)[0]) {
  if (apiKey()) return checkKey(apiKey(), model).then(() => ({ ok: true, via: 'key' }), err => ({ ok: false, via: 'key', note: err.message }));
  if (!binary()) return { ok: false, note: 'Claude is not connected. Add an API key on the Settings page, or install Claude Code on this computer and sign in.' };
  try {
    const s = JSON.parse(await run(['auth', 'status'], '', 15000));
    return s.loggedIn ? { ok: true, via: 'login', plan: s.subscriptionType || s.authMethod || null, until: s.loginExpiresAt || null } : { ok: false, note: 'Claude is not signed in. Click “Log in with Claude” on the Settings page.' };
  } catch (err) {
    return { ok: false, note: err.message };
  }
}

module.exports = { ask, askApi, account, checkKey, binary, cleanEnv, MODELS };
