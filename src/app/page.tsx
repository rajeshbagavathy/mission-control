import { Suspense } from "react";

import { SummaryView } from "@/components/views/summary-view";

export default function Page() {
  return (
    <Suspense>
      <SummaryView />
    </Suspense>
  );
}
