'use strict';

/**
 * The chat with Claude about the AI Trader. Claude reads the same facts the AI Trader page shows and answers in
 * words. It cannot change anything: a change it suggests comes back as a proposal, and only the user's own click
 * sends that through the normal settings checks. It has no way to buy or sell.
 */
const MAX_MESSAGES = 60; // from the user, a day
const MAX_LENGTH = 1000;
const REMEMBER = 12; // earlier messages Claude sees
const FIELDS = ['profit_pct', 'loss_pct', 'trader_on'];

const SYSTEM = `You are Claude, the AI Trader inside Tradely, a site for India's NSE. You talk with its owner about what the trader is doing.
Everything you know is in "facts" (the live state of the site) and "conversation". Never invent a price, trade, balance or result; if the facts do not hold the answer, say so.
How the trader works: every 5 minutes from 09:30 to 14:45 code looks for stocks to buy. It can hold up to max_open stocks at the same time and shares the wallet out between them; with full_wallet true it instead puts the whole wallet in one stock, as many shares as the money buys, and buys the next after a sale. With buy_rule "strength" it buys rising stocks whose strength is over min_strength, whose price is under max_price rupees and that fit the risk limits, without asking you: with prefer "cheap" the lowest price first, in as many shares as one stock's part of the wallet allows, with "strong" the highest strength first; with "mix" it takes those and also upward breakouts ("mixshort": downward ones too, sold short); with "breakout" code takes the first close beyond the opening range on volume with strength 60 or more, buying upward breaks and selling short downward ones, always with the setup's own stop and target instead of the margins; with "claude" you pick one setup or none. Every 15 minutes you review the open positions and may close any of them early. Code sells at the target or the stop by itself. next_buy holds the next stock in line, what the trader waits for, and why each strong stock is not bought: use it when the owner asks why nothing was bought. All trades use the real money in the owner's Zerodha account, in NSE stocks, within the day. After a buy, a stop-loss order waits at Zerodha itself. The trader works only when it is switched on, Zerodha is logged in (its login ends every morning) and the owner has allowed its orders, by the Zerodha developer login in Settings (also needed every morning) or on Zerodha's own page (orders_allowed).
exit_mode "percent" means a stock is sold when its price has moved profit_pct in the trade's favour or loss_pct against it. "plan" means the setup's own stop and target.
You cannot change settings, buy or sell. When the owner asks to change the profit margin, the loss margin, or to turn the trader on or off, fill "proposal" with only the values they asked for (null for the rest) and tell them to press the button below your message. Otherwise proposal is null. For anything else, name the page where they can do it: AI Trader or Settings. The emergency stop is on the AI Trader page.
Never promise or predict a profit. past_test holds how these rules did on past prices; mention it when the owner expects sure gains.
Answer in the owner's language, in short plain sentences without markdown. Amounts are in rupees, times are Indian time.`;

const nullable = type => ({ type: [type, 'null'] });
const SCHEMA = {
  type: 'object', additionalProperties: false, required: ['reply', 'proposal'],
  properties: {
    reply: { type: 'string' },
    proposal: { anyOf: [{ type: 'null' }, { type: 'object', additionalProperties: false, required: FIELDS, properties: { profit_pct: nullable('number'), loss_pct: nullable('number'), trader_on: nullable('boolean') } }] },
  },
};
const bad = (msg, status = 400) => Object.assign(new Error(msg), { status });

class AgentChat {
  constructor(agent) {
    this.agent = agent;
    agent.store.db.exec(`CREATE TABLE IF NOT EXISTS agent_chat (id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, role TEXT NOT NULL, text TEXT NOT NULL, proposal TEXT)`);
  }

  messages(limit = 40) {
    return this.agent.store.all('SELECT * FROM agent_chat ORDER BY id DESC LIMIT ?', limit).reverse().map(m => ({ ...m, proposal: m.proposal ? JSON.parse(m.proposal) : null }));
  }

