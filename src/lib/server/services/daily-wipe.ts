import "server-only";

import fs from "node:fs";
import path from "node:path";

import { istDate, istMinute } from "@/lib/analytics/time";
import { db, kvGet, kvSet } from "@/lib/server/db";
import { DATA_DIR } from "@/lib/server/paths";

/** Kept across the daily wipe: settings and anything the app needs tomorrow morning. */
const KEEP_KEYS = new Set(["auto_activation", "settings", "portfolio_activations", "carryover_ack", "daily_wipe", "auth_password", "auth_totp"]);

/** Dated trading records. Unknown keys are kept so a new config flag is not deleted by accident. */
const DAILY_PREFIXES = [
  "auto_retries:",
  "hedge_plan:",
  "margin_incidents:",
  "margin_scanned",
  "utilization:",
  "reconcile:",
];
const DAILY_KEYS = new Set(["history_coverage", "bt_compare_reports"]);

const MARKET_OPEN_MIN = 9 * 60 + 15;
const FLAG = "daily_wipe";

function isDailyKey(key: string): boolean {
  return DAILY_KEYS.has(key) || DAILY_PREFIXES.some((prefix) => key.startsWith(prefix));
}

/**
 * Once each weekday morning, before 09:15 IST, drop the previous session's trading rows.
 * A restart later in the day does not run again.
 */
export function wipeDailyDataIfDue(): void {
  const today = istDate();
  const hhmm = istMinute().slice(11);
  const mins = Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3, 5));
  if (kvGet<string>(FLAG) === today) return;
  if (mins >= MARKET_OPEN_MIN) {
    console.info(`[daily-wipe] skipped at ${hhmm} IST — the wipe only runs before 09:15`);
    return;
  }

  const database = db();
  const removed = database.transaction(() => {
    database.exec("DELETE FROM executions; DELETE FROM margin_snapshots; DELETE FROM strategy_exits;");
    const keys = database.prepare("SELECT key FROM kv").all() as { key: string }[];
    const del = database.prepare("DELETE FROM kv WHERE key = ?");
    let n = 0;
    for (const { key } of keys) {
      if (KEEP_KEYS.has(key) || !isDailyKey(key)) continue;
      del.run(key);
      n++;
    }
    return n;
  })();
  kvSet(FLAG, today);

  let files = 0;
  if (fs.existsSync(DATA_DIR)) {
    for (const name of fs.readdirSync(DATA_DIR)) {
      if (!/^fyers-.+\.csv$/.test(name)) continue;
      fs.unlinkSync(path.join(DATA_DIR, name));
      files++;
    }
  }
  console.info(`[daily-wipe] cleared daily trading data for ${today} at ${hhmm} IST (${removed} saved records, ${files} price files). Config flags were kept.`);
}
