function apiError(data: unknown, status: number): string {
  if (data && typeof data === "object" && "error" in data) {
    const err = (data as { error?: unknown }).error;
    if (typeof err === "string" && err) return err;
  }
  return `HTTP ${status}`;
}

export async function fetcher<T>(url: string): Promise<T> {
  const res = await fetch(url, { cache: "no-store" });
  const data = await res.json().catch(() => ({ error: `HTTP ${res.status}` }));
  // Only fail on non-OK HTTP. Success payloads can nest `error: null` (e.g. per-broker reconcile).
  if (!res.ok) throw new Error(apiError(data, res.status));
  return data as T;
}

export async function send<T>(url: string, method: "POST" | "PUT", body?: unknown): Promise<T> {
  const res = await fetch(url, {
    method,
    headers: body !== undefined ? { "Content-Type": "application/json" } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({ error: `HTTP ${res.status}` }));
  if (!res.ok) throw new Error(apiError(data, res.status));
  return data as T;
}
