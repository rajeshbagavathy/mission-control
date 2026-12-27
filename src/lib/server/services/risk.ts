import "server-only";

import { UNDERLYING_TOKENS, type Execution, type ExecutionInfo } from "@/lib/algotest/types";
import { impliedVol, intrinsic, price, YEAR_MS } from "@/lib/analytics/black76";
import { filled, isLegOpen, legRealizedPnl, legSign, strategyKey } from "@/lib/analytics/positions";
import { addDays, istDate, istToMs, isMarketHours } from "@/lib/analytics/time";
import { getBrokers, getExecutionInfo, getLiveExecutions } from "@/lib/server/algotest/client";
import { historical, underlyingsLtp, type Candles } from "@/lib/server/algotest/prices";
import { accountFunds } from "@/lib/server/services/funds";
import { marginFor, openLegs } from "@/lib/server/services/margin";
import { getMarks } from "@/lib/server/services/quotes";
import { getSettings } from "@/lib/server/services/settings";

/**
 * Positioning: every open leg repriced (Black-76 at today's implied vol, vol held flat) as the index
 * moves, with each leg's live AlgoTest SL applied - a leg whose price crosses its SL on the way is
 * taken out at the SL. Per-ticker cards reprice that index on its own; the account table uses each account's own book.
 * Strategy-level MTM locks are left out, so losses here are the pessimistic side.
 */

export const MOVES = [0.25, 0.5, 0.75, 1, 1.5, 2, 3]; // % of the index
export const ALERT_PCT_OF_CAPITAL = 3;
const NEAR_SL_PCT = 0.3;
const TRIGGER_SEARCH_PCT = 10;
const FALLBACK_IV = 0.15;
const REPORT_TTL_MS = 30_000;
const INFO_TTL_MS = 60_000;

export interface RiskLeg {
  executionId: string;
  strategy: string;
  brokerId: string;
  alias: string;
  ticker: string;
  symbol: string;
  kind: "CE" | "PE";
  strike: number;
  side: 1 | -1;
  qty: number;
  entry: number;
  ltp: number | null;
  sl: number | null; // current (trailed) SL as an option price
  initialSl: number | null;
  lossAtSl: number | null; // vs entry, rupees (negative = loss)
  triggerSpot: number | null; // index level where this leg's SL is hit
  triggerPct: number | null;
  mtm: number;
}

export interface LadderPoint {
  movePct: number; // signed
  spot: number | null; // per-ticker ladders only
  dayPnl: number; // booked today + open legs at that level
  change: number; // vs now
  slHit: number;
}

export interface SideSummary {
  firstSl: { spot: number; points: number; pct: number; strategy: string; alias: string } | null;
  slWithin: number; // SLs hit within the largest move
  worst: number; // most negative change vs now within the ladder (0 if none)
  worstAtPct: number | null;
}

export interface Technicals {
  last: number;
  open: number;
  high: number;
  low: number;
  prevClose: number | null;
  prevHigh: number | null;
  prevLow: number | null;
  orHigh: number | null; // 09:15-09:30
  orLow: number | null;
  ema20: number | null; // on 5-minute closes
  ema50: number | null;
  slope30m: number | null; // points over the last 30 minutes
  bias: "bullish" | "bearish" | "sideways";
  score: number;
  reasons: string[];
}

export type Tone = "ok" | "warn" | "bad";

export interface TickerRisk {
  ticker: string;
  spot: number;
  prevClose: number | null;
  mtm: number;
  booked: number;
  legs: RiskLeg[];
  waitingLegs: number; // armed legs not entered yet (wait-and-trade / re-entry)
  unprotectedSells: number;
  ladder: LadderPoint[];
  up: SideSummary;
  down: SideSummary;
  lean: { side: "rally" | "fall" | "balanced"; per1PctUp: number; per1PctDown: number };
  technicals: Technicals | null;
  verdict: { tone: Tone; text: string };
}

export interface AccountRisk {
  brokerId: string;
  alias: string;
  capital: number | null;
  mtm: number;
  ladder: LadderPoint[];
  worstUp: number;
  worstDown: number;
  worstUpPct: number | null; // of capital
  worstDownPct: number | null;
}

export interface RiskAlert {
  key: string;
  tone: Tone;
  brokerId: string | null;
  ticker: string | null;
  title: string;
  detail: string;
}

