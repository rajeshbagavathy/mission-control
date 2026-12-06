"use client";

import {
  Activity,
  ArrowLeftRight,
  ChartSpline,
  FlaskConical,
  Gauge,
  LayoutDashboard,
  Radar,
  Rocket,
  RotateCcw,
  Settings,
  Shield,
  TrendingDown,
} from "lucide-react";
import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";

import { LiveMtmStrip } from "@/components/live-mtm-strip";
import { StatusBadges } from "@/components/status-bar";
import { ThemeToggle } from "@/components/theme-toggle";
import { cn } from "@/lib/utils";

const NAV = [
  { href: "/", label: "Summary", icon: LayoutDashboard },
  { href: "/capital", label: "Capital", icon: Gauge },
  { href: "/positions", label: "Positions", icon: ArrowLeftRight },
  { href: "/payoff", label: "Payoff", icon: ChartSpline },
  { href: "/risk", label: "Risk", icon: Activity },
  { href: "/slippage", label: "Slippage", icon: TrendingDown },
  { href: "/retries", label: "Margin retries", icon: RotateCcw },
  { href: "/hedges", label: "Hedges", icon: Shield },
  { href: "/backtest-compare", label: "Backtest vs live", icon: FlaskConical },
  { href: "/activate", label: "Activate", icon: Rocket },
  { href: "/settings", label: "Settings", icon: Settings },
] as const;

export function AppHeader() {
  const pathname = usePathname();
  const router = useRouter();
  return (
    <header className="sticky top-0 z-20 flex flex-wrap items-center gap-x-6 gap-y-2 border-b bg-background/80 px-6 py-2 backdrop-blur">
      <Link href="/" className="flex items-center gap-2">
        <Radar className="size-5 text-primary" />
        <span className="font-semibold tracking-tight">Mission Control</span>
      </Link>
      <nav className="flex flex-wrap items-center gap-1">
        {NAV.map(({ href, label, icon: Icon }) => {
          const active = href === "/" ? pathname === "/" : pathname.startsWith(href);
          return (
            <Link
              key={href}
              href={href}
              title={label}
              className={cn(
                "flex items-center gap-1.5 rounded-md px-2.5 py-1.5 text-sm text-muted-foreground transition-colors hover:bg-accent hover:text-foreground",
                active && "bg-accent text-foreground",
              )}
            >
              <Icon className="size-4" />
              <span className="hidden lg:inline">{label}</span>
            </Link>
          );
        })}
      </nav>
      <div className="ml-auto flex items-center gap-2">
        <LiveMtmStrip />
        <StatusBadges />
        <ThemeToggle />
        <button
          type="button"
          className="rounded-md px-2 py-1 text-sm text-muted-foreground hover:bg-accent hover:text-foreground"
          onClick={() => {
            void fetch("/api/auth/logout", { method: "POST" }).then(() => router.replace("/login"));
          }}
        >
          Sign out
        </button>
      </div>
    </header>
  );
}
