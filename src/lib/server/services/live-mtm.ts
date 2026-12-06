import "server-only";

import { UNDERLYING_TOKENS, type Execution } from "@/lib/algotest/types";
import { executionPnl, filled, isLegOpen } from "@/lib/analytics/positions";
import { istDate } from "@/lib/analytics/time";
import { getBrokers, getLiveExecutions } from "@/lib/server/algotest/client";
import { getSession, refreshSession } from "@/lib/server/algotest/session";

/**
 * Tick-by-tick MTM, the way AlgoTest's sidebar does it: one socket to its price stream
 * (wss://prices.algotest.in/updates, authenticated with the session cookies) subscribed to every open
 * leg and index, with P&L recomputed on each tick over a positions snapshot refreshed every 10s.
 * Runs only while someone is listening.
 */

const STREAM_URL = "wss://prices.algotest.in/updates";
const SNAPSHOT_MS = 10_000;
const RECONNECT_MS = 3_000; // doubles per failed connection, up to RECONNECT_MAX_MS, so a rejected login never hammers AlgoTest
const RECONNECT_MAX_MS = 5 * 60_000;
const IDLE_STOP_MS = 60_000;

export interface LiveMtm {
  asOf: string; // ISO, when this was computed
  lastTick: string | null; // ISO, the latest price received
  connected: boolean;
  total: number;
  brokers: { id: string; alias: string; mtm: number }[];
  spot: Record<string, number>; // ticker -> index level
}

interface State {
  ws: WebSocket | null;
  connected: boolean;
  ltp: Map<string, number>;
  lastTick: number | null;
  subscribed: Set<string>;
  executions: Execution[];
  aliases: Map<string, string>;
  listeners: Set<symbol>;
  snapshotTimer: ReturnType<typeof setInterval> | null;
  idleTimer: ReturnType<typeof setTimeout> | null;
  reconnectTimer: ReturnType<typeof setTimeout> | null;
  authRetried: boolean;
  failures: number; // connections in a row that closed before any price arrived
}

const g = globalThis as { __liveMtm?: State };
const state: State = (g.__liveMtm ??= {
  ws: null,
  connected: false,
  ltp: new Map(),
  lastTick: null,
  subscribed: new Set(),
  executions: [],
  aliases: new Map(),
  listeners: new Set(),
  snapshotTimer: null,
  idleTimer: null,
  reconnectTimer: null,
  authRetried: false,
  failures: 0,
});

export function computeLiveMtm(): LiveMtm {
  const byBroker = new Map<string, number>();
  for (const e of state.executions) byBroker.set(e.broker, (byBroker.get(e.broker) ?? 0) + executionPnl(e, state.ltp));
  const brokers = [...state.aliases].map(([id, alias]) => ({ id, alias, mtm: byBroker.get(id) ?? 0 }));
  const spot: Record<string, number> = {};
  for (const [ticker, token] of Object.entries(UNDERLYING_TOKENS)) {
    const p = state.ltp.get(token);
    if (p !== undefined && state.executions.some((e) => e.ticker === ticker)) spot[ticker] = p;
  }
  return {
    asOf: new Date().toISOString(),
    lastTick: state.lastTick ? new Date(state.lastTick).toISOString() : null,
    connected: state.connected,
    total: brokers.reduce((s, b) => s + b.mtm, 0),
    brokers,
    spot,
  };
}

function wantedTokens(): Set<string> {
  const tokens = new Set<string>();
  for (const e of state.executions) {
    for (const l of e.legs) if (filled(l.entry_trade) && isLegOpen(l)) tokens.add(l.token);
    const index = UNDERLYING_TOKENS[e.ticker];
    if (index) tokens.add(index);
  }
  return tokens;
}

function send(type: "subscribe" | "unsubscribe", tokens: string[]) {
  if (!tokens.length || state.ws?.readyState !== WebSocket.OPEN) return;
  state.ws.send(JSON.stringify({ msg: { type, datatypes: ["ltp"], tokens } }));
}

