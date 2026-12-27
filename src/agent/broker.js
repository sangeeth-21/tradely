'use strict';

/**
 * Real orders at Zerodha, for NSE stocks bought and sold within the day (MIS). Every order carries a tag of ours,
 * so one whose answer got lost is looked up in Zerodha's order book instead of being sent again.
 */
const { charges, r2 } = require('./fees');

const ENTRY_LIMIT = { stock: 0.001, option: 0.01 }; // an entry never pays more than this above the approved price
const DONE = new Set(['COMPLETE', 'CANCELLED', 'REJECTED']);

/** Kite's raw quote as { bid, ask, last, tradedAt, receivedAt, buys, sells, lower, upper }, or null. */
function readQuote(raw, receivedAt) {
  if (!raw || !(raw.last_price > 0)) return null;
  const levels = l => (l || []).map(x => ({ price: Number(x.price), qty: Number(x.quantity) })).filter(x => x.price > 0 && x.qty > 0);
  const buys = levels(raw.depth?.buy);
  const sells = levels(raw.depth?.sell);
  return {
    last: Number(raw.last_price), bid: buys[0]?.price || 0, ask: sells[0]?.price || 0, buys, sells, receivedAt, tradedAt: Date.parse(raw.last_trade_time) || 0,
    lower: Number(raw.lower_circuit_limit) || null, upper: Number(raw.upper_circuit_limit) || null,
  };
}

/** Gross result, charges and net of a position from `entry` to `exit`. */
function result(t, exit, day) {
  const [buy, sell] = t.dir > 0 ? [t.entry * t.qty, exit * t.qty] : [exit * t.qty, t.entry * t.qty];
  const c = charges(t.kind, buy, sell, day).total;
  return { gross: r2(sell - buy), charges: c, net: r2(sell - buy - c) };
}

/** `price` moved to a step Zerodha accepts: up for dir > 0, down otherwise. */
const toTick = (price, tick, dir) => r2((dir > 0 ? Math.ceil(price / tick - 1e-6) : Math.floor(price / tick + 1e-6)) * tick);

class ZerodhaBroker {
  /** client: () => who takes the orders. prices: () => who knows an instrument's price step. */
  constructor(client, allowed, prices = client) {
    this.getClient = client;
    this.getPrices = prices;
    this.allowed = allowed; // () => whether this computer may send real orders
    this.ticks = new Map();
  }

  get client() {
    return this.getClient();
  }

  /** Whether the user told Zerodha that this app may order without asking each time. */
  async permitted() {
    return (await this.client.ordersTool({ mode: 'permissions' }))?.future_orders_allowed === true;
  }

  async tick(symbol) {
    if (!this.ticks.has(symbol)) {
      const t = await this.getPrices().fetchTickSize(symbol);
      if (!(t > 0)) throw new Error(`Zerodha did not say the price step of ${symbol}`);
      this.ticks.set(symbol, t);
    }
    return this.ticks.get(symbol);
  }

  /** Today's orders as { id, tag, symbol, side, product, status, done, filled, price, note }. */
  async book() {
    const res = await this.client.ordersTool({ mode: 'list', limit: 500 });
    if (!res || !('data' in res)) throw new Error('Zerodha did not send the order book');
    return (res.data || []).map(o => ({
      id: String(o.order_id), tag: o.tag || null, symbol: o.tradingsymbol, side: o.transaction_type, product: o.product, status: o.status, done: DONE.has(o.status),
      filled: Number(o.filled_quantity) || 0, price: Number(o.average_price) || 0, note: o.status_message || null,
    }));
  }

  /** Shares held for the day, negative when sold short: symbol -> quantity. */
  async positions() {
    return new Map((await this.client.fetchPositions()).filter(p => p.product === 'MIS').map(p => [p.tradingsymbol, Number(p.quantity) || 0]));
  }

  /**
   * One order request. Returns the order id. Throws with `refused` when Zerodha said no (nothing was ordered) and
   * without it when nobody knows: then only the order book can tell.
   */
  async request(args) {
    if (!this.allowed()) throw Object.assign(new Error('Real orders are switched off on this computer'), { refused: true });
    let res;
    try {
      res = await this.client.ordersTool(args, { changes: true });
    } catch (err) {
      throw Object.assign(err, { refused: Boolean(err.backoff || err.status === 401 || err.status === 403 || (err.mcpError && !/time.?out|timed out|gateway|network|unavailable|50\d/i.test(err.message))) });
    }
    const id = res?.order_id || res?.result?.order_id;
    if (id) return String(id);
    const url = zerodhaUrl(res?.approval_url);
    if (url || res?.approval_id || /approval|declin|cancel/i.test(res?.status || '')) throw Object.assign(new Error('Zerodha asked for your approval, so nothing was ordered'), { refused: true, approvalUrl: url });
    throw new Error('Zerodha did not confirm the order');
  }

  place({ symbol, side, qty, type, price, trigger, validity = 'DAY', tag, ask = false }) {
    return this.request({
      mode: 'place', variety: 'regular', exchange: 'NSE', product: 'MIS', tradingsymbol: symbol, transaction_type: side, quantity: qty, order_type: type, validity, tag, approval_method: ask ? 'browser' : 'auto',
      ...(price ? { price } : {}), ...(trigger ? { trigger_price: trigger } : {}), ...(type === 'LIMIT' ? {} : { market_protection: -1 }),
    });
  }

  /** Turns a waiting stop order into one that trades now. The same order, so it can never trade twice. */
  sellNow(id, qty) {
    return this.request({ mode: 'modify', variety: 'regular', order_id: id, order_type: 'MARKET', quantity: qty, validity: 'DAY', market_protection: -1, approval_method: 'auto' });
  }

  cancel(id) {
    return this.request({ mode: 'cancel', variety: 'regular', order_id: id, approval_method: 'auto' });
  }
}

/** A link is shown to the user only when it really leads to Zerodha. */
function zerodhaUrl(value) {
  try {
    const u = new URL(value);
    return u.protocol === 'https:' && /(^|\.)(zerodha\.com|kite\.trade)$/.test(u.hostname) ? u.href : null;
  } catch {
    return null;
  }
}

module.exports = { ZerodhaBroker, readQuote, result, toTick, zerodhaUrl, ENTRY_LIMIT };
