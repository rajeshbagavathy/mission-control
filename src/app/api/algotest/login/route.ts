import { refreshSession } from "@/lib/server/algotest/session";
import { handle } from "@/lib/server/http";

export function POST() {
  return handle(async () => {
    const s = await refreshSession();
    return { connected: true, expiresAt: s.expiresAt, refreshedAt: s.refreshedAt };
  });
}
