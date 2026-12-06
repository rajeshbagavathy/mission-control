import { z } from "zod";

import { getBrokers } from "@/lib/server/algotest/client";
import { ADAPTERS, kindFor, kindsFor, type BrokerKind } from "@/lib/server/brokers";
import { apiKindAmong } from "@/lib/server/services/broker-api";
import { accountFunds } from "@/lib/server/services/funds";
import { handle } from "@/lib/server/http";
import { defaultHedgeLimit, hedgeLimitFor, tradingLotRatio } from "@/lib/server/services/hedge-planner";
import { defaultLotRatio } from "@/lib/server/services/portfolio-activation";
import { getSettings, hideAccount, unhideAccount, updateSettings } from "@/lib/server/services/settings";

const Patch = z.object({
  allocations: z.record(z.string(), z.number().positive()).optional(),
  priceSource: z.enum(["algotest", "fyers"]).optional(),
  lotRatios: z.record(z.string(), z.number().positive().max(4)).optional(),
  autoMarginRetry: z.boolean().optional(),
  hedgeMode: z.enum(["off", "dry-run", "live"]).optional(),
  autoEarlyClose: z.boolean().optional(),
  hedgeLimits: z.record(z.string(), z.number().int().min(0).max(200)).optional(),
  linkedAccounts: z
    .array(z.array(z.string()).min(2))
    .refine((groups) => new Set(groups.flat()).size === groups.flat().length, "An account can only be in one link")
    .optional(),
  brokerApiAccounts: z.partialRecord(z.enum(Object.keys(ADAPTERS) as [BrokerKind, ...BrokerKind[]]), z.string()).optional(),
  /** Hide this AlgoTest broker from Mission Control (does not delete it on AlgoTest). */
  hideAccount: z.string().min(1).optional(),
  /** Bring a previously hidden broker back into Mission Control. */
  restoreAccount: z.string().min(1).optional(),
});

export function GET() {
  return handle(async () => {
    const brokers = await getBrokers({ includeHidden: true });
    const hidden = new Set(getSettings().hiddenAccounts);
    return {
      settings: getSettings(),
      brokers: await Promise.all(
        brokers.map(async (b) => {
          const isHidden = hidden.has(b._id);
          const apiKind = apiKindAmong(b, brokers);
          const { funds } = isHidden ? { funds: null } : await accountFunds(b, { login: "never" });
          return {
            id: b._id,
            alias: b.alias,
            brokerType: b.broker.replace("Broker.", ""),
            kind: kindFor(b.broker),
            apiKind,
            apiKinds: kindsFor(b.broker).map((k) => ({ kind: k, label: ADAPTERS[k].label })),
            fundsSource: funds?.source ?? null,
            available: funds?.available ?? null,
            defaultLotRatio: defaultLotRatio(b.broker),
            tradingLotRatio: tradingLotRatio(b),
            hedgeLimit: hedgeLimitFor(b),
            defaultHedgeLimit: defaultHedgeLimit(b),
            hidden: isHidden,
          };
        }),
      ),
    };
  });
}

export async function PUT(req: Request) {
  return handle(async () => {
    const body = Patch.parse(await req.json());
    if (body.hideAccount && body.restoreAccount) throw new Error("Hide and restore cannot be sent together.");
    if (body.hideAccount) return hideAccount(body.hideAccount);
    if (body.restoreAccount) return unhideAccount(body.restoreAccount);
    const { hideAccount: _h, restoreAccount: _r, ...patch } = body;
    return updateSettings(patch);
  });
}