export interface RiskReport {
  asOf: string;
  marketOpen: boolean;
  moves: number[];
  alertPct: number;
  tickers: TickerRisk[];
  accounts: AccountRisk[];
  alerts: RiskAlert[];
  errors: string[];
}

interface ModelLeg extends RiskLeg {
  expiryMs: number;
  iv: number;
  basis: number;
}

function valueAt(l: ModelLeg, spot: number, nowMs: number): number {
  const T = Math.max(l.expiryMs - nowMs, 0) / YEAR_MS;
  return T > 0 ? price(l.kind, spot * l.basis, l.strike, T, l.iv) : intrinsic(l.kind, spot, l.strike);
}

function slHitAt(l: ModelLeg, value: number): boolean {
  if (l.sl === null) return false;
  return l.side === -1 ? value >= l.sl : value <= l.sl;
}

function legPnlAt(l: ModelLeg, spot: number, nowMs: number): { pnl: number; hit: boolean } {
  const v = valueAt(l, spot, nowMs);
  const hit = slHitAt(l, v);
  return { pnl: l.side * ((hit ? l.sl! : v) - l.entry) * l.qty, hit };
}

/** Index level where the leg's SL is hit, searching up to TRIGGER_SEARCH_PCT either way (prices are monotonic in spot). */
function triggerSpot(l: ModelLeg, spot: number, nowMs: number): number | null {
  if (l.sl === null) return null;
  if (slHitAt(l, valueAt(l, spot, nowMs))) return spot;
  for (const dir of [1, -1]) {
    let far = spot * (1 + (dir * TRIGGER_SEARCH_PCT) / 100);
    if (!slHitAt(l, valueAt(l, far, nowMs))) continue;
    let near = spot;
    for (let i = 0; i < 40; i++) {
      const mid = (near + far) / 2;
      if (slHitAt(l, valueAt(l, mid, nowMs))) far = mid;
      else near = mid;
    }
    return far;
  }
  return null;
}

function ladder(legs: ModelLeg[], spotOf: (ticker: string) => number, booked: number, nowMs: number, perTicker: boolean): LadderPoint[] {
  const now = legs.reduce((s, l) => s + legPnlAt(l, spotOf(l.ticker), nowMs).pnl, 0);
  const moves = [...MOVES.map((m) => -m).reverse(), 0, ...MOVES];
  return moves.map((movePct) => {
    let pnl = 0;
    let slHit = 0;
    for (const l of legs) {
      const r = legPnlAt(l, spotOf(l.ticker) * (1 + movePct / 100), nowMs);
      pnl += r.pnl;
      if (r.hit) slHit++;
    }
    const spot = perTicker && legs.length ? spotOf(legs[0].ticker) * (1 + movePct / 100) : null;
    return { movePct, spot, dayPnl: booked + pnl, change: pnl - now, slHit };
  });
}

function side(points: LadderPoint[], dir: 1 | -1, legs: ModelLeg[], spot: number): SideSummary {
  const mine = points.filter((p) => Math.sign(p.movePct) === dir);
  const worstPoint = mine.reduce<LadderPoint | null>((w, p) => (p.change < (w?.change ?? 0) ? p : w), null);
  const triggers = legs
    .filter((l) => l.triggerSpot !== null && Math.sign(l.triggerSpot - spot) === dir)
    .sort((a, b) => Math.abs(a.triggerSpot! - spot) - Math.abs(b.triggerSpot! - spot));
  const first = triggers[0];
  return {
    firstSl: first
      ? { spot: first.triggerSpot!, points: first.triggerSpot! - spot, pct: first.triggerPct!, strategy: first.strategy, alias: first.alias }
      : null,
    slWithin: mine.at(dir === 1 ? -1 : 0)?.slHit ?? 0,
    worst: worstPoint?.change ?? 0,
    worstAtPct: worstPoint?.movePct ?? null,
  };
}

function ema(values: number[], period: number): number | null {
  if (values.length < period) return null;
  const k = 2 / (period + 1);
  let e = values.slice(0, period).reduce((a, b) => a + b, 0) / period;
  for (const v of values.slice(period)) e = v * k + e * (1 - k);
  return e;
}

