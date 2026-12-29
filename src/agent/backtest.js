'use strict';

/**
 * Replays the agent's own rules on past 5-minute candles: signals.js finds the setup on finished candles, the
 * entry is the NEXT candle's open, risk.js sizes it, and every charge and slippage is taken off.
 * A candle that touches both stop and target counts as a stop. Claude's choice is not part of the replay.
 */
const { findSignals, findStrong, minuteOf, FIRST_ENTRY, LAST_ENTRY } = require('./signals');
const { size, outcome, underLimit, slots, withinRoom, withMargins, SLIPPAGE, DEFAULTS } = require('./risk');

const START = 10000; // rupees every past test starts with
const { charges, r2 } = require('./fees');
const { dayNo, dayStr } = require('../radar/sessions');

const HISTORY = 10; // sessions the analysis sees, today included (as live)
const EXIT_MINUTE = 15 * 60 + 15;

/** How a position opened at `entry` on bars[0] ends. */
function follow(dir, entry, stop, target, bars) {
  for (const b of bars) {
    if (minuteOf(b.t) >= EXIT_MINUTE) return { price: b.o, t: b.t, reason: 'EOD' };
    if (dir > 0 ? b.o <= stop : b.o >= stop) return { price: b.o, t: b.t, reason: 'STOP' }; // opened beyond the stop
    if (dir > 0 ? b.l <= stop : b.h >= stop) return { price: stop, t: b.t, reason: 'STOP' };
    if (dir > 0 ? b.h >= target : b.l <= target) return { price: target, t: b.t, reason: 'TARGET' };
  }
  const last = bars[bars.length - 1];
  return { price: last.c, t: last.t, reason: 'EOD' };
}

/** Every setup of one stock with its result, and the same setup with the direction reversed (the coin-toss check). */
function replayStock(symbol, candles, opts) {
  const days = [];
  for (const c of candles) {
    if (!days.length || days[days.length - 1].d !== dayNo(c.t)) days.push({ d: dayNo(c.t), bars: [] });
    days[days.length - 1].bars.push(c);
  }
  const out = [];
  for (let i = HISTORY - 1; i < days.length; i++) {
    const past = days.slice(i - HISTORY + 1, i).flatMap(x => x.bars);
    const { bars } = days[i];
    const seen = new Set(); // one of each a day in a stock
    for (let k = 0; k < bars.length - 1; k++) {
      const close = minuteOf(bars[k].t) + 5;
      if (close < FIRST_ENTRY || close > LAST_ENTRY) continue;
      const sd = { symbol, kind: 'stock', candles: [...past, ...bars.slice(0, k + 1)] };
      const strong = opts?.strength ? findStrong(sd, opts.strength) : null;
      for (const s of [...findSignals(sd, opts), ...(strong ? [strong] : [])]) {
        const once = `${s.strategy}${s.score >= 60}`; // a weak setup must not use up the day of a strong one
        const again = s.strategy === 'strength' && seen.has(once); // live, a stock that stays strong stays in line
        if (seen.has(once) && !again) continue;
        const entry = bars[k + 1].o;
        const risk = Math.abs(s.reference - s.stop);
        if (s.dir * (entry - s.stop) <= 0 || s.dir * (s.target - entry) <= 0 || s.dir * (entry - s.reference) > 0.3 * risk) continue;
        seen.add(once);
        const rest = bars.slice(k + 1);
        const margins = (opts?.margins || []).map(m => {
          const x = withMargins({ kind: 'stock', dir: s.dir, entry }, { exit_mode: 'percent', ...m });
          return { stop: x.stop, target: x.target, exit: follow(s.dir, entry, x.stop, x.target, rest) };
        });
        out.push({
          again, symbol, day: dayStr(bars[k].t), t: bars[k + 1].t, strategy: s.strategy, score: s.score, dir: s.dir, entry, stop: s.stop, target: s.target,
          exit: follow(s.dir, entry, s.stop, s.target, rest),
          margins,
          flipped: follow(-s.dir, entry, 2 * entry - s.stop, 2 * entry - s.target, rest),
        });
      }
    }
  }
  return out;
}

function netPnl(dir, qty, entry, exit, day) {
  const slip = SLIPPAGE.stock;
  const a = entry * (1 + dir * slip) * qty;
  const b = exit * (1 - dir * slip) * qty;
  const [buy, sell] = dir > 0 ? [a, b] : [b, a];
  const cost = charges('stock', buy, sell, day).total;
  return { net: r2(sell - buy - cost), cost: r2(cost + (entry + exit) * slip * qty) };
}

