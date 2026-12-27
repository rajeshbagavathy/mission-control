import { hedgeStrategyName } from "@/lib/analytics/index-book";

const WEEKLY_EXPIRY_WEEKDAY: Record<string, number> = {
  NIFTY: 2, // Tuesday
  FINNIFTY: 2,
  SENSEX: 4, // Thursday
};

const MONTHLY_EXPIRY_WEEKDAY: Record<string, number> = {
  BANKNIFTY: 2,
  MIDCPNIFTY: 2,
  BANKEX: 2,
};

export interface HedgeDteInput {
  ticker: string;
  name: string;
  expiryDates?: string[];
  today: string;
}

/** True when this index's listed contracts expire on `today` (YYYY-MM-DD). Null if the index is unknown. */
export function indexExpiresOn(ticker: string, today: string): boolean | null {
  const weekday = weekdayUtc(today);
  if (weekday === null) return null;
  if (ticker in WEEKLY_EXPIRY_WEEKDAY) return weekday === WEEKLY_EXPIRY_WEEKDAY[ticker];
  if (ticker in MONTHLY_EXPIRY_WEEKDAY) return weekday === MONTHLY_EXPIRY_WEEKDAY[ticker] && isLastWeekdayOfMonth(today, MONTHLY_EXPIRY_WEEKDAY[ticker]);
  return null;
}

/**
 * Days to expiry for hedge selection. Strategy names win when they carry dteN;
 * otherwise listed leg expiries; otherwise the index calendar. Midcap names are
 * hashes with no dte, so the calendar is what lets a pending entry pick EXPIRY vs NON-EXPIRY.
 */
export function hedgeDte({ ticker, name, expiryDates, today }: HedgeDteInput): number | null {
  const named = /dte(\d+)/i.exec(name) ?? /(\d+)dte/i.exec(name);
  if (named) return Number(named[1]);
  const dates = (expiryDates ?? []).map((d) => d.slice(0, 10)).filter(Boolean);
  if (dates.length) return dates.some((d) => d === today) ? 0 : 1;
  const expires = indexExpiresOn(ticker, today);
  if (expires === null) return null;
  return expires ? 0 : 1;
}

export function hedgeStrategyFor(input: HedgeDteInput): string | null {
  const dte = hedgeDte(input);
  return dte === null ? null : hedgeStrategyName(input.ticker, dte);
}

function weekdayUtc(date: string): number | null {
  const ms = Date.parse(`${date}T00:00:00Z`);
  return Number.isNaN(ms) ? null : new Date(ms).getUTCDay();
}

function isLastWeekdayOfMonth(date: string, weekday: number): boolean {
  const year = Number(date.slice(0, 4));
  const month = Number(date.slice(5, 7));
  const day = Number(date.slice(8, 10));
  const last = new Date(Date.UTC(year, month, 0)).getUTCDate();
  for (let d = last; d >= 1; d--) {
    if (new Date(Date.UTC(year, month - 1, d)).getUTCDay() === weekday) return d === day;
  }
  return false;
}