const fmt = (n: number) => Math.round(n).toLocaleString("en-IN");

function technicals(c: Candles | undefined, today: string, prevCloseQuote: number | null, last: number): Technicals | null {
  if (!c?.timestamp.length) return null;
  const rows = c.timestamp.map((t, i) => ({ t, date: t.slice(0, 10), hhmm: t.slice(11, 16), close: c.close[i] })).filter((r) => r.close > 0);
  const todays = rows.filter((r) => r.date === today);
  if (!todays.length) return null;
  const prevDate = [...new Set(rows.map((r) => r.date))].filter((d) => d < today).at(-1);
  const prev = rows.filter((r) => r.date === prevDate);
  const closes = todays.map((r) => r.close);
  const or = todays.filter((r) => r.hhmm <= "09:30");
  // 5-minute closes across the fetched days, so the EMAs are warmed up at the open.
  const fiveMin = rows.filter((r, i) => i === rows.length - 1 || Number(r.hhmm.slice(3)) % 5 === 0).map((r) => r.close);
  const ago = todays.length > 30 ? todays[todays.length - 31].close : null;

  const t: Technicals = {
    last,
    open: closes[0],
    high: Math.max(...closes, last),
    low: Math.min(...closes, last),
    prevClose: prevCloseQuote ?? prev.at(-1)?.close ?? null,
    prevHigh: prev.length ? Math.max(...prev.map((r) => r.close)) : null,
    prevLow: prev.length ? Math.min(...prev.map((r) => r.close)) : null,
    orHigh: or.length ? Math.max(...or.map((r) => r.close)) : null,
    orLow: or.length ? Math.min(...or.map((r) => r.close)) : null,
    ema20: ema(fiveMin, 20),
    ema50: ema(fiveMin, 50),
    slope30m: ago !== null ? last - ago : null,
    bias: "sideways",
    score: 0,
    reasons: [],
  };

  const add = (points: number, text: string) => {
    t.score += points;
    t.reasons.push(text);
  };
  if (t.prevClose !== null) add(last > t.prevClose ? 1 : -1, `${last > t.prevClose ? "above" : "below"} yesterday's close ${fmt(t.prevClose)}`);
  if (t.ema20 !== null) add(last > t.ema20 ? 1 : -1, `${last > t.ema20 ? "above" : "below"} the 20-EMA (5-min) ${fmt(t.ema20)}`);
  if (t.ema20 !== null && t.ema50 !== null) add(t.ema20 > t.ema50 ? 1 : -1, `20-EMA ${t.ema20 > t.ema50 ? "above" : "below"} the 50-EMA`);
  if (t.orHigh !== null && t.orLow !== null) {
    if (last > t.orHigh) add(1, `above the opening range high ${fmt(t.orHigh)}`);
    else if (last < t.orLow) add(-1, `below the opening range low ${fmt(t.orLow)}`);
    else t.reasons.push(`inside the opening range ${fmt(t.orLow)}-${fmt(t.orHigh)}`);
  }
  if (t.slope30m !== null) {
    const pct = (t.slope30m / last) * 100;
    if (pct > 0.1) add(1, `up ${fmt(t.slope30m)} points in the last 30 minutes`);
    else if (pct < -0.1) add(-1, `down ${fmt(-t.slope30m)} points in the last 30 minutes`);
    else t.reasons.push("flat over the last 30 minutes");
  }
  t.bias = t.score >= 2 ? "bullish" : t.score <= -2 ? "bearish" : "sideways";
  return t;
}

