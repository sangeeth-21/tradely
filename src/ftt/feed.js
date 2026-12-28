'use strict';

/** BTC and ETH prices from Binance's public market data: no account, no key, and nothing can be ordered with it. */
const BASE = 'https://data-api.binance.vision/api/v3';
const COINS = { BTC: { name: 'Bitcoin', pair: 'BTCUSDT' }, ETH: { name: 'Ethereum', pair: 'ETHUSDT' } };
const KEEP = 400; // 1-minute candles per coin
const WATCH_MS = 60000; // prices are read while somebody looked at the page this recently
const PRICE_MS = 2000;

class Feed {
  constructor({ now = Date.now, get } = {}) {
    this.now = now;
    this.get = get || (async url => {
      const res = await fetch(url, { signal: AbortSignal.timeout(6000) });
      if (!res.ok) throw new Error(`Binance answered HTTP ${res.status}`);
      return res.json();
    });
    this.candles = { BTC: [], ETH: [] };
    this.prices = {};
    this.seen = 0;
    this.triedAt = {};
  }

  price(symbol) {
    return this.prices[symbol] || null;
  }

  /** Only candles that are over: a forming one would change the signal after the fact. */
  finished(symbol) {
    return (this.candles[symbol] || []).filter(c => (c.t + 60) * 1000 <= this.now());
  }

  /** The last finished candle ended at the last full minute. */
  current(symbol) {
    const last = this.finished(symbol).at(-1);
    return Boolean(last) && (last.t + 60) * 1000 === Math.floor(this.now() / 60000) * 60000 && this.sureAt?.[symbol] >= (last.t + 60) * 1000;
  }

  async loadCandles(symbol) {
    const list = this.candles[symbol];
    const last = list.at(-1);
    const missing = last ? Math.ceil(this.now() / 1000 / 60 - last.t / 60) + 2 : KEEP;
    const asked = this.now();
    const rows = await this.get(`${BASE}/klines?symbol=${COINS[symbol].pair}&interval=1m&limit=${Math.max(3, Math.min(KEEP, missing))}`);
    const byTime = new Map(list.map(c => [c.t, c]));
    for (const [t, o, h, l, c] of rows) byTime.set(t / 1000, { t: t / 1000, o: +o, h: +h, l: +l, c: +c });
    let out = [...byTime.values()].sort((a, b) => a.t - b.t);
    const gap = out.findLastIndex((c, i) => i && c.t - out[i - 1].t !== 60);
    if (gap > 0) out = out.slice(gap); // indicators must not run across a hole
    this.candles[symbol] = out.slice(-KEEP);
    (this.sureAt ||= {})[symbol] = asked; // candles that ended before this are final
  }

  async loadPrices() {
    const rows = await this.get(`${BASE}/ticker/price?symbols=${encodeURIComponent(JSON.stringify(Object.values(COINS).map(c => c.pair)))}`);
    const at = this.now();
    for (const [symbol, c] of Object.entries(COINS)) {
      const p = Number(rows.find(r => r.symbol === c.pair)?.price);
      if (p > 0) this.prices[symbol] = { ltp: p, at };
    }
  }

  /** Called every second. `needed`: a running guess waits for a price. */
  async tick(needed) {
    const now = this.now();
    const jobs = [];
    for (const symbol of Object.keys(COINS)) {
      if (this.current(symbol) || now % 60000 < 1000 || now - (this.triedAt[symbol] || 0) < 2000) continue;
      this.triedAt[symbol] = now;
      jobs.push(this.loadCandles(symbol));
    }
    if ((needed || now - this.seen < WATCH_MS) && now - (this.triedAt.price || 0) >= PRICE_MS - 100) {
      this.triedAt.price = now;
      jobs.push(this.loadPrices());
    }
    if (!jobs.length) return;
    const failed = (await Promise.allSettled(jobs)).find(r => r.status === 'rejected');
    this.error = failed ? failed.reason.message : null;
  }
}

module.exports = { Feed, COINS };
