# Mission Control

Analytics for an AlgoTest account trading through several broker accounts: capital utilization per broker, slippage per strategy/broker, and a combined live payoff.

## Setup

```bash
npm install
npx playwright install chromium   # headless browser used only to log in to AlgoTest
cp .env.example .env.local        # fill in AlgoTest, broker, and sign-in values
npm run dev
```

Open http://127.0.0.1:3000. The app asks for a password and a 6-digit code from a phone authenticator. Set `AUTH_SECRET` and `AUTH_SETUP_CODE` in `.env.local` before the first visit. The server install, weekday start/stop, and how to ship an update are in [docs/ec2.md](docs/ec2.md).

## How data is obtained

AlgoTest has no public API, so the app uses the same endpoints as the AlgoTest web app (`api.algotest.in`) with the web app's session cookies. When the session is missing or within 6 hours of expiry, a headless Chromium logs in with the credentials in `.env.local` and the cookies are stored in `data/algotest-session.json` (about 3 days). Only read endpoints and the stateless margin calculator are called.

- Brokers and funds: `GET /brokers`
- Today's executions: `GET /execution/v2/executions`; history: `GET /execution/v2/exited-executions` (cached in `data/mission-control.db`)
- Margin: `POST /marginCalcAPI/calculate_margin` (SPAN + exposure, hedge benefit, expiry-day exposure)
- Prices: `prices.algotest.in` (public LTP and 1-minute candles), or Fyers quotes when connected

## Pages

- **Summary** (home) - today across all accounts on one page: totals, a card per account (P&L, margin, executions, slippage, margin rejections, broker-vs-AlgoTest status), a compact payoff chart, intraday utilization, a "Needs attention" list, today's strategies with one column per account, and today's slippage. Each block links to its full page.
- **Capital** - margin used vs capital per broker now and at peak, broker positions cross-checked against AlgoTest, intraday utilization rebuilt from fill times, today's executions. Capital defaults to the broker API's free margin plus margin in use; override per broker in Settings.
- **Activate portfolio** - paste an AlgoTest portfolio link, pick logged-in accounts, review the lots per account (portfolio lots × the account's ratio from Settings, rounded down; strategies already active today are skipped), then activate for real. Sends AlgoTest's own `POST /execution/v2/start`, one per strategy, only between 08:00 and 15:40 IST.
- **Margin retries** - strategies the broker rejected for margin (Xstream and XTS rejection formats; executions ending in Error or auto-SquaredOff), the multiplier that fits 90% of live free margin, and the retry. With auto retry on (switch on the page), the watcher re-activates them on the XTS and Xstream accounts: Edit Execution to the new multiplier, Activate on that account only, then restore the multiplier. One account at a time, within 10 minutes of the rejection, not within 15 minutes of exit, at most twice per strategy per day, never after a manual retry.
- **Hedges** - far-OTM CE+PE buy batches ahead of entries that won't fit. Each account's first entry of the day gives the unhedged margin per lot (drop in free margin / lots). Two minutes before each later entry the watcher checks whether it fits in 90% of free margin; if not, it activates the next batch of `<NIFTY|SENSEX> HEDGE EXPIRY` (0 DTE) or `NON-EXPIRY` on that account - 20 + 15 + 15 lots on the XTS account, 20 + 10 on the others. Each live batch's freed margin is measured; if it frees less than one unhedged lot, hedging stops on that account for the day. Off / Dry run (plan and log only, the default) / Live is switched on the page.
- **Payoff** - combined expiry and T+0 (Black-76 at each leg's implied vol) payoff for one underlying across selected brokers, with greeks and breakevens. "Replay today" scrubs through the session using 1-minute candles.
- **Slippage** - broker fill vs AlgoTest trigger price per fill, grouped by broker, strategy (redeploys merged) and day, plus the worst fills.
- **Positions** - each broker API's F&O net quantity per contract against the legs AlgoTest holds open, with broker vs AlgoTest P&L, for accounts with a broker API.
- **Backtest vs live** - paste a portfolio link and a trading day: starts a fresh AlgoTest portfolio backtest (`POST /backtest_portfolio`) and compares it with that day's History (`GET /execution/v2/exited-executions`) per account, strategy, execution and leg - backtest P&L at planned and at filled lots, live P&L, and the gap split into lots not traded, partial/rejected executions, different strikes, entry and exit price vs backtest, and legs on one side only. Flags no-trade, rejected, partial, retried, strike, late-entry and early/late-exit cases. The backtest uses the portfolio's current settings; backtest P&L has no slippage and live P&L is before charges.
- **Settings** - broker API logins, AlgoTest re-login, Fyers connection, price source, capital allocation.

## Broker APIs

Free margin and positions come straight from each broker. Until an account's broker API is connected, free margin temporarily falls back to AlgoTest's live broker query (`GET /broker/<id>/margin`, free margin only), labelled "via AlgoTest" on the Capital page:

| Account | Broker | Login | Funds | Positions |
| --- | --- | --- | --- | --- |
| Muthu | 5paisa XTS (`xtsmum.5paisa.com/interactive`) | `POST /user/session` (app key + secret) | `GET /user/balance` | `GET /portfolio/positions?dayOrNet=NetWise` |
| Saranya | 5paisa Xstream (`Openapi.5paisa.com`) | `TOTPLogin` then `GetAccessToken` | `V4/Margin` | `V2/NetPositionNetWise` |
| Indra | Firstock (`api.firstock.in/V1`) | `/login` (SHA-256 password + TOTP) | `/limit` | `/positionBook` |

Use API apps created for this app, not the keys AlgoTest uses - XTS allows one session per key and a new login can log AlgoTest out. TOTPs are generated from the base32 secrets in `.env.local`. Sessions are stored in `data/broker-sessions.json`; logins happen automatically only between 08:00 and 09:00 IST on weekdays, otherwise from Settings → "Log in now". `GET /api/brokers?raw=1` and `GET /api/brokers/positions` show what each broker returns.

## Fyers

Optional. Register `http://127.0.0.1:3000/api/fyers/callback` as the redirect URL of your Fyers app (and set `FYERS_REDIRECT_URI` to it), or keep your existing redirect URL and paste the URL Fyers sends you to into Settings. Set `FYERS_PIN` to refresh the daily token automatically.

All credentials, cookies and cached data live in `.env.local` and `data/`, both git-ignored.
