'use strict';

/** Zone, trap and top-5 alerts after each scan, plus the AI Trader's buys and sells. Ported from BlockRadar's alerts.py (MIT). */
const DEFAULTS = {
  min_score: 60, // stocks at least this strong (indices always count)
  zone: true, // price entered the trade zone
  trap: true, // a new liquidity trap
  top: false, // entered the top 5 of its side
  trades: true, // the AI Trader bought or sold
  mcx: true, // zone and trap alerts for commodities
  cooldown_min: 20, // the same alert for the same symbol at most once in this many minutes
  telegram_token: '',
  telegram_chat: '',
};

class Alerts {
  constructor({ config, onAlert = () => {}, send = fetch, now = Date.now } = {}) {
    this.config = config; // () => current settings
    this.onAlert = onAlert;
    this.send = send;
    this.now = now;
    this.items = [];
    this.nextId = 1;
    this.prev = new Map();
    this.prevTop = null;
    this.lastSent = new Map();
    this.telegramStatus = '';
  }

  add(symbol, type, title, text, dir = 0, force = false) {
    const cfg = this.config();
    const t = this.now();
    const key = `${symbol}|${type}`;
    if (!force && t - (this.lastSent.get(key) || -Infinity) < cfg.cooldown_min * 60000) return null;
    this.lastSent.set(key, t);
    const item = { id: this.nextId++, t, symbol, type, title, text, dir };
    this.items.push(item);
    if (this.items.length > 300) this.items.splice(Math.max(0, this.items.findIndex(x => !/^(agent|trouble)/.test(x.type))), 1);
    this.onAlert(item);
    if (cfg.telegram_token && cfg.telegram_chat) this.telegram(`${title}\n${text}`, cfg);
    return item;
  }

  async telegram(text, cfg) {
    try {
      const res = await this.send(`https://api.telegram.org/bot${cfg.telegram_token}/sendMessage`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ chat_id: cfg.telegram_chat, text }),
        signal: AbortSignal.timeout(15000),
      });
      const out = await res.json().catch(() => ({}));
      this.telegramStatus = res.ok ? 'Sent' : `Telegram refused it: ${String(out.description || `HTTP ${res.status}`).slice(0, 120)}`;
    } catch {
      this.telegramStatus = 'Telegram could not be reached'; // the error text can contain the token
    }
  }

  /** The latest buys and sells and the latest of the rest: a busy market must not push the trades out. */
  since(id, n = 60) {
    const fresh = this.items.filter(x => x.id > id);
    const trade = x => /^(agent|trouble)/.test(x.type);
    const keep = new Set([...fresh.filter(trade).slice(-n), ...fresh.filter(x => !trade(x)).slice(-n)]);
    return fresh.filter(x => keep.has(x));
  }

  /** results: Map of analyses. isOpen(kind): only an exchange that is trading raises alerts. */
  evaluate(results, isOpen) {
    const cfg = this.config();
    for (const [sym, r] of results) {
      const p = this.prev.get(sym);
      this.prev.set(sym, { in_zone: r.in_zone, trap: r.trap?.t || null });
      const com = r.kind === 'commodity';
      if (!p || !isOpen(r.kind) || (com && !cfg.mcx) || (r.kind !== 'index' && r.score < cfg.min_score)) continue;
      const tag = com ? 'MCX ' : '';
      const measured = r.kind === 'index' && !r.score ? '' : ` · strength ${r.score}`;
      if (cfg.zone && r.in_zone && !p.in_zone) {
        const bull = r.bias === 'bullish';
        this.add(sym, 'zone', `${tag}${sym} entered its ${bull ? 'bullish' : 'bearish'} order block`,
          `Price ${r.ltp} inside ${r.zone.bottom}–${r.zone.top}${measured}${r.htf_confluence.length ? ` · overlaps a ${r.htf_confluence.join(' and ')} block` : ''}`, bull ? 1 : -1);
      }
      if (cfg.trap && r.trap && r.trap.t !== p.trap) {
        this.add(sym, 'trap', `${tag}${sym}: ${r.trap.dir > 0 ? 'bullish' : 'bearish'} liquidity trap`, `${r.trap.text} · price ${r.ltp}${measured}`, r.trap.dir);
      }
    }
    if (!isOpen('stock')) return;
    const top = new Set();
    for (const bias of ['bullish', 'bearish']) {
      [...results.values()].filter(r => r.kind === 'stock' && r.bias === bias).sort((a, b) => b.score - a.score).slice(0, 5).forEach(r => top.add(r.symbol));
    }
    if (cfg.top && this.prevTop) {
      for (const sym of top) {
        const r = results.get(sym);
        if (!this.prevTop.has(sym)) this.add(sym, 'top', `${sym} is now in the top 5 ${r.bias}`, `Strength ${r.score} · ${r.change_pct > 0 ? '+' : ''}${r.change_pct}% today`, r.bias === 'bullish' ? 1 : -1);
      }
    }
    this.prevTop = top;
  }
}

module.exports = { Alerts, DEFAULTS };
