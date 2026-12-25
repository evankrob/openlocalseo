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

export async function api<T = unknown>(method: string, path: string, body?: unknown): Promise<T> {
  const workspace = getWorkspaceId();
  const request = {
    method,
    headers: {
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
      ...(workspace ? { "x-workspace-id": workspace } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  };
  // The browser only says "Failed to fetch" here, which means nothing to most people.
  const res = await fetch(`/api${path}`, request).catch(() => {
    throw new ApiError("NETWORK", "Could not reach the app. Check your connection and try again.", 0);
  });
  const json = parse(await res.text(), res);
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
