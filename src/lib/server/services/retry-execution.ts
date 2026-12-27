import "server-only";

import type { ExecutableStrategy, ExecutionInfo } from "@/lib/algotest/types";
import { strategyKey } from "@/lib/analytics/positions";
import {
  getStrategyExecutionConfig,
  saveStrategyExecutionConfig,
  searchExecutableStrategies,
  startExecution,
} from "@/lib/server/algotest/client";
import { executionTimes } from "@/lib/server/algotest/prices";
import { DEFAULT_LEG_CONFIG } from "@/lib/server/services/portfolio-activation";

/** The executable strategy with this exact name (and id, when given). */
export async function findExecutableStrategy(name: string, id?: string): Promise<ExecutableStrategy> {
  const strategy = (await searchExecutableStrategies(name)).find((s) => (id ? s._id === id : s.name.toLowerCase() === name.toLowerCase()));
  if (!strategy) throw new Error(`Strategy ${name} not found in AlgoTest's executable strategies`);
  return strategy;
}

/**
 * Activates `strategy` on one broker with `lots`, the way it's done by hand: Edit Execution
 * to Multiplier = lots, Activate on that one broker ("lots x 1"), then put the strategy's
 * Multiplier back so later activations are unaffected. Past the entry time, AlgoTest enters
 * immediately.
 */
export async function activateWithLots(strategy: ExecutableStrategy, brokerId: string, lots: number): Promise<{ previousMultiplier: number }> {
  if (!Number.isInteger(lots) || lots < 1) throw new Error(`Invalid lot count ${lots}`);
  const name = strategyKey(strategy.name);

  const times = await executionTimes({
    [strategy._id]: {
      ticker: strategy.ticker,
      reentry_restriction: strategy.reentry_restriction,
      strategy_type: strategy.strategy_type,
      entry_indicator: strategy.entry_indicator,
      exit_indicator: strategy.exit_indicator,
      entry_time_delta: strategy.entry_time_delta,
    },
  });
  const t = times[strategy._id];
  if (!t) throw new Error("AlgoTest returned no entry/exit time");

  const config = await getStrategyExecutionConfig(strategy._id);
  // AlgoTest refuses to activate until Edit Execution has been saved once.
  const extra = config.execution_config_extra ?? {
    ListOfLegExecutionConfig: strategy.num_original_legs ? Array.from({ length: strategy.num_original_legs }, () => DEFAULT_LEG_CONFIG) : [],
  };
  if (!extra.ListOfLegExecutionConfig.length) throw new Error("Strategy has no execution config saved");
  const save = (multiplier: number) =>
    saveStrategyExecutionConfig(strategy._id, {
      execution_config_base: { ...config.execution_config_base, Multiplier: multiplier },
      execution_config_extra: extra,
      is_weekdays: config.is_weekdays ?? false,
      dte: config.dte,
      weekdays: config.weekdays ?? {},
      view_config: { advanced_exec_config_modal: true },
    });

  const previousMultiplier = config.execution_config_base.Multiplier;
  await save(lots);
  try {
    await startExecution({
      strategies: {
        [strategy._id]: {
          entry_time: t.entry_datetime,
          exit_time: t.exit_datetime,
          reentry_time_restriction: t.reentry_restriction_time,
          is_shared: strategy.is_shared,
          name,
        },
      },
      execution_type: "live",
      brokers: { [brokerId]: lots },
    });
  } finally {
    if (previousMultiplier !== lots) {
      await save(previousMultiplier).catch((err) =>
        console.error(`[activate] could not restore Multiplier ${previousMultiplier} on ${name}:`, err),
      );
    }
  }
  return { previousMultiplier };
}

/** Re-activates a margin-rejected strategy on its own broker with `lots`. */
export async function executeRetry(info: ExecutionInfo, lots: number): Promise<{ previousMultiplier: number }> {
  const { assertHedgeStrategiesReady } = await import("@/lib/server/services/hedge-planner");
  await assertHedgeStrategiesReady([info.ticker]);
  const strategy = await findExecutableStrategy(strategyKey(info.name), info.strategy_id);
  return activateWithLots(strategy, info.broker, lots);
}
