'use strict';

/**
 * The paper broker: the only broker the agent has. An order fills against the quote that arrives AFTER it was
 * sent, walks the visible order book, pays slippage on top, and fills partly or not at all when the book is thin.
 */
const { charges, r2 } = require('./fees');
const { SLIPPAGE } = require('./risk');

const ENTRY_LIMIT = { stock: 0.001, option: 0.01 }; // an entry never pays more than this above the approved price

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

/** How many of `qty` fill, and the average price after slippage. limit null: a market order. */
function fill(kind, side, qty, quote, limit = null, lot = 1) {
  const book = side === 'BUY' ? quote.sells : quote.buys;
  const s = side === 'BUY' ? 1 : -1;
  const slip = p => p * (1 + s * SLIPPAGE[kind]);
  let left = qty;
  let value = 0;
  for (const l of book) {
    if (!left || (limit !== null && s * (l.price - limit) > 0)) break;
    const n = Math.min(left, l.qty);
    value += n * slip(l.price);
    left -= n;
  }
  let filled = qty - left;
  const short = filled % lot;
  if (short) {
    value *= (filled - short) / filled;
    filled -= short;
  }
  return { filled, price: filled ? r2(value / filled) : null };
}

/** An exit must get out: what the book cannot take is priced a further 0.5% (stock) or 5% (option) beyond the last level. */
function fillExit(kind, side, qty, quote) {
  const s = side === 'BUY' ? 1 : -1;
  const f = fill(kind, side, qty, quote);
  if (f.filled === qty) return f;
  const book = side === 'BUY' ? quote.sells : quote.buys;
  const worst = (book[book.length - 1]?.price || quote.last) * (1 + s * (kind === 'option' ? 0.05 : 0.005));
  return { filled: qty, price: r2((f.filled * (f.price || 0) + (qty - f.filled) * worst) / qty) };
}

/** Gross result, charges and net of a position from `entry` to `exit`. */
function result(t, exit, day) {
  const [buy, sell] = t.dir > 0 ? [t.entry * t.qty, exit * t.qty] : [exit * t.qty, t.entry * t.qty];
  const c = charges(t.kind, buy, sell, day).total;
  return { gross: r2(sell - buy), charges: c, net: r2(sell - buy - c) };
}

module.exports = { readQuote, fill, fillExit, result, ENTRY_LIMIT };
