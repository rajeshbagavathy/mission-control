import { Suspense } from "react";

import { ActivateView } from "@/components/views/activate-view";

export default function Page() {
  return (
    <Suspense>
      <ActivateView />
    </Suspense>
  );
}