function syncSubscriptions() {
  const wanted = wantedTokens();
  send("subscribe", [...wanted].filter((t) => !state.subscribed.has(t)));
  send("unsubscribe", [...state.subscribed].filter((t) => !wanted.has(t)));
  state.subscribed = state.connected ? wanted : new Set();
}

async function refreshSnapshot() {
  try {
    const today = istDate();
    const [executions, brokers] = await Promise.all([getLiveExecutions(), getBrokers()]);
    state.executions = executions.filter((e) => e.creation_ts.slice(0, 10) === today);
    state.aliases = new Map(brokers.filter((b) => b.configured).map((b) => [b._id, b.alias]));
    syncSubscriptions();
  } catch (err) {
    console.error("[live-mtm] snapshot failed:", err instanceof Error ? err.message : err);
  }
}

async function connect() {
  if (state.ws || !state.listeners.size) return;
  const s = await getSession();
  const ws = new (WebSocket as unknown as new (url: string, init: { headers: Record<string, string> }) => WebSocket)(STREAM_URL, {
    headers: {
      Cookie: `access_token_cookie=${s.accessToken}; csrf_access_token=${s.csrfToken}`,
      Origin: "https://algotest.in",
      "User-Agent": s.userAgent,
    },
  });
  state.ws = ws;
  ws.onopen = () => {
    state.connected = true;
    state.subscribed = new Set();
    syncSubscriptions();
  };
  ws.onmessage = (ev) => {
    const msg = JSON.parse(String(ev.data)) as { ltp?: { token: string; ltp: number }[]; detail?: string };
    if (msg.detail === "access token error") {
      ws.close();
      if (!state.authRetried) {
        state.authRetried = true;
        void refreshSession().catch(() => null);
      }
      return;
    }
    if (!msg.ltp?.length) return;
    state.authRetried = false;
    state.failures = 0;
    for (const t of msg.ltp) state.ltp.set(t.token, t.ltp);
    state.lastTick = Date.now();
  };
  ws.onclose = () => {
    if (state.ws === ws) {
      state.ws = null;
      state.connected = false;
      state.subscribed = new Set();
    }
    scheduleReconnect();
  };
  ws.onerror = () => ws.close();
}

function scheduleReconnect() {
  if (!state.listeners.size || state.reconnectTimer) return;
  const delay = Math.min(RECONNECT_MS * 2 ** state.failures, RECONNECT_MAX_MS);
  state.failures++;
  state.reconnectTimer = setTimeout(() => {
    state.reconnectTimer = null;
    void connect().catch((err) => {
      console.error("[live-mtm] reconnect failed:", err instanceof Error ? err.message : err);
      scheduleReconnect();
    });
  }, delay);
}

function stop() {
  if (state.snapshotTimer) clearInterval(state.snapshotTimer);
  if (state.reconnectTimer) clearTimeout(state.reconnectTimer);
  state.snapshotTimer = state.reconnectTimer = null;
  const ws = state.ws;
  state.ws = null;
  state.connected = false;
  state.subscribed = new Set();
  ws?.close();
}

/** Keeps the stream running while held; returns the release. */
export async function holdLiveMtm(): Promise<() => void> {
  const listener = Symbol("listener");
  state.listeners.add(listener);
  if (state.idleTimer) clearTimeout(state.idleTimer);
  state.idleTimer = null;
  if (!state.snapshotTimer) {
    await refreshSnapshot();
    state.snapshotTimer = setInterval(() => void refreshSnapshot(), SNAPSHOT_MS);
  }
  await connect().catch((err) => console.error("[live-mtm] connect failed:", err instanceof Error ? err.message : err));
  return () => {
    state.listeners.delete(listener);
    if (!state.listeners.size && !state.idleTimer) {
      state.idleTimer = setTimeout(() => {
        state.idleTimer = null;
        if (!state.listeners.size) stop();
      }, IDLE_STOP_MS);
    }
  };
}

/** The latest tick time, so callers can push only when something changed. */
export const lastTickAt = () => state.lastTick;
