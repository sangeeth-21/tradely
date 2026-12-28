'use strict';

/** A coin's price from Binance's public market data: no account, no key, and nothing can be ordered with it. */
const COINS = { BTC: 'Bitcoin', ETH: 'Ethereum' };
const URL = 'https://data-api.binance.vision/api/v3/klines';
const KEEP = 400; // 1-minute candles
const WATCH_MS = 60000; // the price is read all the time while somebody looked at the page this recently
const EVERY_MS = 1900;

class Feed {
  constructor({ coin, now = Date.now, get }) {
    this.pair = `${coin}USDT`;
    this.now = now;
    this.get = get || (async url => {
      const res = await fetch(url, { signal: AbortSignal.timeout(6000) });
      if (!res.ok) throw new Error(`Binance answered HTTP ${res.status}`);
      return res.json();
    });
    this.candles = []; // the last one is still forming
    this.price = null; // { ltp, at }
    this.sureAt = 0; // candles that ended before this are final
    this.seen = 0;
    this.triedAt = 0;
  }

  /** Only candles that are over: a forming one would change the signal after the fact. */
  finished() {
    return this.candles.filter(c => (c.t + 60) * 1000 <= this.now());
  }

  /** The last finished candle ended at the last full minute, and it is final. */
  current() {
    const last = this.finished().at(-1);
    const end = last && (last.t + 60) * 1000;
    return Boolean(last) && end === Math.floor(this.now() / 60000) * 60000 && this.sureAt >= end;
  }

  async load() {
    const last = this.candles.at(-1);
    const asked = this.now();
    const missing = last ? Math.ceil(asked / 60000 - last.t / 60) + 2 : KEEP;
    const rows = await this.get(`${URL}?symbol=${this.pair}&interval=1m&limit=${Math.max(3, Math.min(KEEP, missing))}`);
    const byTime = new Map(this.candles.map(c => [c.t, c]));
    for (const [t, o, h, l, c] of rows) byTime.set(t / 1000, { t: t / 1000, o: +o, h: +h, l: +l, c: +c });
    let out = [...byTime.values()].sort((a, b) => a.t - b.t);
    const gap = out.findLastIndex((c, i) => i && c.t - out[i - 1].t !== 60);
    if (gap > 0) out = out.slice(gap); // indicators must not run across a hole
    this.candles = out.slice(-KEEP);
    this.price = { ltp: this.candles.at(-1).c, at: this.now() };
    this.sureAt = asked;
  }

  /** Called every second. `needed`: a trade is running. */
  async tick(needed) {
    const now = this.now();
    if (now % 60000 < 1000 || now - this.triedAt < EVERY_MS) return; // in a minute's first second the last candle may not be final yet
    if (this.current() && !needed && now - this.seen >= WATCH_MS) return;
    this.triedAt = now;
    try {
      await this.load();
      this.error = null;
    } catch (err) {
      this.error = err.message;
    }
  }
}

module.exports = { Feed, COINS };
