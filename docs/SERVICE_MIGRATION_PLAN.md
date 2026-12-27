# Service map

The specification's services, and the module that does each job. The app stays one process; every boundary below is a module with a small interface.

| Service in the specification | Module | Notes |
|---|---|---|
| broker_adapter | `src/zerodha/` | Read only except for the AI Trader's own order path, enforced in the transport |
| market_data | `src/zerodha/mcp-client.js`, `src/engine/live-path.js` | One paced queue, retry after refusals |
| instrument_service | `src/radar/contracts.js` | Lot size, expiry and strikes from Kite's daily list |
| options_analytics | `src/radar/options.js` | Black-Scholes; implied volatility from the premium |
| technical_analysis | `src/radar/analysis.js` | VWAP, ATR, structure, order blocks, gaps, liquidity |
| signal_engine | `src/agent/signals.js` | Versioned, finished candles only |
| claude_service | `src/agent/claude.js` | Picks one offered setup or none, in a fixed shape |
| risk_engine | `src/agent/risk.js` | Runs before Claude and again on a fresh quote |
| execution_service, portfolio_service | `src/agent/agent.js` | An order needs its own approved risk record |
| live_broker | `src/agent/broker.js` | Real intraday stock orders at Zerodha; replaced the paper broker on 27 Dec 2026 |
| journal_service | `src/agent/store.js` | Decisions, risk checks and events cannot be changed or deleted |
| backtest_service | `src/agent/backtest.js`, `scripts/backtest-agent.js` | Same rules and sizing as live |
| notification_service | `src/radar/alerts.js` | Bell, desktop, Telegram |
| monitoring_service | `src/agent/agent.js`, `/app/trader` | Feed loss, errors, emergency stop |

## Phases

| Phase | State |
|---|---|
| 0 Audit | Done: [REPOSITORY_AUDIT.md](REPOSITORY_AUDIT.md) |
| 1 to 6 Data, signals, risk, broker, Claude, backtest, dashboard | Done, covered by `test/agent.test.js` |
| 7 Paper forward test | Skipped by the owner, who chose real money on 27 Dec 2026 |
| 8 Live readiness | Built and tested against a fake exchange only. The backtest lost money |
