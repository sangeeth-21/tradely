# Repository audit: india-trader-skill

Audited on 27 December 2026 at commit `cd9767f` of [nawed1111/india-trader-skill](https://github.com/nawed1111/india-trader-skill) (MIT), against the import and upgrade specification.

## What it is

Eleven Claude skills (`bharat-*`), each a folder with a `SKILL.md` and standard-library Python scripts. There is no server, database, dashboard or scheduler: state is JSON files in a `trader/` folder. Every skill carries its own copy of `india/india.py` (clock, holidays, symbols, charges, option maths).

**Tests:** 433, of which 431 passed here. `test_repo` failed because running the tests left a `.pytest_cache` folder. `test_entry … test_still_busy_is_one_plain_error` depends on the date: its example day is now older than Yahoo's 60-day limit.

## Findings

| Area | What exists | Evidence | Gap | What we did |
|---|---|---|---|---|
| Claude skills | 11 skills, used by hand in Claude Code | `bharat-*/SKILL.md` | Nothing runs by itself | Agent loop in this app, `src/agent/agent.js` |
| Zerodha login | Through a self-hosted `kite-mcp-server` | `tools/setup-trader.sh` | Needs Go and a paid Kite app | Kept this app's existing hosted login |
| Live market data | Yahoo Finance polling | `bharat-entry/entry.py` | Unofficial, no order book | Kept this app's Zerodha quotes and depth |
| Options | Black-Scholes, daily bhavcopy | `india.py` `bs_price`, `parse_bhavcopy` | No live chain | Kept `src/radar/options.js` on live quotes |
| Signals | Opening-range breakout, flags, bounces | `bharat-scanner/scan.py` | Not joined to order blocks | Breakout rule reused in `src/agent/signals.js` |
| Risk | About 80 tests, entry window, cost share | `bharat-risk/check.py` | Limits run only when the skill is called | Rewritten as a gate every order must pass, `src/agent/risk.js` |
| Charges | Zerodha rates, checked 2026-11-04 | `india.py` `RATES` | None | Ported to `src/agent/fees.js` |
| Paper trading | A local ledger | `bharat-broker/ticket.py` | No order book or partial fills | `src/agent/broker.js` |
| Backtest | Replays one setup at a time | `bharat-timemachine/timemachine.py` | No account-level test | `src/agent/backtest.js` |
| Journal, dashboard | None | | | SQLite tables and `/app/trader` |

## Security

- The base repository can place live orders once its `EXCLUDED_TOOLS` line is removed. That part was **not** imported.
- Zerodha's **hosted** server, which this app uses, also offers order and GTT tools (after an approval step). `assertReadOnly` in `src/zerodha/mcp-transport.js` now refuses every call that could change the account.
- Claude runs with no tools, no MCP servers and an environment without broker keys (`src/agent/claude.js`).
- The dashboard listens on this computer only and refuses requests from other sites. It has no user login, so do not expose it to a network.

## Not done

- **Live trading:** added on 27 Dec 2026 at the owner's request, see the README. No real order had been tested by then.
- **Event and results calendar, India VIX:** no reliable feed is connected.
- **Option backtests:** Kite does not serve prices of expired contracts.
- **2027 holidays:** taken from broker calendars that agree, not from NSE's circular. Check them when it is out.
- **8 to 12 weeks of paper results:** skipped by the owner.
