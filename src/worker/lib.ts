// Small shared helpers.
export const newId = () => crypto.randomUUID();
export const nowIso = (now: Date = new Date()) => now.toISOString();

export async function sha256Hex(input: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(input));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export function randomToken(bytes = 32): string {
  const buf = crypto.getRandomValues(new Uint8Array(bytes));
  return btoa(String.fromCharCode(...buf)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/**
 * An error reduced to what is safe to log. Query errors (drizzle's "Failed
 * query: ... params: ...") carry the bound values, which can be secrets such as
 * a webhook URL or signing secret, so the params and anything after are cut.
 */
export function errorForLog(error: unknown): { name: string; message: string; cause?: { name: string; message: string } } {
  const strip = (message: string) => message.replace(/\bparams:[\s\S]*$/i, "params: [redacted]").slice(0, 500);
  if (!(error instanceof Error)) return { name: "unknown", message: "non-Error thrown" };
  const cause = error.cause instanceof Error ? { name: error.cause.name, message: strip(error.cause.message) } : undefined;
  return { name: error.name, message: strip(error.message), ...(cause ? { cause } : {}) };
}

export function chunk<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}
