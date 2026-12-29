# Tradely — Order Block & Order-Flow Terminal

A free, open-source ([MIT](LICENSE)) local alternative to [order-block.com/app/orderblock](https://order-block.com/app/orderblock) — a self-hosted Node.js service and real-time **Order Block Terminal** (`http://localhost:4600`) that monitors **218 NSE F&O stocks** during NSE market hours (`09:15–15:30 IST`), blends **Tredye Order Flow** (`cvd`, `poc`, `buildup`, 3m profiles) with **Upstox live quotes, depth, intraday candles & WebSocket V3 ticks**, and detects actionable **Order Blocks (`₹bot–top`)**.

> **Manual Review Only:** This project is for market research and manual chart review. It **never places orders** and is not financial advice.

---

## Preview

![Order Block Terminal Walkthrough](docs/demo.gif)

_Captured live from the running dashboard: overview, hover inspector (bull and bear), Setup Score sort, Bullish and Bearish views, and light mode. Regenerate with `npm run preview`._

<details>
<summary>Static screenshots (Dark Mode Inspector, Light Mode)</summary>

| Dark Mode (Hover Inspector &amp; OB Zone) | Light Mode |
| :---: | :---: |
| ![Order Block Terminal Dark Mode](docs/preview-dark.jpg) | ![Order Block Terminal Light Mode](docs/preview-light.jpg) |

</details>

---

## Features

- **Try Immediately Offline (`npm run demo`):** Built-in NSE sample dataset (`data/sample-fixture.js`) so anyone can explore the terminal without a Zerodha account.
- **Home dashboard (`/`):** Market depth, top 3 bullish and bearish setups with their candles and zones, sector flow and market lean, all from the same snapshot as the terminal.
- **Radar pages (Board, MCX, Charts, X-Ray):** every F&O stock, NIFTY, BANKNIFTY and 20 MCX futures scored each minute, with charts, an options helper and alerts. Ported from [BlockRadar](https://github.com/fkh786/BlockRadar) (MIT, `src/radar/LICENSE-BlockRadar.txt`) onto the same Zerodha connection.
- **Day Trader:** opening-range breakouts and daily setups across every F&O stock, an exit plan with a share count, 10,000 replays of the rest of the day, and headlines. Adapted for NSE and Zerodha from [day-trader-skill](https://github.com/jakeschincariol/day-trader-skill) (MIT, `src/daytrader/LICENSE-day-trader-skill.txt`). It never places a real order. Headlines come from Google News, whose feed is for personal, non-commercial use only.
- **Automatic deploys:** every push to `main` is tested and then put on the server. See [docs/DEPLOY.md](docs/DEPLOY.md).
- **Claude Code skills:** the 11 original `trader-*` skills are in `.claude/skills/`. They cover US stocks only (New York hours, Yahoo and SEC data) and are separate from the site.
- **Learning, Community and Feedback pages:** Saved setups and feedback stay in the local SQLite database; nothing is sent anywhere.
- **5-Stage Order-Flow Funnel (`/app/orderblock`):** Ranks 218 NSE F&O stocks across 5 confluence signals (`VWAP`, `POC`, `Buy%`, `CVD`, `Book Imbalance`), sector filters, side filters (`All`, `Bullish`, `Bearish`), and 3 ranking modes.
- **Volume-at-Price Tiles:** Each top-20 contender's tile is a real volume profile built from its 5-minute candles (POC, 70% value area, VWAP, Order Block zone), with an aggressive **buy / sell split** per price from the live WebSocket feed. See [Reading the Order Block Tiles](#reading-the-order-block-tiles).
- **Automated Order Block Detection:** Identifies unmitigated Bullish/Bearish Order Blocks on intraday candles with invalidation and proximity scoring (`IN_ZONE`, `RETESTED_HELD`, `UNTESTED`).
- **Zerodha is the only data source:** log in once from Settings; quotes, 5-level depth, candles and futures OI come from Zerodha's Kite MCP server. Orders are never placed.
- **Local SQLite Persistence:** Stores alerts and terminal rule settings locally via Node's built-in `node:sqlite` (`data/tredye-alerts.db`).
- **Light theme:** The whole site is light only, whatever the computer is set to.

---

## Quick Start (No Credentials Required)

### Prerequisites
- **Node.js `>= 22.5`** (required for the built-in `node:sqlite` module)

### Clone, Install & Run Demo

```bash
git clone https://github.com/rohitprasad-code/tredye-noti.git
cd tredye-noti
npm install

# Start with built-in NSE sample data (no API keys needed)
npm run demo
```

Then open **http://localhost:4600** in your browser.

---

## Available Scripts

| Command | Description |
| :--- | :--- |
| `npm run demo` | Start the terminal on `:4600` using built-in sample data only (`--demo`) |
| `npm start` | Start the live service & dashboard (`node --env-file-if-exists=.env src/index.js`) |
| `npm run dev` | Same as `npm start` for local development |
| `npm run dry-run` | Print a single CLI summary of top setups & alerts and exit (`--dry-run`) |
| `npm test` | Run the test suite (`test/*.test.js`: engine, fixes, order-block backtest and rules, live path, OI build-up, feed health, rule trend, preview capture, radar engine and pages, the AI Trader's risk gate and its orders against a fake Zerodha, .env writes, Zerodha MCP, backtest cache, stock-list fallback, settings, live-feed connection, zone setups, site pages, request pacing, and the Day Trader's scanner, Time Machine and news, the Skills page, the public address, the login page, the Claude login and the database migration — 209 tests) |
| `npm run backtest:ob` | Backtest order-block retests on 3-minute history (`--days 90`, `--offline`); a rerun fetches only the days after the cache ends; see [docs/ORDER_BLOCK_BACKTEST.md](docs/ORDER_BLOCK_BACKTEST.md) |
| `npm run backtest:agent` | Test the AI Trader's rules on the candles `backtest:radar` saved |
| `npm run backtest:radar` | Test the Board's strength score on past sessions (`-- --offline` uses only saved candles) |
| `npm run backtest:trend` | Write each order-block rule's week-by-week results to `data/ob-rule-trend.json` |
| `npm run preview` | Re-capture the README preview from the running dashboard (`docs/demo.gif`, `preview-dark.jpg`, `preview-light.jpg`). Needs the service up, `ffmpeg`, and a Chromium (`CHROME_PATH`, Playwright's cached Chromium, or Google Chrome); about 2 minutes. `--url`, `--out`, `--keep` (keep the raw PNG slides) |
| `npm run next:dev` | Run the standalone Next.js App Router UI shell (`src/app/`) on port `3000` |
| `npm run build` | Build the Next.js App Router frontend (`next build`) |

> **Note:** `npm start` / `npm run demo` serves the complete Express backend, API endpoints, and terminal UI at `http://localhost:4600`.

---

## Pages & Navigation

- **`/` — Home:** Market depth, top setups, sectors, market lean and shortcuts.
- **`/app/orderblock` — Order Block Terminal:** A top bar with the session state over the framed terminal (`/app/orderblock/terminal`), and a countdown card from 09:00 until the first rankings at 09:16. Live F&O flow funnel, sector & side filters (`All`, `Bullish`, `Bearish`), 3 sort modes, candlestick & Order Block cards, hover inspector.
- **`/app/board` — Board:** stocks with a clear direction, strongest first, with zone, support, resistance and tags. "Flow agrees" means the Order Block terminal reads the same side.
- **`/app/mcx` — MCX:** near-month commodity futures; each rolls to the next month 3 days before expiry.
- **`/app/charts?s=RELIANCE` — Charts:** 5-minute, 15-minute and 1-hour candles with order blocks, VWAP and levels, and an options helper.
- **`/app/xray` — X-Ray:** every stock by move and setup strength, sector averages and breadth.
- **`/app/daytrader` — Day Trader:** find a setup, plan the trade, and replay the rest of the day from the stock's own past candles.
- **`/FTT` — FTT Signals:** a site of its own with a sidebar. A crew of seven practice bots trades 5-minute up or down moves of Bitcoin and Ethereum on Binance's public prices. The best tested bots give each coin's signal, one at a time, with live candles, buy and end times and a log that scores every trade. Every bot's own trades are scored too. `npm run backtest:ftt` learns the weights on 2023 to mid-2025, picks the bots that may lead on later months and measures them on months they never saw. It places no order and is not linked to a trading platform. Claude answers with the four `ftt-*` skills.
- **`/app/skills` — Skills:** The Claude skills on this computer, and six NSE trading skills (`src/skills/catalog/`) to install into `.claude/skills`. The AI Trader gets the text of the ones switched on; the risk limits stay in code.
- **`/app/trader` — AI Trader:** Claude trades with the real money in the Zerodha account: balance, open position, market hours, every decision and risk check, the full trade history, and the test on past prices.
- **`/app/learning` — Learning:** Six short lessons and a position-size calculator.
- **`/app/community` and `/app/feedback`:** Save setups to copy into your own group, and keep a list of problems and ideas. Both stay on this computer.
- **`/app/settings` — Settings:** Zerodha login and connection status, **Display & Ambient FX**, and **Alerts** (zone, trap and top-5 alerts, sound, desktop pop-ups, optional Telegram), and **Terminal Rules** (poll interval, Top-N, min confluence signals, OB proximity %, confirm polls, min price, watchlist, ignore list).

---

## Connecting Zerodha

1. Open **http://localhost:4600/app/settings** and click **Log in with Zerodha**.
2. Approve the login on Zerodha's page. You return to the app and prices load at once.

Zerodha ends the session from time to time. Home and Settings then say so, and one more login resumes it.

- **Stock list:** every NSE stock with live futures (about 220). Names and sectors come from `src/market/fno-sectors.json`.
- **Request pacing:** the hosted server refuses clients that ask too often (about 100 requests a minute brought HTTP 429), so requests go through one queue: at most one a second, quotes first, slower after a refusal. Quotes refresh every 10 s. The first load of a session takes about 4 minutes for all candles and about 8 more for futures OI; the biggest movers come first, and both are saved in `data/`.
- **Not logged in:** the app shows 10 built-in sample stocks, clearly marked **SAMPLE**.
- **Own server:** `ZERODHA_MCP_URL`, `ZERODHA_MCP_TRANSPORT` and `ZERODHA_MCP_COMMAND` / `ZERODHA_MCP_ARGS` in `.env` point the app at a self-hosted `kite-mcp-server` (not paced).
- **Backtest:** `npm run backtest:ob -- --provider zerodha-mcp`.

The older Upstox and Tredye clients are still in `src/` for the tests and the offline backtest, but the app does not use them. Notes about them further down describe that older code.

---

## The AI Trader (real money)

Every finished 5-minute candle from 09:30 to 14:45, code buys rising NSE stocks priced under ₹300 ("Buy only stocks under" in the settings; the Buy button on the Board is not bound by it) whose strength is over 65, and first closes above the 09:15 to 09:30 range (breakouts, strength 60 or more, with their own stop and target), that fit the risk limits, the cheapest first and in as many shares as one stock's part of the wallet allows (the settings can put the strongest first instead). A stock that was sold can be bought again the same day. Claude is not asked before a buy; it reviews the open position every 15 minutes and may close it early. A fresh price and the whole risk check come right before the order. In the settings, "The same, and sell short too" adds downward breakouts, "Breakouts, up or down" trades only the first close beyond the 09:15 to 09:30 range (it also sells short), and "Claude picks a setup, or none" brings back the older rule. **Next buy** on the AI Trader page shows the stock in line and why each other strong stock is not bought. **It trades the real money in the connected Zerodha account and can lose it.**

- **Three switches, all needed:** `LIVE_TRADING_ENABLED=true` in `.env` (on one computer only, so two copies never trade the same account); the owner switching the trader on and confirming real money; and the Zerodha developer login.
- **Zerodha developer (Kite Connect):** orders go through Zerodha's official API with your own developer app (`src/zerodha/kite-connect.js`). Settings lists the steps: create the app, set its redirect URL, list the server's fixed IP, paste the key and secret. The free Personal plan includes orders; prices keep coming from the other login. Both logins end every morning, and the second follows the first by itself. "Send a test order" checks the path with an order that should not trade.
- **Buying:** an intraday (MIS) limit order that fills at once or is cancelled, never more than 0.1% above the approved price.
- **Selling:** after each buy a stop order waits at Zerodha itself, so it works even if this app is down. At the profit margin, at 15:15, or on request, that same order is changed to sell now, so a position cannot be sold twice.
- **Lost answers:** every order carries a tag. An order without an answer is looked up in Zerodha's order book and never sent again.
- **What it does not do:** options, positions overnight, averaging down, or borrowing.
- **Claude account:** connect it under Settings, Claude. “Log in with Claude” uses Claude Code's own login: open the page, approve, paste the code back. Or add an API key from platform.claude.com where Claude Code is not installed (checked first, then saved to `.env`). The model is Opus 5.6 unless you choose Sonnet 5.6. It asks at most 80 short questions a day for trades.
- **Wallet, buys and sells:** Home and the AI Trader page show the Zerodha wallet and every buy and sell with its result.
- **No approvals:** while switched on it starts by itself at 09:30 on each trading day. Zerodha ends its login every morning; if nobody has logged in by 08:30, one alert says so.
- **Your margins:** set “Sell in profit at” and “Sell in loss at” on Home or the AI Trader page. A stock is sold when its price has moved that far from the price paid (checked every 2 seconds). A pair that could never pass the risk limits is refused with the reason. `npm run backtest:agent` tests five pairs on past prices.
- **Chat:** the green button on every page asks Claude about the trader (up to 60 messages a day). Claude can suggest new margins or switching the trader on or off, but only your click applies it. The chat cannot trade.
- **Limits at the start:** the Zerodha wallet, 1% risk per trade, 2% a day, 5% a week, 10 trades a day, up to 7 stocks at the same time (4 with ₹500, 5 with ₹1,000), a stop after 5 losses in a row, no leverage, nothing overnight. When little is left under the loss limit it buys fewer shares.
- **Trades a day:** the aim is 7 or more, but no trade is forced. In the past test there were about 7 a day from a ₹2,000 wallet, 5 to 6 with ₹1,000 and about 4 with ₹500.
- **Past test:** over 52 sessions, stocks under ₹300, rising stocks and upward breakouts together turned ₹10,000 into ₹9,902 after charges (376 trades, 57% won). With short selling as well it was ₹10,089, and with rising stocks alone ₹9,630. The second half lost money in all of them. Claude's early exits and futures positions are not part of that test.

See [docs/REPOSITORY_AUDIT.md](docs/REPOSITORY_AUDIT.md) and [docs/SERVICE_MIGRATION_PLAN.md](docs/SERVICE_MIGRATION_PLAN.md).

---

## How accurate is the strength score?

Tested on 220 stocks over 51 sessions (12 Oct to 24 Dec 2026), 27,097 readings: price moved the predicted way one hour later **50.2%** of the time, and 50.7% for scores of 60 and up. Limit orders at the zones averaged **−0.20× the risk** after costs. That is a coin toss, so the score is a way to find stocks to look at, not a prediction. Futures positions and order flow are not part of this test, because their history is not available. `npm run backtest:radar` repeats it on newer data.

---

## Optional: macOS Background Service (`launchd`)

Run the terminal continuously: it starts at login and launchd restarts it within seconds if it crashes or is killed (at most once every 15 s, so a crash loop cannot spin). On a restart (`SIGTERM`) or Ctrl-C it closes its broker feeds properly before exiting, so the broker frees the connection at once rather than holding it as a dropped one.

1. Copy `scripts/com.tredye.alerts.plist.example` to `~/Library/LaunchAgents/com.tredye.alerts.plist`.
2. Replace `/path/to/tredye-noti` with your checkout's path (and the node path if `command -v node` differs).
3. Stop any server you started by hand (port 4600 must be free), then load it:
   ```bash
   launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.tredye.alerts.plist
   ```

| Task | Command |
| :--- | :--- |
| Status (state, pid, restarts) | `launchctl print gui/$(id -u)/com.tredye.alerts` |
| Restart (e.g. to load new server code) | `launchctl kickstart -k gui/$(id -u)/com.tredye.alerts` |
| Stop and unload | `launchctl bootout gui/$(id -u)/com.tredye.alerts` |
| Logs | `tail -f data/service.out.log data/service.err.log` |

Today's live candles are saved in `data/live-candles/`, so a restart picks up where it left off without re-fetching the day from Upstox.

---

## Ranking Modes, Flow Scoring & Order Blocks

For full formulas and examples, see [docs/ORDER_FLOW_RANKING.md](docs/ORDER_FLOW_RANKING.md). For how order-block retests actually performed on 3 months of history (and which block traits matter), see [docs/ORDER_BLOCK_BACKTEST.md](docs/ORDER_BLOCK_BACKTEST.md).

1. **5-Signal Confluence Check (`src/engine/flow.js`):**
   - `LTP > VWAP`
   - `LTP > POC` (Point of Control)
   - `Buy% > 50%`
   - `CVD > 0` (Cumulative Volume Delta)
   - `Book Imbalance > 0` (live Upstox `tbq`/`tsq` or `depth` levels)
2. **Strength Score (`0–100`):**
   Weights confluence agreement (`40%`), buy/sell dominance (`20%`), P90-normalized rupee CVD (`15%`), order-book imbalance (`10%`), and VWAP extension (`15%`).
3. **Setup Score (`0–100`):**
   Combines **60% Flow Strength**, **20% Price Momentum** (`|chgPct|` up to 5%), and **20% Aligned Order Block Proximity** (`IN_ZONE` = 20, `RETESTED_HELD <= 0.5%` = 17, `UNTESTED <= 0.5%` = 15, `<= 1.5%` = 10, active = 5), scaled by the block's **quality** (below).
4. **Terminal Sort Modes (`/app/orderblock`):**
   - **`Max Gains (Bulls & Bears)`** *(default)* — Pure `|chgPct|` descending (ties broken by `strengthScore` and directional flow).
   - **`Setup Score (Flow + OB)`** — Ranks by `setupScore` (`0–100`).
   - **`Strongest Flow`** — Ranks by `agree` count (`5/5` first) then `strengthScore`.
   - **Live inputs:** when the Tredye feed is not from the current session, the flow inputs only it supplies — **POC**, **CVD** and **buy %** (until the live buy/sell classifier is reliable) — are rebuilt from each stock's own 1-minute Upstox tape (`src/engine/tape-flow.js`: volume-at-price POC, bar tick-rule CVD, up-volume share). VWAP, volume and book imbalance were already live, so both score-based sorts rank on today's data. The snapshot reports `meta.flowSource` (`UPSTOX_TAPE` or `TREDYE`).
   - **On the funnel:** each side's 3 picks under the active sort are named at their lane's end (`#1 TVSMOTOR +3.70%`), and the ladder bars right of NOW show the sort's own measure (|%|, setup score, or agree-then-strength), so they shrink from the top in rank order.
5. **Order Block Detection (`src/engine/orderblocks.js`):**
   - **Bullish OB (Buy Zone):** Last down candle (`close < open`) before a 1–3 candle impulse (`>= 1.8×` average candle range) breaking the prior 7-candle high.
   - **Bearish OB (Sell Zone):** Last up candle (`close > open`) before a 1–3 candle impulse (`>= 1.8×` average candle range) breaking the prior 7-candle low.
   - **Closed candles only:** the still-forming candle is ignored, so a block cannot appear and vanish within the minute. Tredye tuples and Upstox candle objects are both accepted.
6. **Actionable Block Selection** (rules from the [3-month retest backtest](docs/ORDER_BLOCK_BACKTEST.md), `OB_RULES`):
   - **Hard filters:** only blocks within **1.5%** of price and narrower than **2.5 × ATR** are attached to a stock.
   - **Ranking:** status (`IN_ZONE` → `UNTESTED` → `RETESTED_HELD`), then **quality**, then distance. Impulse size (`str`) no longer earns priority.
   - **Quality (0–100):** −10 thin (< 0.5 ATR) or wide (≥ 1.5 ATR) zone · −10 aging (30+ bars) / −25 stale (60+ bars) · −20 `str ≥ 5` / −35 `str ≥ 8` · −15 against session VWAP · −15 after 14:30. Shown as `quality` / `qualityNotes` on each block.
   - **Reference stop:** 0.5 × ATR beyond the zone's far edge.
   - **Alerts:** `IN_ZONE` / `APPROACHING_OB` alerts after 14:30 or against VWAP fire one priority lower with a caution note.
   - **Flow snapshots:** every live in-session poll stores each stock's flow state (`flow_snapshots`, 60-day retention, ~9 KB per poll) so flow + order-block setups can be backtested next.

---

## Zones on the Cards and Popups

`src/engine/zone-setups.js`, from **finished 5-minute candles** only:

- **Block:** the last opposite candle before a candle **closes** beyond an earlier swing or the first 15 minutes' range. The move must leave a gap or travel at least 1.8× the average candle range.
- **Broken:** a finished candle closes through the block's far edge (a wick does not count). The newest block still intact is the current setup; earlier ones stay on the chart, unlabelled. With none intact the card says `NO INTACT ORDER BLOCK`.
- **Levels:** `Z` is the block's near edge and `S1` (bearish: `R1`) sits beyond its far edge. The two levels ahead are untested swings, the day's extreme or the opposing block; the popup says when one is only projected.
- **Nothing is made up on a live list:** stocks without a price are left off the board, and missing candles or OI show as missing. Only the built-in `SAMPLE` uses modelled paths.

Alerts use their own 3-minute detection (`src/engine/orderblocks.js`), so an alert's zone can differ from the card's.

---

## Reading the Order Block Tiles

Each tile in the funnel (top 20 contenders per side) is a **volume-at-price ladder**: one horizontal bar per price level, highest price at the top. Nothing in it is simulated.

| Element | Meaning |
| :--- | :--- |
| **Bar length** | Volume traded at that price today, from the stock's real 5-minute candles (each candle's volume spread evenly across its high–low range). Measured against the stock's own average level, so the scale is the **same on every tile**: full width = 4× an average level. |
| **🟩 Green** | **Aggressive buy** volume — trades that lifted the offer (paid the ask). |
| **🟥 Red** | **Aggressive sell** volume — trades that hit the bid. |
| **⬜ Grey** | Volume whose side is **unknown**: it traded before the live feed started, or it could not be classified. |
| **White bar + `POC`** | Point of Control — the day's busiest price. |
| **Brighter bars + left-edge bracket** | Value area — the band holding 70% of the day's volume. |
| **End tick on a bar** | That level is above 4× average and is capped at full width. |
| **Empty rows** | Prices the stock did not trade today. |
| **Green / red box** | The Order Block zone. **Blue dotted line** = VWAP. **White chip** = LTP. |
| **`NO VOLUME DATA`** | No candles were available for that stock. |

**How to read it:** at a bullish Order Block, mostly **green** rows mean buyers defended the zone; mostly **red** means sellers were hitting it; mostly **grey** means there is not enough classified volume to judge. Hover a tile to see when the split started and what share of the day's volume is classified.

**Hover a ladder row** for its exact numbers: price band, POC / value area / OB tags, volume and × average, aggressive buy / sell, buy %, Δ, and how much of the row's volume has a known side.

### Funnel lanes and the hover card

- **Every lane is the stock's real session path.** One 1-minute tape per stock is built from live Upstox ticks and backfilled from Upstox's 1-minute intraday candles once a day (`src/engine/live-path.js`, saved in `data/live-candles/` so restarts do not re-fetch). Lanes and order blocks use 3-minute candles from it, charts and tiles 5-minute candles — so a lane and its chart are the same data. A lane is modelled only when a stock has no candles from 09:15 yet, and the hover card then says `Path: modelled`.
- **Time (horizontal):** 09:15 → now across the full width while the market is open (the session stretches to fit as the day goes on); the whole session after the close.
- **Height (vertical): % change, each side filling its own space.** The zero line sits at the bullish / bearish split by count (e.g. 123 : 95 gives the bulls 123/218 of the height). The day's highest % touches the top edge and the lowest % the bottom edge; each side is linear, so a lane keeps the shape of its own chart. The two sides have their own px-per-% — read % across sides from the axis labels. After NOW, a short curve hands each lane to its rank row in the ladder.
- **10%+ movers** are highlighted along their real path and labelled with their % at NOW (labels stack when several end close together):
  - **Down 10% or more — amber "event":** `EVENT RISK · NO TRADE`, left out of the picks; each one (up to 3) gets its own event card.
  - **Up 10% or more — cyan "surge":** still an ordinary bullish pick, with a cyan tile outline, a `▲ +10% SURGE` tag on its card and a line in the hover card.
- **Breadth line (white):** (advancers − decliners) ÷ stocks at every 3-minute step from the real paths, around the zero line — above it when more names are up — and named at NOW (`breadth 123↑ 95↓`).
- **Crowd walls (blue):** the day's busiest % levels — where the most stock-minutes were spent, outside the ±0.15% crowd at zero, visited by at least 5 different stocks (or 3%), up to 2 a side. A wall starts when that level first held 40% of its peak crowd and ends with a white dot if the crowd later left; it is labelled with its %. A side with no such level draws none.
- **OI build-up mix:** under the breadth label, a bar splitting the stocks with futures into long build-up · short covering · short build-up · long unwinding (hover it for the counts) — whether the move is new positions or old ones exiting.
- The same live candles feed order-block detection, ATR and outcome tracking.
- **Hover card honesty:** rupee flow and flow signals come from the Tredye feed; when that feed is not from today (and the tape could not stand in) they are greyed with its last-update date. Order-block levels and the full-day chart appear only for the top 20 per side, whose candles are real.

### Live open interest (stock futures)

OI change and the build-up label on every tile, ticket and hover card come from each stock's own futures on Upstox, not the Tredye feed:

- **Contracts:** the near + next-month future of each stock (from the Upstox instrument list), subscribed on the same WebSocket as the stocks. Summing both keeps the change honest in the rollover week, when positions move from one contract to the next.
- **Change:** current OI vs the previous session's official close (Upstox daily candles, which match NSE's bhavcopy). Fetched once per session — one request per contract, ~4 a second, after the tape backfill — and saved in `data/futures-oi/<session>.json`.
- **While trading:** current = live OI from the feed. **After the close:** current = the session's official close OI as soon as Upstox publishes it (re-checked hourly until then). The exchange's live OI drifts from the official figure during the day — SWIGGY's December future on 11 Dec 2026 ended at 126,987,150 live vs 100,754,600 official — so the official figure wins once it exists. The hover card says which one it shows (`live` / `NSE close`).
- **Build-up:** price up + OI up → long build-up · price down + OI up → short build-up · price up + OI down → short covering · price down + OI down → long unwinding.
- Stocks without futures (e.g. IREDA, IEX) show no OI; their label is inferred from price + CVD and greyed as such.

### Stale feed warnings

A dead feed sends nothing, so the page used to keep showing `WS LIVE` and the last prices as if they were current. Now, while NSE is open:

- **Header:** no new market data for 30 s on the WebSocket (150 s when polling) turns the clock amber: `STALLED 42s 13:31:25`. It clears on the next tick.
- **Tiles:** a stock with no trade for 2 minutes gets a `NO TRADE 3m` tab on its tile's top edge (desktop and phone), and its hover card says `no trade for 3m · price is the last trade`. The age comes from the exchange's last-trade time on each tick (`src/engine/feed-health.js`), counted from 09:15 at the earliest, so the previous close never reads as a gap at the open.
- **Why 2 minutes:** on the 1-minute tape (11 and 14 Dec 2026), only 3–4 of 218 stocks a day ever went 2 minutes without a trade (SHREECEM's longest gap: 7 minutes), so the badge marks something unusual, not the market's normal pauses.
- **Silent-socket watchdog** (`src/upstox/client.js`, rule in `src/engine/feed-health.js`): a WebSocket can stay open while the feed behind it dies — on 14 Dec 2026 the stocks ticking per minute fell from 218 to 1 between 14:10 and 14:14 with no close or error, so the reconnect-on-close never fired and prices updated only from the once-a-minute REST poll. Every 10 s in market hours, if fewer than 10% of the subscribed stocks (and fewer than 5) ticked in the last minute, the socket is dropped and reconnected. Each reconnect gets a grace period before it is judged again — 45 s, doubling with every reconnect that brings nothing back (90 s, 180 s, then every 5 min) — so a real exchange halt is not hammered. `/api/upstox/status` shows `wsTickAt` (last WebSocket tick; `lastTickAt` also moves on REST polls), `wsActiveStocks` and `wsSilentReconnects`, plus `wsError` and `wsErrorSince`: why the feed is down and since when, kept until the socket opens again (unlike `lastError`, which the next successful REST call clears).
- **One live-feed connection, and patience when refused** (`src/upstox/client.js`): Upstox allows 2 live-feed connections per user (5 with Upstox Plus), counted across every app, script and device on the account, and refuses any more with HTTP 403. The client opens one connection at a time — the retry timer, the watchdog and the poll can all ask for the feed, but they share a single attempt, and a socket being replaced is always closed first so it never keeps a slot. A dropped connection is retried within seconds; a refused handshake waits 1, 2, 5 and 10 minutes, then every 15, instead of knocking every 30 s. Saving a new token in Settings skips the wait. `/api/upstox/status` reports `wsRefusals` and `wsRetryAt`, and the Settings page shows when the next try is due. A 403 that persists with this app's feed stopped means the slots are taken elsewhere (another app or device on the same Upstox account) or held on Upstox's side; per Upstox's developer forum, the Analytics Token needs no separate feed permission.

### Order-block rules over time (`npm run backtest:trend`)

One entry per rule the live ranking applies (`OB_RULES`: zone width, the 2.5 ATR hard filter, staleness, impulse strength, VWAP side, time of day), from the same backtest as `npm run backtest:ob` (`src/engine/rule-trend.js`):

- **Trades:** the live setup only — limit at the zone edge, stop 0.5 × ATR beyond it, first retest, target 1.5R.
- **Weekly results:** win % (target before stop) of trades that met the rule and of trades that broke it.
- **Verdict** (met − broken net R over the last 4 weeks, after a 0.05% cost, in standard errors): `holding` (≥ 2 SE ahead), `weakening` (it was ahead over the window, now 1–2 SE behind), `fading` (≥ 2 SE behind: the rule has stopped working), `no edge`, `unclear` (within noise).
- **Failures:** each Upstox request gives up after 30 s and is retried (up to 4 tries). A symbol that still fails falls back to its cached days. If more than 10% of symbols fail, nothing is written.

**Buy / sell split limits** (`src/engine/aggressor.js`):
- It needs the live Upstox WebSocket feed and covers only the time **since the feed connected** — start at 11:00 and 09:15–11:00 stays grey.
- It is held in memory, so **restarting the server mid-session clears it**.
- The feed is a snapshot stream, not every print: volume between two snapshots is booked to one side at the snapshot's LTP. It is a sound estimate of who was aggressive, not an exchange-grade footprint.

---

## Background Alert Types

> **Market hours only:** with live data, alerts are evaluated only while NSE is open (09:15–15:30 IST on trading days, holidays from `src/market/hours.js`). Outside hours it polls only with `POLL_ALWAYS=true` in `.env` (default: market hours only, plus once at startup); even then no alerts fire and no confirmation streaks build on stale pre-open, after-close or weekend data. `npm run demo` is exempt so the demo works at any hour. The Edge Report likewise scores only alerts raised in session.

- **🎯 `IN_ZONE`:** Strong flow (`>= minAgree`) while price trades inside an aligned Order Block.
- **⚡ `APPROACHING_OB`:** Strong flow (`>= minAgree`) within `obProximityPct` (`0.5%` default) of an active aligned Order Block.
- **🟢/🔴 `NEW_STRONG_FLOW`:** Sustained Top-N flow across `confirmPolls` consecutive polls.
- **⚠️ `FLOW_FLIP`:** Previously alerted symbol flips to strong opposing flow.
- **⏰ `REMINDER_DUE`:** Re-evaluates scheduled reminder timers (`STILL HOLDS ✅`, `NOW IN OB ZONE 🎯`, or `FLIPPED ❌`).

---

## Project Structure

```text
├── config.json                     # Default terminal rules
├── data/                           # Sample fixture, instrument map & local SQLite DB (ignored)
├── docs/ORDER_FLOW_RANKING.md      # Detailed ranking & scoring formulas
├── scripts/                        # Backtests and an example macOS launchd plist
├── src/
│   ├── agent/                      # AI Trader: signals, risk gate, Claude, orders at Zerodha, backtest
│   ├── app/ & src/components/      # Next.js App Router views (OrderBlock & Settings)
│   ├── client/                     # Modular frontend CSS/JS bundles
│   ├── config/                     # .env & config.json loaders
│   ├── engine/                     # Flow scoring, Order Block detection, ranking & signals
│   ├── market/                     # NSE market hours & holiday schedule (IST)
│   ├── radar/                      # BlockRadar port: analysis, scanner, options, alerts
│   ├── server/                     # Express server, SSE stream & static HTML shells
│   ├── service/                    # Polling loop & live/demo orchestration
│   ├── store/                      # SQLite persistence (node:sqlite)
│   ├── tredye/                     # Older Tredye client (not used by the app)
│   └── upstox/                     # Older Upstox client (not used by the app)
└── test/                           # Unit & integration test suite
```

---

## License

[MIT](LICENSE). The radar in `src/radar/` is based on BlockRadar, and the charges and breakout rule in `src/agent/` on india-trader-skill, both MIT.
