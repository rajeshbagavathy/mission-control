import { connection } from "next/server";

import { computeLiveMtm, holdLiveMtm, lastTickAt } from "@/lib/server/services/live-mtm";

const PUSH_MS = 500;
const HEARTBEAT_MS = 15_000;

/** Server-sent events: live MTM per account, pushed at most every 500ms while prices tick. */
export async function GET(request: Request) {
  await connection();
  const release = await holdLiveMtm();
  const encoder = new TextEncoder();
  let timer: ReturnType<typeof setInterval> | null = null;
  let closed = false;

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      let sentTick: number | null | undefined;
      let sentAt = 0;
      const push = () => {
        if (closed) return;
        const tick = lastTickAt();
        const now = Date.now();
        if (tick === sentTick && now - sentAt < HEARTBEAT_MS) return;
        sentTick = tick;
        sentAt = now;
        try {
          controller.enqueue(encoder.encode(`data: ${JSON.stringify(computeLiveMtm())}\n\n`));
        } catch {
          cleanup();
        }
      };
      const cleanup = () => {
        if (closed) return;
        closed = true;
        if (timer) clearInterval(timer);
        release();
        try {
          controller.close();
        } catch {}
      };
      push();
      timer = setInterval(push, PUSH_MS);
      request.signal.addEventListener("abort", cleanup);
    },
    cancel() {
      if (closed) return;
      closed = true;
      if (timer) clearInterval(timer);
      release();
    },
  });

  return new Response(stream, {
    headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-cache, no-transform", Connection: "keep-alive" },
  });
}
