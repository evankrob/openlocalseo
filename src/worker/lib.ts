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

/** A short identifier-like token (error name or driver code), or undefined for anything free-form. */
const token = (value: unknown): string | undefined => (typeof value === "string" && /^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(value) ? value : undefined);

/** Only the error's class and driver code: no message at all, so no bound value can ride along. */
export function errorCodeForLog(error: unknown): { name: string; code?: string } {
  if (!(error instanceof Error)) return { name: "unknown" };
  const code = token((error as { code?: unknown }).code) ?? token((error.cause as { code?: unknown } | undefined)?.code);
  return { name: token(error.name) ?? "Error", ...(code ? { code } : {}) };
}

/**
 * An error reduced to what is safe to log in general. Query errors (drizzle's
 * "Failed query: ... params: ...") carry the bound values, so the params and
 * anything after are cut, and the driver's cause is reduced to its name/code
 * (its free-form message can quote values). Code that handles secrets logs
 * `errorCodeForLog` instead.
 */
export function errorForLog(error: unknown): { name: string; message: string; cause?: { name: string; code?: string } } {
  const strip = (message: string) => message.replace(/\bparams:[\s\S]*$/i, "params: [redacted]").slice(0, 500);
  if (!(error instanceof Error)) return { name: "unknown", message: "non-Error thrown" };
  const cause = error.cause instanceof Error ? errorCodeForLog(error.cause) : undefined;
  return { name: error.name, message: strip(error.message), ...(cause ? { cause } : {}) };
}

export function chunk<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}