/** The account: up to max_open stocks at once, each with its share of the wallet, the daily and weekly limits, the cheapest or the strongest setup first (cfg.prefer). */
function replayAccount(setups, cfg = DEFAULTS, { flip = false, start = START } = {}) {
  const list = [...setups].sort((a, b) => a.t - b.t || (cfg.prefer === 'cheap' ? a.entry - b.entry : 0) || b.score - a.score || a.symbol.localeCompare(b.symbol));
  let equity = start;
  let peak = equity;
  let drawdown = 0;
  let day = null;
  let week = null;
  let d;
  let w;
  let open = []; // held now, with the result each will have
  let traded; // one trade a day in a stock, unless cfg.retrade
  const trades = [];
  const settle = before => {
    for (const x of open.filter(o => o.until < before).sort((a, b) => a.until - b.until)) {
      equity = r2(equity + x.trade.net);
      d.pnl += x.trade.net;
      w.pnl += x.trade.net;
      d.losses = x.trade.net < 0 ? d.losses + 1 : 0;
      peak = Math.max(peak, equity);
      drawdown = Math.max(drawdown, ((peak - equity) / peak) * 100);
      trades.push(x.trade);
    }
    open = open.filter(o => o.until >= before);
  };
  for (const [i, s] of list.entries()) {
    settle(s.day === day ? s.t : Infinity);
    if (!underLimit(s.entry, cfg)) continue;
    if (s.day !== day) {
      day = s.day;
      d = { n: 0, losses: 0, pnl: 0, start: equity };
      traded = new Set();
    }
    const wk = Math.floor((Date.parse(s.day) / 86400000 + 3) / 7);
    if (wk !== week) {
      week = wk;
      w = { pnl: 0, start: equity };
    }
    if ((cfg.retrade ? open.some(o => o.trade.symbol === s.symbol) : traded.has(s.symbol)) || open.length >= slots(cfg, equity) || d.n >= cfg.max_trades || d.losses >= cfg.max_losses) continue;
    const reverse = flip && (Math.imul(i + 1, 2654435761) >>> 31) === 1;
    const t = reverse ? { dir: -s.dir, stop: 2 * s.entry - s.stop, target: 2 * s.entry - s.target, exit: s.flipped } : s;
    const x = { kind: 'stock', dir: t.dir, entry: s.entry, stop: t.stop, target: t.target, lot: 1 };
    const stops = open.reduce((a, o) => a + o.loss, 0); // if every open stop is hit
    const fit = withinRoom(cfg, equity, (d.start * cfg.daily_loss_pct) / 100 + d.pnl - stops, (w.start * cfg.weekly_loss_pct) / 100 + w.pnl - stops);
    const { qty } = size(x, { equity, cash: equity - open.reduce((a, o) => a + o.trade.value, 0), cfg: fit, day });
    if (!qty) continue;
    const o = outcome('stock', t.dir, qty, s.entry, t.stop, t.target, day);
    if (o.gain / o.loss < cfg.min_rr || o.loss - Math.abs(s.entry - t.stop) * qty > cfg.max_cost_share * o.loss) continue;
    const atRisk = o.loss + stops;
    if (-d.pnl + atRisk > (d.start * cfg.daily_loss_pct) / 100 || -w.pnl + atRisk > (w.start * cfg.weekly_loss_pct) / 100) continue;
    const { net, cost } = netPnl(t.dir, qty, s.entry, t.exit.price, day);
    traded.add(s.symbol);
    d.n++;
    open.push({ until: t.exit.t, loss: o.loss, trade: { symbol: s.symbol, day, t: s.t, strategy: s.strategy, dir: t.dir, qty, net, cost, r: r2(net / o.loss), reason: t.exit.reason, value: qty * s.entry } });
  }
  settle(Infinity);
  return { trades, equity, drawdown: r2(drawdown), ...summary(trades) };
}

/** Every setup on its own, whatever the account was doing: the largest sample the rules allow. */
function everySetup(setups, cfg = DEFAULTS) {
  const r = [];
  let gross = 0;
  for (const s of setups) {
    if (s.again || !underLimit(s.entry, cfg)) continue;
    const { qty } = size({ kind: 'stock', dir: s.dir, entry: s.entry, stop: s.stop, target: s.target }, { equity: START, cash: START, cfg, day: s.day });
    if (!qty) continue;
    const risk = Math.abs(s.entry - s.stop) * qty;
    r.push(netPnl(s.dir, qty, s.entry, s.exit.price, s.day).net / risk);
    gross += (s.dir * (s.exit.price - s.entry) * qty) / risk;
  }
  const n = r.length;
  return { n, avgR: n ? r2(r.reduce((a, b) => a + b, 0) / n) : null, grossR: n ? r2(gross / n) : null, win: n ? Math.round((r.filter(x => x > 0).length / n) * 1000) / 10 : null };
}

function summary(trades) {
  const sum = (l, k) => r2(l.reduce((a, x) => a + x[k], 0));
  const wins = trades.filter(t => t.net > 0);
  const losses = trades.filter(t => t.net <= 0);
  let run = 0;
  let worst = 0;
  for (const t of trades) worst = Math.max(worst, (run = t.net <= 0 ? run + 1 : 0));
  const n = trades.length;
  return {
    n, net: sum(trades, 'net'), cost: sum(trades, 'cost'), turnover: Math.round(trades.reduce((a, t) => a + 2 * t.value, 0)), win: n ? Math.round((wins.length / n) * 1000) / 10 : null,
    avgWin: wins.length ? r2(sum(wins, 'net') / wins.length) : null, avgLoss: losses.length ? r2(sum(losses, 'net') / losses.length) : null,
    profitFactor: losses.length && sum(losses, 'net') ? r2(sum(wins, 'net') / -sum(losses, 'net')) : null, expectancy: n ? r2(sum(trades, 'net') / n) : null, avgR: n ? r2(sum(trades, 'r') / n) : null, lossRun: worst,
  };
}

module.exports = { follow, replayStock, replayAccount, everySetup, summary, HISTORY };
