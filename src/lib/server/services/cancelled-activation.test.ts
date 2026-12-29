import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { AlgoBroker, Execution, ExecutionLeg, Portfolio } from "@/lib/algotest/types";

const TODAY = "2026-12-29";
const NOW = new Date("2026-12-29T09:10:00+05:30");
const MUTHU = "muthu000000000000000001";
const PORTFOLIO = "aaaaaaaaaaaaaaaaaaaaaaa2";
const MORNING = "bbbbbbbbbbbbbbbbbbbbbbb1";
const AFTERNOON = "bbbbbbbbbbbbbbbbbbbbbbb2";

const kv = new Map<string, unknown>();
let live: Execution[] = [];

const brokers: AlgoBroker[] = [
  { _id: MUTHU, alias: "Muthu-5paisa-xts", broker: "Broker.FivePaisa", configured: true, deleted: false, logged_until: "2026-12-29 16:00:00" },
];

const portfolio: Portfolio = {
  name: "BNE_V1_basket",
  strategies: [
    strategy(MORNING, "BNE_V1_morning_dte0_0917", 9 * 60 + 17),
    strategy(AFTERNOON, "BNE_V1_afternoon_dte0_1300", 13 * 60),
  ],
};

vi.mock("@/lib/server/db", () => ({
  kvGet: <T>(key: string) => (kv.has(key) ? (structuredClone(kv.get(key)) as T) : null),
  kvSet: (key: string, value: unknown) => {
    kv.set(key, structuredClone(value));
  },
}));

vi.mock("@/lib/server/algotest/client", () => ({
  getBrokers: async () => brokers,
  getLiveExecutions: async () => live,
  getPortfolio: async (id: string) => {
    if (id !== PORTFOLIO) throw new Error(`missing portfolio ${id}`);
    return portfolio;
  },
  getPlan: async () => ({ expiration: "2027-01-01 00:00:00", live_execution: { max_strategies: 10 } }),
  getStrategyExecutionConfig: async (strategyId: string) => ({
    _id: strategyId,
    dte: [0],
    execution_config_base: { Multiplier: 10, MarginAutoSquareOff: true, LikeBacktester: false, TimeDelta: 0 },
    execution_config_extra: { ListOfLegExecutionConfig: [{}] },
    weekdays: {},
  }),
  saveStrategyExecutionConfig: async () => ({}),
  startExecution: async () => ({}),
  searchExecutableStrategies: async () => [],
}));

vi.mock("@/lib/server/algotest/prices", () => ({
  executionTimes: async (input: Record<string, unknown>) =>
    Object.fromEntries(Object.keys(input).map((id) => [id, { entry_datetime: `${TODAY}T12:59:59`, exit_datetime: `${TODAY}T15:37:59`, reentry_restriction_time: null }])),
}));

vi.mock("@/lib/server/algotest/broker-login", () => ({
  ensureBrokersLoggedIn: async (ids: string[]) => ids.map((id) => ({ id, alias: id, ok: true, signedIn: false })),
}));

vi.mock("@/lib/server/services/hedge-planner", () => ({
  HEDGE_NAME: /HEDGE/,
  assertHedgeStrategiesReady: async () => undefined,
}));

function strategy(id: string, name: string, entry: number): Portfolio["strategies"][number] {
  return {
    _id: id,
    name,
    checked: true,
    multiplier: 10,
    dte: [0],
    underlying: "BANKNIFTY",
    strategy_type: "StrategyType.IntradaySameDay",
    entry_time: entry,
    exit_time: 15 * 60 + 37,
    entry_indicator: null,
    exit_indicator: null,
    entry_time_delta: 0,
    reentry_restriction: null,
    is_shared: false,
    num_original_legs: 2,
  };
}

function execution(partial: Partial<Execution> & Pick<Execution, "_id" | "strategy_id" | "name" | "status">): Execution {
  return {
    broker: MUTHU,
    broker_type: "Broker.FivePaisa",
    ticker: "BANKNIFTY",
    active_on_server: partial.status === "StrategyStatus.Live",
    creation_ts: `${TODAY} 08:46:00`,
    entry_time: `${TODAY} 13:00:00`,
    exit_time: `${TODAY} 15:37:59`,
    portfolio: PORTFOLIO,
    legs: [],
    ...partial,
  };
}