function verdict(r: Omit<TickerRisk, "verdict">): { tone: Tone; text: string } {
  const t = r.technicals;
  const parts: string[] = [];
  let tone: Tone = "ok";
  const raise = (to: Tone) => {
    if (to === "bad" || (to === "warn" && tone === "ok")) tone = to;
  };

  if (r.lean.side === "balanced") parts.push("Roughly balanced between a rally and a fall");
  else parts.push(`Most exposed to a ${r.lean.side}`);

  if (t) {
    const against = (r.lean.side === "rally" && t.bias === "bullish") || (r.lean.side === "fall" && t.bias === "bearish");
    const with_ = (r.lean.side === "rally" && t.bias === "bearish") || (r.lean.side === "fall" && t.bias === "bullish");
    if (against) {
      raise("bad");
      parts.push(`and ${r.ticker} looks ${t.bias} - the trend is against the position`);
    } else if (with_) parts.push(`and ${r.ticker} looks ${t.bias} - the trend supports the position`);
    else if (t.bias === "sideways") parts.push(`and ${r.ticker} is range-bound, which suits sold premium`);
    else parts.push(`while ${r.ticker} looks ${t.bias}; a move either way tests one side`);
  }

  const range = t ? t.high - t.low : null;
  for (const [name, s] of [
    ["call", r.up],
    ["put", r.down],
  ] as const) {
    if (!s.firstSl) continue;
    const pts = Math.abs(s.firstSl.points);
    const nearPct = Math.abs(s.firstSl.pct) < NEAR_SL_PCT;
    const nearRange = range !== null && range > 0 && pts < range * 0.25;
    if (nearPct || nearRange) {
      raise("warn");
      parts.push(`first ${name}-side SL is only ${fmt(pts)} points away${nearRange ? ` (today's range is ${fmt(range!)})` : ""}`);
    }
  }
  if (r.unprotectedSells) {
    raise("bad");
    parts.push(`${r.unprotectedSells} sold leg(s) have no SL`);
  }
  return { tone, text: `${parts.join("; ")}.` };
}

async function infos(ids: string[]): Promise<Map<string, ExecutionInfo>> {
  const g = globalThis as { __riskInfoCache?: Map<string, { at: number; info: ExecutionInfo }> };
  const cache = (g.__riskInfoCache ??= new Map());
  const out = new Map<string, ExecutionInfo>();
  await Promise.all(
    ids.map(async (id) => {
      const hit = cache.get(id);
      if (hit && Date.now() - hit.at < INFO_TTL_MS) return out.set(id, hit.info);
      const info = await getExecutionInfo(id).catch(() => hit?.info ?? null);
      if (!info) return;
      cache.set(id, { at: Date.now(), info });
      out.set(id, info);
    }),
  );
  return out;
}

async function capitalOf(brokerIds: string[], executions: Execution[]): Promise<Map<string, number | null>> {
  const settings = getSettings();
  const brokers = (await getBrokers()).filter((b) => brokerIds.includes(b._id));
  const today = istDate();
  const entries = await Promise.all(
    brokers.map(async (b) => {
      const manual = settings.allocations[b._id];
      if (manual) return [b._id, manual] as const;
      const { funds } = await accountFunds(b, { login: "never" });
      if (!funds) return [b._id, null] as const;
      const used = funds.used ?? (await marginFor(openLegs(executions.filter((e) => e.broker === b._id)), today).catch(() => null))?.total ?? 0;
      return [b._id, funds.available + used] as const;
    }),
  );
  return new Map(entries);
}

async function build(): Promise<RiskReport> {
  const nowMs = Date.now();
  const today = istDate(nowMs);
  const errors: string[] = [];
  const [brokers, all] = await Promise.all([getBrokers(), getLiveExecutions()]);
  const aliasOf = new Map(brokers.map((b) => [b._id, b.alias]));
  const executions = all.filter((e) => e.creation_ts.slice(0, 10) === today);
  const withOpen = executions.filter((e) => e.legs.some((l) => isLegOpen(l) && (l.option === "CE" || l.option === "PE")));
  const tickers = [...new Set(withOpen.map((e) => e.ticker))].filter((t) => UNDERLYING_TOKENS[t]);

  const tokens = [...new Set(withOpen.flatMap((e) => e.legs.filter((l) => isLegOpen(l)).map((l) => l.token)))];
  const [marks, info, spotQuotes, candles] = await Promise.all([
    getMarks(tokens, tickers, getSettings().priceSource, executions),
    infos(withOpen.map((e) => e._id)),
    underlyingsLtp(tickers.map((t) => UNDERLYING_TOKENS[t])).catch(() => new Map<string, { ltp: number; prev_close: number }>()),
    historical(
      tickers.map((t) => UNDERLYING_TOKENS[t]),
      `${addDays(today, -7)}T09:15`,
      `${today}T15:30`,
      isMarketHours() ? 60_000 : 12 * 3600_000,
    ).catch((err) => {
      errors.push(`Index candles unavailable: ${err instanceof Error ? err.message : err}`);
      return {} as Record<string, Candles>;
    }),
  ]);

  const spots = new Map<string, number>();
  for (const t of tickers) {
    const s = marks.spot.get(t) ?? spotQuotes.get(UNDERLYING_TOKENS[t])?.ltp;
    if (s) spots.set(t, s);
    else errors.push(`${t}: no index price`);
  }

  const legs: ModelLeg[] = [];
  for (const e of withOpen) {
    const spot = spots.get(e.ticker);
    if (!spot) continue;
    const detail = info.get(e._id);
    if (!detail) errors.push(`${strategyKey(e.name)}: couldn't load its SLs from AlgoTest`);
    const nearestFut = e.legs.map((l) => marks.impliedFut.get(l.token)).find(Boolean);
    const basis = nearestFut ? nearestFut / spot : 1;
    for (const l of e.legs.filter((x) => isLegOpen(x) && (x.option === "CE" || x.option === "PE"))) {
      const kind = l.option as "CE" | "PE";
      const d = detail?.legs.find((x) => x.id === l.id);
      const sl = d?.display_sl_value ?? null;
      const ltp = marks.ltp.get(l.token) ?? null;
      const expiryMs = istToMs(l.expiry_date);
      const T = Math.max(expiryMs - nowMs, 0) / YEAR_MS;
      const iv = (ltp && impliedVol(kind, ltp, spot * basis, l.strike, T)) || null;
      const entry = l.entry_trade!.price;
      const qty = l.entry_trade!.quantity;
      const side = legSign(l);
      legs.push({
        executionId: e._id,
        strategy: strategyKey(e.name),
        brokerId: e.broker,
        alias: aliasOf.get(e.broker) ?? e.broker,
        ticker: e.ticker,
        symbol: l.symbol,
        kind,
        strike: l.strike,
        side,
        qty,
        entry,
        ltp,
        sl,
        initialSl: d?.initial_sl_value ?? null,
        lossAtSl: sl !== null ? side * (sl - entry) * qty : null,
        triggerSpot: null,
        triggerPct: null,
        mtm: side * ((ltp ?? entry) - entry) * qty,
        expiryMs,
        iv: iv ?? FALLBACK_IV,
        basis,
      });
    }
  }
  // Legs without their own implied vol take the average of the rest on that index.
  for (const t of tickers) {
    const mine = legs.filter((l) => l.ticker === t);
    const solved = mine.filter((l) => l.iv !== FALLBACK_IV).map((l) => l.iv);
    const avg = solved.length ? solved.reduce((a, b) => a + b, 0) / solved.length : FALLBACK_IV;
    for (const l of mine) if (l.iv === FALLBACK_IV) l.iv = avg;
  }
  for (const l of legs) {
    const spot = spots.get(l.ticker)!;
    l.triggerSpot = triggerSpot(l, spot, nowMs);
    l.triggerPct = l.triggerSpot !== null ? ((l.triggerSpot - spot) / spot) * 100 : null;
  }

  const spotOf = (t: string) => spots.get(t)!;
  const bookedFor = (filter: (e: Execution) => boolean) =>
    executions.filter(filter).reduce((s, e) => s + e.legs.filter((l) => filled(l.entry_trade) && filled(l.exit_trade)).reduce((t, l) => t + legRealizedPnl(l), 0), 0);

  const tickerRisks: TickerRisk[] = tickers
    .filter((t) => spots.has(t))
    .map((ticker) => {
      const mine = legs.filter((l) => l.ticker === ticker);
      const spot = spotOf(ticker);
      const booked = bookedFor((e) => e.ticker === ticker);
      const points = ladder(mine, spotOf, booked, nowMs, true);
      const at = (pct: number) => points.find((p) => p.movePct === pct)?.change ?? 0;
      const per1PctUp = -at(1);
      const per1PctDown = -at(-1);
      const lean: TickerRisk["lean"] = {
        side: per1PctUp > 1.25 * Math.max(per1PctDown, 0) && per1PctUp > 0 ? "rally" : per1PctDown > 1.25 * Math.max(per1PctUp, 0) && per1PctDown > 0 ? "fall" : "balanced",
        per1PctUp,
        per1PctDown,
      };
      const quote = spotQuotes.get(UNDERLYING_TOKENS[ticker]);
      const base = {
        ticker,
        spot,
        prevClose: quote?.prev_close ?? null,
        mtm: mine.reduce((s, l) => s + l.mtm, 0),
        booked,
        legs: mine.map(stripModel).sort((a, b) => (a.triggerPct ?? 99) - (b.triggerPct ?? 99)),
        waitingLegs: executions
          .filter((e) => e.ticker === ticker && e.status === "StrategyStatus.Live")
          .flatMap((e) => e.legs)
          .filter((l) => !filled(l.entry_trade) && l.status === 0).length,
        unprotectedSells: mine.filter((l) => l.side === -1 && l.sl === null).length,
        ladder: points,
        up: side(points, 1, mine, spot),
        down: side(points, -1, mine, spot),
        lean,
        technicals: technicals(candles[UNDERLYING_TOKENS[ticker]], today, quote?.prev_close ?? null, spot),
      };
      return { ...base, verdict: verdict(base) };
    });

  const brokerIds = [...new Set(legs.map((l) => l.brokerId))];
  const capital = await capitalOf(brokerIds, executions).catch(() => new Map<string, number | null>());
  const accounts: AccountRisk[] = brokerIds.map((brokerId) => {
    const mine = legs.filter((l) => l.brokerId === brokerId);
    const points = ladder(mine, spotOf, bookedFor((e) => e.broker === brokerId), nowMs, false);
    const worstUp = Math.min(0, ...points.filter((p) => p.movePct > 0).map((p) => p.change));
    const worstDown = Math.min(0, ...points.filter((p) => p.movePct < 0).map((p) => p.change));
    const cap = capital.get(brokerId) ?? null;
    return {
      brokerId,
      alias: aliasOf.get(brokerId) ?? brokerId,
      capital: cap,
      mtm: mine.reduce((s, l) => s + l.mtm, 0),
      ladder: points,
      worstUp,
      worstDown,
      worstUpPct: cap ? (-worstUp / cap) * 100 : null,
      worstDownPct: cap ? (-worstDown / cap) * 100 : null,
    };
  });

  const alerts: RiskAlert[] = [];
  for (const a of accounts) {
    for (const [dir, loss, pct] of [
      ["rally", a.worstUp, a.worstUpPct],
      ["fall", a.worstDown, a.worstDownPct],
    ] as const) {
      if (pct !== null && pct >= ALERT_PCT_OF_CAPITAL) {
        alerts.push({
          key: `cap|${a.brokerId}|${dir}`,
          tone: "bad",
          brokerId: a.brokerId,
          ticker: null,
          title: `worst case on a ${dir}`,
          detail: `A ${MOVES.at(-1)}% ${dir} would cost about ₹${fmt(-loss)} from here (${pct.toFixed(1)}% of capital, alert at ${ALERT_PCT_OF_CAPITAL}%).`,
        });
      }
    }
  }
  for (const t of tickerRisks) {
    if (t.verdict.tone !== "ok") alerts.push({ key: `v|${t.ticker}`, tone: t.verdict.tone, brokerId: null, ticker: t.ticker, title: `${t.ticker} positioning`, detail: t.verdict.text });
  }

  return {
    asOf: new Date(nowMs).toISOString(),
    marketOpen: isMarketHours(nowMs),
    moves: MOVES,
    alertPct: ALERT_PCT_OF_CAPITAL,
    tickers: tickerRisks,
    accounts: accounts.sort((a, b) => a.alias.localeCompare(b.alias)),
    alerts,
    errors,
  };
}

function stripModel(l: ModelLeg): RiskLeg {
  const rest: Partial<ModelLeg> = { ...l };
  delete rest.expiryMs;
  delete rest.iv;
  delete rest.basis;
  return rest as RiskLeg;
}

/** Shared by the Risk page and the Summary tile; rebuilt at most every 30s. */
export function riskReport(): Promise<RiskReport> {
  const g = globalThis as { __riskReport?: { at: number; report: Promise<RiskReport> } };
  const hit = g.__riskReport;
  if (hit && Date.now() - hit.at < REPORT_TTL_MS) return hit.report;
  const report = build();
  g.__riskReport = { at: Date.now(), report };
  report.catch(() => {
    if (g.__riskReport?.report === report) g.__riskReport = undefined;
  });
  return report;
}