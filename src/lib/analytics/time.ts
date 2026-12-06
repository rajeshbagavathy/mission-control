// AlgoTest timestamps are naive IST strings ("2026-10-29 09:17:02.418000").

const IST_OFFSET_MS = 330 * 60 * 1000;

export function istToMs(s: string): number {
  const iso = s.replace(" ", "T").replace(/(\.\d{3})\d*$/, "$1");
  return Date.parse(`${iso}+05:30`);
}

/** "YYYY-MM-DDTHH:mm" in IST for a given epoch ms (defaults to now). */
export function istMinute(ms = Date.now()): string {
  return new Date(ms + IST_OFFSET_MS).toISOString().slice(0, 16);
}

export function istDate(ms = Date.now()): string {
  return istMinute(ms).slice(0, 10);
}

export function addDays(date: string, days: number): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/** Regular NSE/BSE F&O session, Mon-Fri 09:15-15:30 IST (exchange holidays not applied). */
export function isMarketHours(ms = Date.now()): boolean {
  const ist = new Date(ms + IST_OFFSET_MS);
  const day = ist.getUTCDay();
  const mins = ist.getUTCHours() * 60 + ist.getUTCMinutes();
  return day >= 1 && day <= 5 && mins >= 9 * 60 + 15 && mins <= 15 * 60 + 30;
}
