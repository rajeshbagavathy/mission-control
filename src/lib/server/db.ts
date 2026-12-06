import "server-only";

import Database from "better-sqlite3";

import type { Execution } from "@/lib/algotest/types";
import { dataPath } from "@/lib/server/paths";

const globalForDb = globalThis as unknown as { __missionControlDb?: Database.Database };

function open(): Database.Database {
  const db = new Database(dataPath("mission-control.db"));
  db.pragma("journal_mode = WAL");
  db.exec(`
    CREATE TABLE IF NOT EXISTS executions (
      id TEXT PRIMARY KEY,
      broker_id TEXT NOT NULL,
      broker_type TEXT NOT NULL,
      name TEXT NOT NULL,
      ticker TEXT NOT NULL,
      status TEXT NOT NULL,
      trade_date TEXT NOT NULL,
      payload TEXT NOT NULL,
      synced_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS executions_trade_date ON executions(trade_date);

    CREATE TABLE IF NOT EXISTS margin_snapshots (
      ts TEXT NOT NULL,
      broker_id TEXT NOT NULL,
      allocated REAL,
      available REAL,
      blocked REAL NOT NULL,
      open_legs INTEGER NOT NULL,
      mtm REAL,
      PRIMARY KEY (ts, broker_id)
    );

    CREATE TABLE IF NOT EXISTS kv (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS strategy_exits (
      execution_id TEXT PRIMARY KEY,
      has_limit INTEGER NOT NULL,
      reason TEXT,
      limit_label TEXT,
      limit_pnl REAL,
      trigger_pnl REAL,
      at TEXT,
      message TEXT,
      synced_at TEXT NOT NULL
    );
  `);
  return db;
}

export function db(): Database.Database {
  globalForDb.__missionControlDb ??= open();
  // HMR / long-lived process: open() only runs once, so keep additive schema here too.
  globalForDb.__missionControlDb.exec(`
    CREATE TABLE IF NOT EXISTS strategy_exits (
      execution_id TEXT PRIMARY KEY,
      has_limit INTEGER NOT NULL,
      reason TEXT,
      limit_label TEXT,
      limit_pnl REAL,
      trigger_pnl REAL,
      at TEXT,
      message TEXT,
      synced_at TEXT NOT NULL
    );
  `);
  return globalForDb.__missionControlDb;
}

export function kvGet<T>(key: string): T | null {
  const row = db().prepare("SELECT value FROM kv WHERE key = ?").get(key) as { value: string } | undefined;
  return row ? (JSON.parse(row.value) as T) : null;
}

export function kvSet(key: string, value: unknown): void {
  db()
    .prepare("INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
    .run(key, JSON.stringify(value));
}

export function upsertExecutions(executions: Execution[]): number {
  const stmt = db().prepare(`
    INSERT INTO executions (id, broker_id, broker_type, name, ticker, status, trade_date, payload, synced_at)
    VALUES (@id, @broker_id, @broker_type, @name, @ticker, @status, @trade_date, @payload, @synced_at)
    ON CONFLICT(id) DO UPDATE SET status = excluded.status, payload = excluded.payload, synced_at = excluded.synced_at
  `);
  const now = new Date().toISOString();
  const tx = db().transaction((rows: Execution[]) => {
    for (const e of rows) {
      stmt.run({
        id: e._id,
        broker_id: e.broker,
        broker_type: e.broker_type,
        name: e.name,
        ticker: e.ticker,
        status: e.status,
        trade_date: e.creation_ts.slice(0, 10),
        payload: JSON.stringify(e),
        synced_at: now,
      });
    }
  });
  tx(executions);
  return executions.length;
}

export function loadExecutions(from: string, to: string): Execution[] {
  const rows = db()
    .prepare("SELECT payload FROM executions WHERE trade_date BETWEEN ? AND ? ORDER BY trade_date")
    .all(from, to) as { payload: string }[];
  return rows.map((r) => JSON.parse(r.payload) as Execution);
}

export function executionDateRange(): { min: string | null; max: string | null; count: number } {
  return db()
    .prepare("SELECT MIN(trade_date) AS min, MAX(trade_date) AS max, COUNT(*) AS count FROM executions")
    .get() as { min: string | null; max: string | null; count: number };
}

export interface MarginSnapshot {
  ts: string;
  broker_id: string;
  allocated: number | null;
  available: number | null;
  blocked: number;
  open_legs: number;
  mtm: number | null;
}

export function insertMarginSnapshots(rows: MarginSnapshot[]): void {
  const stmt = db().prepare(`
    INSERT OR REPLACE INTO margin_snapshots (ts, broker_id, allocated, available, blocked, open_legs, mtm)
    VALUES (@ts, @broker_id, @allocated, @available, @blocked, @open_legs, @mtm)
  `);
  db().transaction((items: MarginSnapshot[]) => items.forEach((r) => stmt.run(r)))(rows);
}

export function loadMarginSnapshots(sinceIso: string): MarginSnapshot[] {
  return db()
    .prepare("SELECT * FROM margin_snapshots WHERE ts >= ? ORDER BY ts")
    .all(sinceIso) as MarginSnapshot[];
}

/** Cached square-off limit parse from AlgoTest execution-info (immutable once squared off). */
export interface StrategyExitRow {
  execution_id: string;
  has_limit: number;
  reason: string | null;
  limit_label: string | null;
  limit_pnl: number | null;
  trigger_pnl: number | null;
  at: string | null;
  message: string | null;
  synced_at: string;
}

export function getStrategyExitRows(ids: string[]): Map<string, StrategyExitRow> {
  const out = new Map<string, StrategyExitRow>();
  if (!ids.length) return out;
  const stmt = db().prepare("SELECT * FROM strategy_exits WHERE execution_id = ?");
  for (const id of ids) {
    const row = stmt.get(id) as StrategyExitRow | undefined;
    if (row) out.set(id, row);
  }
  return out;
}

export function upsertStrategyExitRows(
  rows: Omit<StrategyExitRow, "synced_at">[],
): void {
  if (!rows.length) return;
  const now = new Date().toISOString();
  const stmt = db().prepare(`
    INSERT INTO strategy_exits (execution_id, has_limit, reason, limit_label, limit_pnl, trigger_pnl, at, message, synced_at)
    VALUES (@execution_id, @has_limit, @reason, @limit_label, @limit_pnl, @trigger_pnl, @at, @message, @synced_at)
    ON CONFLICT(execution_id) DO UPDATE SET
      has_limit = excluded.has_limit,
      reason = excluded.reason,
      limit_label = excluded.limit_label,
      limit_pnl = excluded.limit_pnl,
      trigger_pnl = excluded.trigger_pnl,
      at = excluded.at,
      message = excluded.message,
      synced_at = excluded.synced_at
  `);
  db().transaction((items: Omit<StrategyExitRow, "synced_at">[]) => {
    for (const r of items) stmt.run({ ...r, synced_at: now });
  })(rows);
}
