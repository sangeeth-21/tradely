'use strict';

/**
 * The risk gate: plain code, no AI. Every entry passes here twice, before Claude sees it and again on a fresh
 * quote just before the order. A refusal is final.
 */
const { charges, r2 } = require('./fees');

const DEFAULTS = {
  buy_rule: 'mix', // 'mix': strength and upward breakouts together; 'mixshort': downward breakouts too, sold short; 'strength': buy the strongest rising stock over min_strength; 'breakout': the first close beyond the opening range, up or down, with its own stop and target; 'claude': Claude picks one setup or none
  min_strength: 65,
  full_wallet: true, // the whole wallet in one stock at a time, bounded by the loss limits alone; false: shared out by max_open and risk_pct
  prefer: 'strong', // of the stocks over min_strength: the lowest price first, in many shares; 'strong': the highest strength first
  max_price: 100000, // rupees: by itself it buys only stocks under this price. The Buy button on the Board is the user's own pick
  risk_pct: 1, // of equity, per trade, when the wallet is shared out
  daily_loss_pct: 4, // room for one full-wallet trade that ends at a 3% stop
  weekly_loss_pct: 5,
  retrade: true, // a stock that was sold may be bought again the same day, on a new signal
  max_trades: 10, // a day
  max_open: 7, // stocks held at the same time; the wallet is shared out between them
  max_losses: 5, // in a row, then no more today; the daily loss limit usually comes first
  min_rr: 0.2, // reward for each rupee of risk, after charges: low, because the user's own margins (1% / 3%) decide this
  max_cost_share: 0.25, // charges and slippage as a share of the money at risk
  exit_mode: 'percent', // stocks: sell at profit_pct or loss_pct from the entry price; 'plan': at the setup's own target or stop
  profit_pct: 1,
  loss_pct: 3,
};
/** What the Settings form accepts: [lowest, highest]. */
const LIMITS = { min_strength: [50, 95], max_price: [10, 100000], risk_pct: [0.1, 2], daily_loss_pct: [0.5, 5], weekly_loss_pct: [1, 10], max_trades: [1, 10], max_open: [1, 10], max_losses: [1, 5], min_rr: [0.1, 5], max_cost_share: [0.05, 0.5], profit_pct: [0.5, 20], loss_pct: [0.3, 10] };
const SLIPPAGE = { stock: 0.0003, option: 0.005 }; // on each side, on top of the spread
const MAX_SPREAD = { stock: 0.0015, option: 0.015 };
const MAX_QUOTE_AGE = 15000; // since we received it
const MAX_TRADE_AGE = 120000; // since the instrument last traded
const MAX_CHASE_R = 0.3; // how far price may run past the signal before it is too late

/** Rupees lost at the stop and won at the target for `qty`, with slippage and every charge. */
function outcome(kind, dir, qty, entry, stop, target, day) {
  const slip = SLIPPAGE[kind];
  const inn = entry * (1 + dir * slip);
  const net = exitPrice => {
    const out = exitPrice * (1 - dir * slip);
    const [buy, sell] = dir > 0 ? [inn * qty, out * qty] : [out * qty, inn * qty];
    return r2(sell - buy - charges(kind, buy, sell, day).total);
  };
  return { loss: -net(stop), gain: net(target) };
}

/** Breakouts lost money with fixed margins in the past test, so that rule always keeps the exits of its setup. */
const ownExits = cfg => cfg.exit_mode !== 'percent' || cfg.buy_rule === 'breakout';

/** The user's own margins as prices, counted from `entry`. An index option keeps the exits of its setup. */
function withMargins(t, cfg, entry = t.entry) {
  if (ownExits(cfg) || (t.strategy === 'breakout' && cfg.buy_rule !== 'claude') || cfg.exit_mode !== 'percent' || t.kind !== 'stock') return t;
  return { ...t, stop: r2(entry * (1 - (t.dir * cfg.loss_pct) / 100)), target: r2(entry * (1 + (t.dir * cfg.profit_pct) / 100)) };
}

/** What the margins mean on a ₹1,000 stock with this account, and why they could never pass the gate, if so. */
function marginExample(cfg, day, equity = 10000) {
  const t = withMargins({ kind: 'stock', dir: 1, entry: 1000, lot: 1 }, { ...cfg, exit_mode: 'percent', buy_rule: 'strength' });
  const { qty } = size(t, { equity, cash: equity, cfg, day });
  const { loss, gain } = outcome('stock', 1, qty || 1, t.entry, t.stop, t.target, day);
  const rr = r2(gain / loss);
  const cost = (loss - (t.entry - t.stop) * (qty || 1)) / loss;
  const problem = rr < cfg.min_rr ? `After charges, a ${cfg.profit_pct}% profit is only ${Math.max(0, rr)}× a ${cfg.loss_pct}% loss, and your limit asks for ${cfg.min_rr}×, so no trade would ever pass. Raise the profit, lower the loss, or lower that limit.`
    : cost > cfg.max_cost_share ? `Charges would eat ${Math.round(cost * 100)}% of a ${cfg.loss_pct}% loss, over your limit of ${Math.round(cfg.max_cost_share * 100)}%, so no trade would ever pass. Use a larger loss margin.` : null;
  return { qty, value: r2(qty * t.entry), gain, loss, rr, problem };
}

