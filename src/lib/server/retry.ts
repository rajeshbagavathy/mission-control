import "server-only";

/** Undici / upstream blips under concurrent AlgoTest + broker pollers. */
export function isTransient(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /fetch failed|ECONNRESET|ETIMEDOUT|ECONNREFUSED|socket|aborted|timeout|UND_ERR|HTTP 5\d\d/i.test(msg);
}

export async function retryTransient<T>(label: string, fn: () => Promise<T>, attempts = 3): Promise<T> {
  let last: unknown;
  for (let i = 0; i < attempts; i++) {
    try {
      return await fn();
    } catch (err) {
      last = err;
      if (!isTransient(err) || i === attempts - 1) throw err;
      console.warn(`[${label}] retry ${i + 1}/${attempts - 1}:`, err instanceof Error ? err.message : err);
      await new Promise((r) => setTimeout(r, 250 * (i + 1)));
    }
  }
  throw last;
}
