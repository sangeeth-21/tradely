'use strict';

/** Option contracts (NSE and MCX) and MCX futures from Kite's public instrument lists, saved once a day. */
const fs = require('node:fs');
const path = require('node:path');
const { parseCsvLine } = require('../zerodha/mcp-client');
const { istDay } = require('../engine/live-path');
const { INDICES, MCX, MCX_ROLL_DAYS } = require('./universe');
const STOCKS = require('../market/fno-sectors.json');

const URL_FOR = ex => `https://api.kite.trade/instruments/${ex}`;

function parse(csv, exchange, wanted) {
  const options = {};
  const futures = {};
  const lines = String(csv).split(/\r?\n/);
  const at = Object.fromEntries(parseCsvLine(lines[0]).map((h, i) => [h.trim(), i]));
  for (const line of lines.slice(1)) {
    if (!line) continue;
    const c = parseCsvLine(line);
    const sym = String(c[at.name] || '').replace(/\s/g, '').toUpperCase();
    const type = c[at.instrument_type];
    const expiry = c[at.expiry];
    if (!wanted(sym) || !/^\d{4}-\d{2}-\d{2}$/.test(expiry)) continue;
    const ts = c[at.tradingsymbol];
    if (type === 'FUT') (futures[sym] ||= []).push({ key: `${exchange}:${ts}`, label: ts, token: Number(c[at.instrument_token]), expiry });
    else if (type === 'CE' || type === 'PE') ((options[sym] ||= {})[expiry] ||= []).push([Number(c[at.strike]), type, `${exchange}:${ts}`]);
  }
  for (const list of Object.values(futures)) list.sort((a, b) => a.expiry.localeCompare(b.expiry));
  return { options, futures };
}

class Contracts {
  constructor(dir, { fetchText } = {}) {
    this.file = path.join(dir, 'radar-contracts.json');
    this.fetchText = fetchText || (async url => {
      const res = await fetch(url, { signal: AbortSignal.timeout(60000) });
      if (!res.ok) throw new Error(`Kite's contract list answered HTTP ${res.status}`);
      return res.text();
    });
    this.day = null;
    this.nse = { options: {}, futures: {} };
    this.mcx = { options: {}, futures: {} };
    this.keys = new Set();
    try {
      this._use(JSON.parse(fs.readFileSync(this.file, 'utf8')));
    } catch {
      // downloaded on the first load
    }
  }

  _use({ day, nse, mcx }) {
    Object.assign(this, { day, nse, mcx });
    this.keys = new Set([nse, mcx].flatMap(x => Object.values(x.options).flatMap(e => Object.values(e).flatMap(l => l.map(o => o[2])))));
  }

  async load(nowMs = Date.now()) {
    const day = istDay(nowMs);
    if (this.day === day) return;
    const [nfo, mcx] = await Promise.all([this.fetchText(URL_FOR('NFO')), this.fetchText(URL_FOR('MCX'))]);
    const next = { day, nse: parse(nfo, 'NFO', s => s in STOCKS || s in INDICES), mcx: parse(mcx, 'MCX', s => s in MCX) };
    if (!Object.keys(next.nse.options).length || !Object.keys(next.mcx.futures).length) throw new Error("Kite's contract list came back empty");
    this._use(next);
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    fs.writeFileSync(`${this.file}.tmp`, JSON.stringify(next));
    fs.renameSync(`${this.file}.tmp`, this.file);
  }

  /** The MCX future to follow: the near month, or the next one within MCX_ROLL_DAYS of expiry. */
  mcxFuture(sym, nowMs = Date.now()) {
    const list = (this.mcx.futures[sym] || []).filter(f => f.expiry >= istDay(nowMs));
    return list.find(f => f.expiry >= istDay(nowMs + MCX_ROLL_DAYS * 86400000)) || list[0] || null;
  }

  /** Expiries with options, nearest first. For MCX only those that settle into the future being followed. */
  expiries(sym, nowMs = Date.now()) {
    const today = istDay(nowMs);
    const src = sym in MCX ? this.mcx : this.nse;
    const list = Object.keys(src.options[sym] || {}).filter(e => e >= today).sort();
    if (!(sym in MCX)) return list;
    const fut = this.mcxFuture(sym, nowMs);
    return list.filter(e => (this.mcx.futures[sym] || []).find(f => f.expiry >= e)?.expiry === fut?.expiry);
  }

  options(sym, expiry) {
    return (sym in MCX ? this.mcx : this.nse).options[sym]?.[expiry] || [];
  }
}

module.exports = { Contracts, parse };
