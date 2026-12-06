import "server-only";

import { connection } from "next/server";

import { AlgoApiError } from "@/lib/server/algotest/client";
import { AlgoLoginError } from "@/lib/server/algotest/session";

/** Wraps a route body so upstream failures come back as JSON the UI can show. */
export async function handle<T>(fn: () => Promise<T>): Promise<Response> {
  await connection();
  try {
    return Response.json(await fn());
  } catch (err) {
    const status = err instanceof AlgoLoginError ? 401 : err instanceof AlgoApiError ? 502 : 500;
    const message = err instanceof Error ? err.message : String(err);
    console.error("[api]", message);
    return Response.json({ error: message }, { status });
  }
}