  facts() {
    const { agent } = this;
    const s = agent.status();
    const time = t => (t ? new Date(t).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', hour12: false }) : null);
    const trade = t => ({ instrument: t.label, side: t.dir > 0 ? 'bought' : 'sold short', quantity: t.qty, in_at: t.entry, stop: t.stop, target: t.target, opened: time(t.opened_at), why: t.why });
    const { settings: c, accounts: a } = s;
    const past = agent.backtest();
    const buys = agent.nextBuys();
    const log = agent.log(20);
    return {
      now: time(agent.now()), trader_on: s.enabled, emergency_stop: s.killed, doing_now: s.activity, problem: s.blocked || s.claude_error,
      market: { open: s.market.open, [s.market.open ? 'closes' : 'opens']: time(s.market.next), new_trades: s.market.entries, everything_sold_by: s.market.flat_by },
      zerodha: { connected: a.zerodha.connected, orders_allowed: a.zerodha.orders_allowed, balance: a.zerodha.funds ? { total: a.zerodha.funds.net, cash: a.zerodha.funds.cash } : null },
      account: s.account, results: { ...s.stats, curve: undefined }, limits_in_rupees: s.limits,
      next_buy: { stock: buys.next?.symbol || null, if_none: buys.next ? null : buys.why_none, waiting_for: buys.waiting, strong_stocks: buys.list.slice(0, 8).map(x => ({ stock: x.symbol, price: x.price, strength: x.score, why_not: x.why })) },
      settings: { buy_rule: c.buy_rule, min_strength: c.min_strength, max_price: c.max_price, full_wallet: c.full_wallet, prefer: c.prefer, buy_same_stock_again_today: c.retrade, exit_mode: c.exit_mode, profit_pct: c.profit_pct, loss_pct: c.loss_pct, risk_pct: c.risk_pct, max_trades: c.max_trades, max_open: c.max_open, max_losses: c.max_losses },
      open_positions: s.open.map(t => ({ ...trade(t), price_now: t.last, result_now: t.pnl })),
      finished_trades: agent.history().slice(0, 10).map(t => ({ ...trade(t), out_at: t.exit, closed: time(t.closed_at), how_it_ended: t.exit_reason, result_after_charges: t.net })),
      latest_events: log.events.map(e => ({ at: time(e.at), what: e.text })),
      past_test: past.margins ? { from: past.from, to: past.to, note: 'the code rules alone, after charges, on 10000 rupees; margins not listed were not tested', rules: past.margins.map(r => ({ profit_pct: r.profit_pct, loss_pct: r.loss_pct, trades: r.all.n, result: r.all.net, won_pct: r.all.win })) } : null,
    };
  }

  async send(value) {
    const text = String(value ?? '').trim();
    if (!text) throw bad('Write a message first.');
    if (text.length > MAX_LENGTH) throw bad(`Keep a message under ${MAX_LENGTH} characters.`);
    if (this.busy) throw bad('Claude is still answering your last message.', 409);
    const { agent } = this;
    const { store } = agent;
    const since = Date.parse(`${agent.clock().day}T00:00:00+05:30`);
    if (store.all(`SELECT COUNT(*) AS n FROM agent_chat WHERE role = 'user' AND at >= ?`, since)[0].n >= MAX_MESSAGES) throw bad(`That was ${MAX_MESSAGES} messages today. The chat opens again tomorrow, and the trader carries on.`, 429);
    this.busy = true;
    try {
      const conversation = [...this.messages(REMEMBER).map(m => ({ from: m.role === 'user' ? 'owner' : 'you', text: m.text })), { from: 'owner', text }];
      const a = await agent.ask({ model: agent.settings.model, system: SYSTEM, schema: SCHEMA, input: { facts: this.facts(), conversation } });
      const reply = String(a.output.reply || '').trim();
      if (!reply) throw new Error('Claude gave an empty answer. Try again.');
      const p = Object.fromEntries(FIELDS.filter(k => a.output.proposal?.[k] !== null && a.output.proposal?.[k] !== undefined).map(k => [k, a.output.proposal[k]]));
      store.insert('agent_chat', { at: agent.now(), role: 'user', text, proposal: null });
      store.insert('agent_chat', { at: agent.now(), role: 'claude', text: reply, proposal: Object.keys(p).length ? JSON.stringify(p) : null });
      return { messages: this.messages() };
    } catch (err) {
      throw err.status ? err : bad(err.message, 502);
    } finally {
      this.busy = false;
    }
  }

  /** The user pressed the button under a proposal: the same checks as the settings form. */
  apply(id) {
    const m = this.messages().find(x => x.id === Number(id) && x.proposal);
    if (!m) throw bad('That suggestion is no longer there. Ask again.', 404);
    const { trader_on: on, ...margins } = m.proposal;
    if (Object.keys(margins).length) this.agent.updateSettings({ ...margins, exit_mode: 'percent' });
    if (on !== undefined) this.agent.setEnabled(on);
    this.agent.store.update('agent_chat', m.id, { proposal: null });
    return { messages: this.messages(), status: this.agent.status() };
  }
}

module.exports = { AgentChat, MAX_MESSAGES };
