import { z } from "zod";

import { getBrokers } from "@/lib/server/algotest/client";
import { ADAPTERS, brokerApiStatus, brokerFunds, loginBroker, type BrokerKind } from "@/lib/server/brokers";
import { handle } from "@/lib/server/http";
import { apiOwnerAmong } from "@/lib/server/services/broker-api";

const Login = z.object({ kind: z.enum(Object.keys(ADAPTERS) as [BrokerKind, ...BrokerKind[]]) });

async function snapshot(raw: boolean) {
  const brokers = await getBrokers().catch(() => []);
  return Promise.all(
    brokerApiStatus().map(async (s) => {
      const owner = apiOwnerAmong(s.kind, brokers);
      const account = brokers.find((b) => b._id === owner);
      const funds = s.connected ? await brokerFunds(s.kind, { login: "never" }).catch((err: Error) => err) : null;
      return {
        ...s,
        account: account ? { id: account._id, alias: account.alias } : null,
        funds:
          funds && !(funds instanceof Error)
            ? {
                available: funds.available,
                used: funds.used,
                cash: funds.cash,
                collateral: funds.collateral,
                fetchedAt: funds.fetchedAt,
                ...(raw ? { raw: funds.raw } : {}),
              }
            : null,
        fundsError: funds instanceof Error ? funds.message : null,
      };
    }),
  );
}

/** Broker API connection state and live funds. `?raw=1` adds the broker's unmapped funds payload. */
export function GET(req: Request) {
  return handle(async () => ({ brokers: await snapshot(new URL(req.url).searchParams.get("raw") === "1") }));
}

/** Manual login, allowed at any time. */
export async function POST(req: Request) {
  return handle(async () => {
    const { kind } = Login.parse(await req.json());
    await loginBroker(kind);
    return { brokers: await snapshot(false) };
  });
}
