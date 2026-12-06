import { Suspense } from "react";

import { RetriesView } from "@/components/views/retries-view";

export default function Page() {
  return (
    <Suspense>
      <RetriesView />
    </Suspense>
  );
}
