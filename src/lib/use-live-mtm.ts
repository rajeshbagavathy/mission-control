"use client";

import { useSyncExternalStore } from "react";

import type { LiveMtm } from "@/lib/server/services/live-mtm";

// One EventSource for the whole tab, shared by every component showing live MTM.
let source: EventSource | null = null;
let latest: LiveMtm | null = null;
const subscribers = new Set<() => void>();
let closeTimer: ReturnType<typeof setTimeout> | null = null;

function open() {
  if (source) return;
  source = new EventSource("/api/live");
  source.onmessage = (ev) => {
    latest = JSON.parse(ev.data) as LiveMtm;
    subscribers.forEach((fn) => fn());
  };
}

function subscribe(fn: () => void) {
  subscribers.add(fn);
  if (closeTimer) clearTimeout(closeTimer);
  closeTimer = null;
  open();
  return () => {
    subscribers.delete(fn);
    if (subscribers.size) return;
    // Page changes unmount and remount within a tick; keep the stream across them.
    closeTimer = setTimeout(() => {
      if (subscribers.size) return;
      source?.close();
      source = null;
    }, 5_000);
  };
}

/** Live MTM per account, updated on every price tick (null until the first push). */
export function useLiveMtm(): LiveMtm | null {
  return useSyncExternalStore(
    subscribe,
    () => latest,
    () => null,
  );
}