function filledLeg(): ExecutionLeg {
  return {
    id: "leg-1",
    symbol: "BANKNIFTY26DEC63000CE",
    token: "NSE_1",
    option: "CE",
    strike: 63000,
    expiry_date: `${TODAY} 15:40:00`,
    lot_size: 15,
    quantity: 15,
    position: "PositionType.Sell",
    status: 2,
    entry_trade: {
      price: 20,
      quantity: 15,
      trigger_price: 20,
      trigger_timestamp: `${TODAY} 13:00:01`,
      traded_timestamp: `${TODAY} 13:00:01`,
      exchange_timestamp: `${TODAY} 13:00:01`,
      underlying_at_trade: 63000,
      underlying_trigger_price: 63000,
    },
  };
}

beforeEach(() => {
  vi.resetModules();
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  kv.clear();
  live = [];
  kv.set("settings", { lotRatios: { [MUTHU]: 1 }, linkedAccounts: [], hiddenAccounts: [] });
});

afterEach(() => {
  vi.useRealTimers();
});

describe("cancelled-before-entry strategies can be queued again", () => {
  it("treats a Stopped execution with no fills as ready, and keeps entered ones already-active", async () => {
    live = [
      execution({ _id: "m1", strategy_id: MORNING, name: "BNE_V1_morning_dte0_0917", status: "StrategyStatus.Live", entry_time: `${TODAY} 09:17:00` }),
      execution({ _id: "a1", strategy_id: AFTERNOON, name: "BNE_V1_afternoon_dte0_1300", status: "StrategyStatus.Stopped" }),
    ];
    const { previewActivation } = await import("@/lib/server/services/portfolio-activation");
    const preview = await previewActivation(PORTFOLIO, { [MUTHU]: 1 });
    const morning = preview.strategies.find((s) => s.strategyId === MORNING)!;
    const afternoon = preview.strategies.find((s) => s.strategyId === AFTERNOON)!;
    expect(morning.cells[0]?.status).toBe("already-active");
    expect(afternoon.cells[0]?.status).toBe("ready");
  });

  it("does not reopen a Stopped strategy that already entered", async () => {
    live = [
      execution({
        _id: "a1",
        strategy_id: AFTERNOON,
        name: "BNE_V1_afternoon_dte0_1300",
        status: "StrategyStatus.Stopped",
        legs: [filledLeg()],
      }),
    ];
    const { previewActivation } = await import("@/lib/server/services/portfolio-activation");
    const preview = await previewActivation(PORTFOLIO, { [MUTHU]: 1 });
    expect(preview.strategies.find((s) => s.strategyId === AFTERNOON)?.cells[0]?.status).toBe("already-active");
  });

  it("puts a cancelled afternoon strategy back on the auto-activation queue", async () => {
    live = [
      execution({
        _id: "live-fill",
        strategy_id: "cccccccccccccccccccccc99",
        name: "slot-filler",
        status: "StrategyStatus.Live",
        active_on_server: true,
      }),
      execution({ _id: "a1", strategy_id: AFTERNOON, name: "BNE_V1_afternoon_dte0_1300", status: "StrategyStatus.Stopped", active_on_server: false }),
    ];
    // Fill the 10-slot plan so the cancelled strategy can only wait in the queue.
    live.push(
      ...Array.from({ length: 9 }, (_, i) =>
        execution({
          _id: `fill-${i}`,
          strategy_id: `dddddddddddddddddddddd${i}`,
          name: `filler-${i}`,
          status: "StrategyStatus.Live",
          active_on_server: true,
        }),
      ),
    );
    kv.set("auto_activation", {
      date: TODAY,
      assignments: [{ portfolioId: PORTFOLIO, portfolioName: "BNE_V1_basket", brokerIds: [MUTHU], ratios: { [MUTHU]: 1 }, enabledAt: NOW.toISOString() }],
      hedgeReserve: 0,
      attempts: {},
      missed: [],
      warned: [],
      events: [],
    });
    const { autoActivationStatus } = await import("@/lib/server/services/auto-activation");
    const state = await autoActivationStatus();
    expect(state.queue.map((q) => q.strategyId)).toContain(AFTERNOON);
    expect(state.queue.find((q) => q.strategyId === AFTERNOON)?.status).toBe("queued");
  });
});
