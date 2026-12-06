import { Suspense } from "react";

import { BacktestCompareView } from "@/components/views/backtest-compare-view";

export default function Page() {
  return (
    <Suspense>
      <BacktestCompareView />
    </Suspense>
  );
}
