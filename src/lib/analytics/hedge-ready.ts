export interface HedgeCheck {
  name: string;
  found: boolean;
  configSaved: boolean | null;
}

/** Names of hedge strategies that are missing, or found but without a saved Edit Execution config. */
export function hedgeStrategiesNotReady(checks: HedgeCheck[]): string[] {
  return checks.filter((s) => !s.found || s.configSaved !== true).map((s) => (!s.found ? `${s.name} (not found)` : `${s.name} (execution config not saved)`));
}
