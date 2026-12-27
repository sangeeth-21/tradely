'use strict';

/**
 * Zerodha's developer API (Kite Connect), used only for the AI Trader's own orders. Prices keep coming from the
 * other Zerodha login. It answers the same calls as the MCP client, so src/agent/broker.js works with either.
 */
const crypto = require('node:crypto');
const fs = require('node:fs');

const API = 'https://api.kite.trade';
const LOGIN = 'https://kite.zerodha.com/connect/login';
const LOGIN_MS = 10 * 60000; // a login must come back within this time
const TIMEOUT_MS = 10000;
const SURE = new Set(['InputException', 'TokenException', 'PermissionException', 'MarginException', 'HoldingException', 'OrderException', 'UserException']); // Zerodha said no
const ORDER_FIELDS = ['exchange', 'tradingsymbol', 'transaction_type', 'quantity', 'product', 'order_type', 'price', 'trigger_price', 'validity', 'tag', 'market_protection'];

const bad = msg => Object.assign(new Error(msg), { status: 400 });

class KiteConnect {
  constructor({ file, keys = () => ({ key: process.env.KITE_CONNECT_API_KEY || '', secret: process.env.KITE_CONNECT_API_SECRET || '' }), fetch: get = (...a) => fetch(...a), now = Date.now } = {}) {
    this.file = file;
    this.keys = keys;
    this.fetch = get;
    this.now = now;
    try {
      this.session = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch {
      this.session = null;
    }
  }

  get configured() {
    const { key, secret } = this.keys();
    return Boolean(key && secret);
  }

  get connected() {
    return this.configured && Boolean(this.session?.token) && this.session.key === this.keys().key;
  }

  forget() {
    this.session = null;
    fs.rmSync(this.file, { force: true });
  }

  /** Zerodha's login page. It returns to the address saved in the developer app. */
  start() {
    if (!this.configured) throw bad('Save your API key and secret first.');
    this.login = { state: crypto.randomBytes(16).toString('hex'), at: this.now() };
    return `${LOGIN}?v=3&api_key=${encodeURIComponent(this.keys().key)}&redirect_params=${encodeURIComponent(`state=${this.login.state}`)}`;
  }

  /** The way back from Zerodha. Only a login started here counts, once. */
  async finish({ request_token: token, state }) {
    const { login } = this;
    this.login = null;
    if (!login || this.now() - login.at > LOGIN_MS || (state !== undefined && state !== login.state)) throw bad('This login was not started here, or it took too long. Start it again from Settings.');
    if (!/^[A-Za-z0-9]{8,128}$/.test(String(token || ''))) throw bad('Zerodha did not send a login code. Start the login again from Settings.');
    const { key, secret } = this.keys();
    const s = await this.call('POST', '/session/token', { api_key: key, request_token: token, checksum: crypto.createHash('sha256').update(key + token + secret).digest('hex') }, false);
    if (!s?.access_token) throw bad('Zerodha did not complete the login. Try again.');
    this.session = { key, token: s.access_token, user: s.user_id || '', name: s.user_name || s.user_id || '', at: this.now() };
    fs.writeFileSync(this.file, JSON.stringify(this.session), { mode: 0o600 });
    return this.session;
  }

  /** One request, never repeated. An error carries `mcpError` when Zerodha itself refused, as the MCP client's do. */
  async call(method, path, params, auth = true) {
    if (auth && !this.connected) throw Object.assign(new Error('The Zerodha developer login has ended'), { status: 401 });
    const used = this.session;
    const res = await this.fetch(API + path, {
      method, signal: AbortSignal.timeout(TIMEOUT_MS), redirect: 'error',
      headers: { 'X-Kite-Version': '3', ...(auth ? { Authorization: `token ${used.key}:${used.token}` } : {}), ...(params ? { 'Content-Type': 'application/x-www-form-urlencoded' } : {}) },
      ...(params ? { body: new URLSearchParams(params).toString() } : {}),
    });
    const body = await res.json().catch(() => null);
    if (res.ok && body && body.status !== 'error') return body.data;
    const type = body?.error_type;
    if (type === 'TokenException' && auth && this.session === used) this.forget(); // ended, as it does every morning
    throw Object.assign(new Error(body?.message || `Zerodha answered HTTP ${res.status}`), { mcpError: SURE.has(type), ...(res.status === 429 ? { backoff: true } : {}), ...(type === 'TokenException' ? { status: 401 } : {}) });
  }

  /** Same shape as the MCP client's `orders` tool. `changes` marks a request that places, modifies or cancels. */
  async ordersTool(args, { changes = false } = {}) {
    if (args.mode === 'permissions') {
      if (!this.connected) return { future_orders_allowed: false };
      await this.call('GET', '/user/profile').catch(err => { if (this.connected) throw err; });
      return { future_orders_allowed: this.connected };
    }
    if (args.mode === 'list') return { data: await this.call('GET', '/orders') };
    if (!changes) throw new Error(`Blocked: only the AI Trader may send orders to Zerodha (${args.mode})`);
    const fields = Object.fromEntries(ORDER_FIELDS.filter(k => args[k] !== undefined).map(k => [k, String(args[k])]));
    const one = `/orders/regular/${encodeURIComponent(args.order_id)}`;
    if (args.mode === 'place') return this.call('POST', '/orders/regular', fields);
    if (args.mode === 'modify') return this.call('PUT', one, fields);
    if (args.mode === 'cancel') return this.call('DELETE', one);
    throw new Error(`Unknown order request ${args.mode}`);
  }

  async fetchPositions() {
    const p = await this.call('GET', '/portfolio/positions');
    if (!Array.isArray(p?.net)) throw new Error('Zerodha did not send the positions');
    return p.net;
  }
}

module.exports = { KiteConnect };
