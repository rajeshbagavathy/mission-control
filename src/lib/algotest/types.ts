// Shapes of AlgoTest's internal web-app API (api.algotest.in), captured from the
// live web app. Only the fields this app reads are typed; everything else passes
// through untouched.

export type BrokerType = `Broker.${string}`;

export interface AlgoBroker {
  _id: string;
  alias: string;
  broker: BrokerType;
  configured: boolean;
  deleted: boolean;
  logged_until: string | null;
  margin?: { available: number; updated_ts: string } | null;
  v2_settings?: {
    non_signal_settings?: {
      state?: {
        config?: {
          StopLoss: number | null;
          Target: number | null;
          LockAndTrail: unknown;
          OverallTrailSL: unknown;
        };
        strategies?: string[];
      };
    };
  };
}

export interface TradeFill {
  price: number;
  quantity: number;
  trigger_price: number;
  trigger_timestamp: string;
  traded_timestamp: string;
  exchange_timestamp: string;
  underlying_at_trade: number;
  underlying_trigger_price: number;
}

export type PositionType = "PositionType.Sell" | "PositionType.Buy";

export interface ExecutionLeg {
  id: string;
  symbol: string;
  token: string; // e.g. "NSE_54532" / "BSE_862111" - exchange + exchange token
  option: "CE" | "PE" | "FUT" | string;
  strike: number;
  expiry_date: string; // "2026-10-29 15:40:00"
  lot_size: number;
  quantity: number;
  position: PositionType;
  status: number; // 0 = pending, 1 = open, 2 = closed
  last_saw_price?: number;
  /** Execution info only: the leg's SL as an option price - current (trails) and as first set. */
  display_sl_value?: number | null;
  initial_sl_value?: number | null;
  entry_trade?: TradeFill | null;
  exit_trade?: TradeFill | null;
}

export type StrategyStatus =
  | "StrategyStatus.SquaredOff"
  | "StrategyStatus.Stopped"
  | "StrategyStatus.Error"
  | string;

export interface Execution {
  _id: string;
  broker: string; // broker _id
  broker_type: BrokerType;
  name: string;
  strategy_id: string;
  ticker: string;
  status: StrategyStatus;
  active_on_server: boolean;
  creation_ts: string;
  entry_time: string;
  exit_time: string;
  portfolio: string | null;
  legs: ExecutionLeg[];
}

export interface ExecutionNotification {
  level: number; // 10 info, 20 warning, 30 error
  message: string;
  timestamp: string; // naive IST
}

/** `GET /execution/v2/execution-info/<id>` - the execution plus the settings it was activated with. */
export interface ExecutionInfo extends Execution {
  notifications: ExecutionNotification[];
  /** Strategy-level MTM stop/lock per trade, in rupees. */
  trades?: { id: string; display_sl_value: number | null; display_target_value: number | null; lock_activated?: boolean }[];
  config?: {
    ExecutionConfig?: { LotMultiplier?: number; MarginAutoSquareOff?: boolean };
  };
}

/** `GET /strategy_execution_config/<strategyId>` - what the "Edit Execution" popup edits. */
export interface StrategyExecutionConfig {
  _id: string;
  dte: number[];
  is_weekdays?: boolean;
  execution_config_base: { Multiplier: number; MarginAutoSquareOff: boolean; LikeBacktester: boolean; TimeDelta: number };
  /** null until "Edit Execution" is saved once; activation fails with "Execution configuration is missing" until then. */
  execution_config_extra: { ListOfLegExecutionConfig: unknown[] } | null;
  weekdays?: Record<string, boolean>;
}

/** `POST /strategy_execution_config/<strategyId>` - what the "Edit Execution" popup saves. */
export interface StrategyExecutionConfigBody {
  execution_config_base: StrategyExecutionConfig["execution_config_base"];
  execution_config_extra: { ListOfLegExecutionConfig: unknown[] };
  is_weekdays: boolean;
  dte: number[];
  weekdays: Record<string, boolean>;
  view_config: { advanced_exec_config_modal: boolean };
}

/** One strategy inside `GET /portfolio/<id>`; `multiplier` and `dte` are the portfolio's own settings for it. */
export interface PortfolioStrategy {
  _id: string; // also the executable strategy id that activation takes
  name: string;
  checked: boolean;
  multiplier: number;
  dte: number[];
  underlying: string;
  strategy_type: string;
  entry_time: number; // minutes after midnight IST
  exit_time: number;
  entry_indicator: unknown;
  exit_indicator: unknown;
  entry_time_delta: number;
  reentry_restriction: unknown;
  is_shared: boolean;
  num_original_legs: number;
}

export interface Portfolio {
  name: string;
  strategies: PortfolioStrategy[];
}

/** Backtest leg: [entryPrice, exitPrice, lotSize, side (-1 sell, 1 buy), entryYmd, entrySec, exitYmd, exitSec, option, strike, expiryYmd]. */
export type BacktestLeg = [number, number, number, number, number, number, number, number, string, number, number];

/** Backtest trade: [entryYmd, entrySec, spotAtEntry, exitYmd, exitSec, spotAtExit, legs]; seconds are after midnight IST. */
export type BacktestTrade = [number, number, number, number, number, number, BacktestLeg[]];

export interface PortfolioBacktestItem {
  _id: string; // one of the ids POST /backtest_portfolio returned
  item_id: string; // portfolio strategy id
  status: string;
  results?: {
    summary: Record<string, number | string>;
    trade_wise_results: BacktestTrade[]; // P&L is per 1 lot, before slippage
    trading_days: number[];
    result_file_path?: string;
  };
}

/** `GET /backtest_portfolio/<portfolioId>` - the latest portfolio backtest run. */
export interface PortfolioBacktest {
  status: "running" | "completed" | "failed" | string;
  progress: number;
  results: PortfolioBacktestItem[];
}

/** One row of `GET /executable-strategies` (the Algo Trade → Activation list). */
export interface ExecutableStrategy {
  _id: string;
  name: string;
  ticker: string;
  strategy_type: string;
  entry_indicator: unknown;
  exit_indicator: unknown;
  entry_time_delta: number;
  reentry_restriction: unknown;
  is_shared: boolean;
  num_original_legs?: number;
}

/** `POST /execution/v2/start` - what the "Select Broker" popup's Activate button sends. */
export interface StartExecutionBody {
  strategies: Record<
    string,
    { entry_time: string; exit_time: string; reentry_time_restriction: string | null; is_shared: boolean; name: string }
  >;
  execution_type: "live";
  /** broker _id -> total lot multiplier for that account */
  brokers: Record<string, number>;
}

export interface MarginCalcPosition {
  Ticker: string;
  Expiry: string; // "03-Nov-26"
  Strike: number;
  InstrumentType: "CE" | "PE" | "FUT";
  NetQty: number; // + long, - short
}

export interface MarginCalcResult {
  FinalExposure: number;
  FinalSpan: number;
  MarginBenefit: number;
}

export const UNDERLYING_TOKENS: Record<string, string> = {
  NIFTY: "NSE_0",
  BANKNIFTY: "NSE_4",
  FINNIFTY: "NSE_27",
  MIDCPNIFTY: "NSE_65",
  SENSEX: "BSE_1",
  BANKEX: "BSE_12",
};
