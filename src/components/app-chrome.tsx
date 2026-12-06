"use client";

import { usePathname } from "next/navigation";

import { AppHeader } from "@/components/app-header";
import { CarryoverBanner } from "@/components/carryover-banner";
import { WatcherBanner } from "@/components/watcher-banner";

export function AppChrome({ children }: { children: React.ReactNode }) {
  const pathname = usePathname();
  if (pathname === "/login") return <main className="min-w-0 flex-1 p-6">{children}</main>;
  return (
    <>
      <WatcherBanner />
      <AppHeader />
      <CarryoverBanner />
      <main className="min-w-0 flex-1 p-6">{children}</main>
    </>
  );
}
