import { Suspense } from "react";

import { SlippageView } from "@/components/views/slippage-view";

export default function Page() {
  return (
    <Suspense>
      <SlippageView />
    </Suspense>
  );
}