/** What one share takes from the wallet: no leverage, and room for the charges. With the full wallet a ₹500 share fits ₹500; the few paise of charges come out of the intraday margin. */
const unitCost = (t, cfg) => (cfg.full_wallet && t.kind === 'stock' ? t.entry : t.entry * (1 + SLIPPAGE[t.kind]) * 1.002);

/**
 * t: { kind: stock|option, dir, entry, stop, target, lot }. equity and cash in rupees.
 * The largest quantity whose full loss at the stop fits the budget and whose price fits one share of the wallet
 * (equity / slots), or 0. With prefer 'strong' a single unit may cost more than that share, if the cash is there.
 */
function size(t, { equity, cash, cfg, day }) {
  const budget = (equity * (cfg.budget_pct ?? riskPct(cfg))) / 100;
  const lot = t.lot || 1;
  const perUnit = Math.abs(t.entry - t.stop);
  if (!(perUnit > 0) || !(t.entry > 0)) return { qty: 0, budget };
  const unit = unitCost(t, cfg);
  const affordable = Math.min(cash, Math.max(equity / slots(cfg, equity), cfg.prefer === 'strong' ? unit * lot : 0)) / unit;
  let lots = Math.max(0, Math.floor(Math.min(budget / perUnit, affordable) / lot));
  while (lots > 0 && outcome(t.kind, t.dir, lots * lot, t.entry, t.stop, t.target, day).loss > budget) lots--;
  return { qty: lots * lot, budget };
}

/**
 * The whole gate. s: { cfg, equity, cash, day, minute, marketOpen, live, enabled, killed, firstEntry, lastEntry,
 * tradesToday, lossesInRow, dayPnl, weekPnl, dayWorst, weekWorst (if every open stop is hit), openPositions, busySymbols, usedSignals, now }.
 * quote is null in the first pass (before Claude); then only quote-free checks run.
 */
