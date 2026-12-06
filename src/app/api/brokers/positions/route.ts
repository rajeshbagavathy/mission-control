import { ADAPTERS, brokerPositions, type BrokerKind } from "@/lib/server/brokers";
import { handle } from "@/lib/server/http";

/** F&O net positions straight from each broker's API (no login is triggered). */
export function GET() {
  return handle(async () => ({
    brokers: await Promise.all(
      (Object.keys(ADAPTERS) as BrokerKind[]).map(async (kind) => {
        try {
          return { kind, positions: await brokerPositions(kind, { login: "never" }), error: null };
        } catch (err) {
          return { kind, positions: [], error: err instanceof Error ? err.message : String(err) };
        }
      }),
    ),
  }));
}
