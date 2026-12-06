export async function register() {
  if (process.env.NEXT_RUNTIME === "nodejs") {
    const { wipeDailyDataIfDue } = await import("@/lib/server/services/daily-wipe");
    const { startMarginWatcher } = await import("@/lib/server/services/margin-watch");
    const { startBrokerSessionKeeper } = await import("@/lib/server/brokers/keeper");
    wipeDailyDataIfDue();
    startMarginWatcher();
    startBrokerSessionKeeper();
  }
}
