import { useState } from "react";

/**
 * Form values as the server's copy plus what was typed since. A refetch or a
 * finished save updates the untouched fields and never replaces newer typing.
 */
export function useEdits<T extends object>(server: T | undefined) {
  const [edits, setEdits] = useState<Partial<T>>({});
  return {
    values: server ? { ...server, ...edits } : null,
    edits,
    dirty: Object.keys(edits).length > 0,
    set: <K extends keyof T>(key: K, value: T[K]) => setEdits((current) => ({ ...current, [key]: value })),
    /** Drops the edits that were saved; ones changed since stay. */
    saved: (sent: Partial<T>) => setEdits((current) => withoutSaved(current, sent)),
  };
}

export function withoutSaved<T extends object>(current: Partial<T>, sent: Partial<T>): Partial<T> {
  return Object.fromEntries(Object.entries(current).filter(([key, value]) => !(key in sent) || sent[key as keyof T] !== value)) as Partial<T>;
}
