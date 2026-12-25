export class ApiError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly status: number,
  ) {
    super(message);
  }
}

const WORKSPACE_KEY = "olseo_workspace";
export const getWorkspaceId = () => localStorage.getItem(WORKSPACE_KEY);
export const setWorkspaceId = (id: string) => localStorage.setItem(WORKSPACE_KEY, id);

/** Error pages from a proxy or a crashed server are HTML, not JSON. */
function parse(text: string, res: Response) {
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    throw new ApiError("INTERNAL_ERROR", `The app returned an unexpected answer (${res.status}). Try again.`, res.status);
  }
}

/** Long enough for the slowest honest answer; without a limit a lost one leaves its button stuck for good. */
const TIMEOUT_MS = { read: 30_000, write: 60_000 };

/** No answer came back (as opposed to the app saying no), so a write may still have gone through. */
export const isUnanswered = (error: unknown) => error instanceof ApiError && error.status === 0;

export async function api<T = unknown>(method: string, path: string, body?: unknown): Promise<T> {
  const workspace = getWorkspaceId();
  const request = {
    method,
    headers: {
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
      ...(workspace ? { "x-workspace-id": workspace } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(method === "GET" ? TIMEOUT_MS.read : TIMEOUT_MS.write),
  };
  let res: Response;
  let text: string;
  try {
    res = await fetch(`/api${path}`, request);
    text = await res.text();
  } catch (error) {
    // The browser only says "Failed to fetch" here, which means nothing to most people.
    if ((error as Error | null)?.name === "TimeoutError") throw new ApiError("TIMEOUT", "The app took too long to answer. Try again in a moment.", 0);
    throw new ApiError("NETWORK", "Could not reach the app. Check your connection and try again.", 0);
  }
  const json = parse(text, res);
  if (!res.ok) {
    const err = json?.error ?? { code: "INTERNAL_ERROR", message: res.statusText || `The app returned an error (${res.status}). Try again.` };
    throw new ApiError(err.code, err.message, res.status);
  }
  return json as T;
}

export const get = <T,>(path: string) => api<T>("GET", path);
export const post = <T,>(path: string, body?: unknown) => api<T>("POST", path, body ?? {});
export const put = <T,>(path: string, body: unknown) => api<T>("PUT", path, body);
export const patch = <T,>(path: string, body: unknown) => api<T>("PATCH", path, body);
export const del = <T,>(path: string) => api<T>("DELETE", path);
