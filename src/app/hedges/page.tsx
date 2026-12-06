import { Suspense } from "react";

import { HedgesView } from "@/components/views/hedges-view";

export default function Page() {
  return (
    <Suspense>
      <HedgesView />
    </Suspense>
  );
}