function evaluate(t, s, quote) {
  const checks = [];
  const check = (name, ok, detail) => checks.push({ name, ok: Boolean(ok), detail });
  const rs = v => `₹${Math.round(v).toLocaleString('en-IN')}`;
  const { cfg } = s;
  check('Agent switched on', s.enabled && !s.killed, s.killed ? 'The emergency stop is on' : s.enabled ? 'On' : 'Off');
  check('NSE stock', t.kind === 'stock', 'Real orders are for NSE stocks only');
  check('Live data', s.live, s.live ? 'Zerodha connected' : 'No live Zerodha data');
  check('Trading time', s.marketOpen && s.minute >= s.firstEntry && s.minute <= s.lastEntry, 'New trades only 09:30 to 14:45 on a trading day');
  check('Trades today', s.tradesToday < cfg.max_trades, `${s.tradesToday} of ${cfg.max_trades}`);
  check('Losses in a row', s.lossesInRow < cfg.max_losses, `${s.lossesInRow} of ${cfg.max_losses}`);
  check('Room for another stock', s.openPositions < slots(cfg, s.equity), `${s.openPositions} of ${slots(cfg, s.equity)} held`);
  check('Not a repeat', !s.usedSignals.has(t.id) && !s.busySymbols.has(t.symbol), cfg.retrade ? 'Not held now, and a new signal' : 'One trade per symbol a day');

  const tries = s.failed?.get(t.key) || 0;
  check('Orders accepted', tries < 2, `${tries} orders today bought nothing`);

  let { entry } = t;
  if (quote) {
    entry = t.dir > 0 ? quote.ask : quote.bid;
    const mid = (quote.ask + quote.bid) / 2;
    const spread = quote.bid > 0 && quote.ask > 0 ? (quote.ask - quote.bid) / mid : Infinity;
    check('Fresh price', s.now - quote.receivedAt <= MAX_QUOTE_AGE && s.now - quote.tradedAt <= MAX_TRADE_AGE, `Last traded ${Math.max(0, Math.round((s.now - quote.tradedAt) / 1000))} s ago`);
    check('Narrow spread', spread >= 0 && spread <= MAX_SPREAD[t.kind], Number.isFinite(spread) ? `${(spread * 100).toFixed(2)}%, limit ${(MAX_SPREAD[t.kind] * 100).toFixed(2)}%` : 'No buyers or no sellers');
    check('Away from the price band', !quote.lower || !quote.upper || (entry > quote.lower * 1.01 && entry < quote.upper * 0.99), `Band ${quote.lower ?? '—'} to ${quote.upper ?? '—'}`);
    check('Not chasing', t.dir * (entry - t.entry) <= MAX_CHASE_R * Math.abs(t.entry - t.stop), `Signal ${t.entry}, now ${entry}`);
  }
  if (t.kind === 'stock' && t.strategy !== 'manual') check('Under your price limit', underLimit(entry, cfg), `${entry}, buys only under ₹${cfg.max_price}`);
  const sane = t.dir * (entry - t.stop) > 0 && t.dir * (t.target - entry) > 0;
  check('Stop and target', sane, `Stop ${t.stop}, target ${t.target}`);

  const priced = { ...t, entry };
  const dayLimit = (s.dayStartEquity * cfg.daily_loss_pct) / 100;
  const weekLimit = (s.weekStartEquity * cfg.weekly_loss_pct) / 100;
  const fit = withinRoom(cfg, s.equity, dayLimit + (s.dayWorst ?? s.dayPnl), weekLimit + (s.weekWorst ?? s.weekPnl));
  const { qty, budget } = sane ? size(priced, { ...s, cfg: fit }) : { qty: 0, budget: (s.equity * riskPct(cfg)) / 100 };
  const lot = t.lot || 1;
  const one = sane ? outcome(t.kind, t.dir, lot, entry, t.stop, t.target, s.day) : { loss: 0, gain: 0 };
  check('Fits the risk budget', qty > 0, qty ? `${qty} for ${rs(budget)} of risk` : `${t.kind === 'option' ? `One lot of ${lot}` : 'One share'} costs ${rs(entry * lot)} and risks ${rs(one.loss)}; the budget is ${rs(budget)} and cash ${rs(s.cash)}`);
  const o = qty ? outcome(t.kind, t.dir, qty, entry, t.stop, t.target, s.day) : one;
  const gross = Math.abs(entry - t.stop) * (qty || lot);
  const cost = o.loss - gross;
  check('Charges are small enough', o.loss > 0 && cost <= cfg.max_cost_share * o.loss, `${rs(cost)} of the ${rs(o.loss)} at risk`);
  const rr = o.loss > 0 ? r2(o.gain / o.loss) : 0;
  check('Reward for the risk', rr >= cfg.min_rr, `${rr}, needs ${cfg.min_rr}, after charges`);
  check('Daily loss limit', s.dayPnl > -dayLimit && -(s.dayWorst ?? s.dayPnl) + o.loss <= dayLimit + 0.01, `Today ${rs(s.dayPnl)}, limit ${rs(-dayLimit)} if this trade and every open one hit their stops`);
  check('Weekly loss limit', s.weekPnl > -weekLimit && -(s.weekWorst ?? s.weekPnl) + o.loss <= weekLimit + 0.01, `This week ${rs(s.weekPnl)}, limit ${rs(-weekLimit)} if this trade and every open one hit their stops`);
  return { approved: checks.every(c => c.ok), qty, entry, risk: o.loss, reward: o.gain, rr, checks };
}

/**
 * How many stocks to hold at once with this wallet: 4 at ₹500, 5 at ₹1,000, 7 from ₹1,800, never over the user's
 * max_open. More slots in a small wallet leave each too little for even one share, and so fewer trades.
 */
const slots = (cfg, equity) => cfg.full_wallet ? 1 : Math.min(cfg.max_open || 1, equity < 400 ? 3 : 4 + Math.floor(equity / 600));

/** The most one trade may lose, in % of the wallet. */
const riskPct = cfg => (cfg.full_wallet ? cfg.daily_loss_pct : cfg.risk_pct);

/**
 * cfg for one more trade: its risk also has to fit what is left under the daily and weekly loss limits if every open
 * stop is hit, so little room means fewer shares and not no trade. dayRoom and weekRoom in rupees.
 */
const withinRoom = (cfg, equity, dayRoom, weekRoom) => (equity > 0 ? { ...cfg, budget_pct: Math.min(riskPct(cfg), (Math.max(0, Math.min(dayRoom, weekRoom)) / equity) * 100) } : cfg);

/** Whether the trader may buy at this price by itself. */
const underLimit = (price, cfg) => price < cfg.max_price;

/** The smallest wallet that can buy one share of t within the risk budget. */
function walletFor(t, cfg, day) {
  const { loss } = outcome(t.kind, t.dir, 1, t.entry, t.stop, t.target, day);
  const unit = unitCost(t, cfg);
  let n = 1;
  if (!cfg.full_wallet && cfg.prefer !== 'strong') while (n < cfg.max_open && slots(cfg, unit * n) > n) n++;
  return Math.ceil(Math.max((loss * 100) / riskPct(cfg), unit * n));
}

module.exports = { riskPct, slots, withinRoom, walletFor, underLimit, ownExits, DEFAULTS, LIMITS, SLIPPAGE, evaluate, size, outcome, withMargins, marginExample };
