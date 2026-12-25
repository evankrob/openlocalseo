// Everything the app shows about demo data: the labels, and the buttons that
// load and remove it. The rules themselves live on the server (src/worker/demo).
import { useMutation, useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { useOutletContext } from "react-router-dom";
import { del, get, api } from "../lib/api";
import type { Me } from "../lib/types";
import { Badge, Button, ErrorNote } from "./ui";

export function DemoBadge({ className }: { className?: string }) {
  return <Badge tone="warning" className={className}>Demo data</Badge>;
}

/** Says that what follows is made up. It prints too, so a saved PDF keeps the label. */
export function DemoNotice({ children, action, id }: { children: ReactNode; action?: ReactNode; id?: string }) {
  return (
    <div id={id} tabIndex={id ? -1 : undefined} role="note" aria-label="Demo data" className="print-colors flex flex-wrap items-center justify-between gap-3 rounded-lg border border-warning/60 bg-warning/20 px-4 py-3 text-sm">
      <p className="min-w-0 flex-1 basis-64"><strong>Demo data.</strong> {children}</p>
      {action}
    </div>
  );
}

const NOTICE_ID = "demo-notice";

/** The pressed button goes away with the change, so keyboard focus moves to what replaced it. */
async function reloadAndFocus(qc: QueryClient, selector: string) {
  await qc.invalidateQueries();
  requestAnimationFrame(() => {
    const el = document.querySelector<HTMLElement>(selector);
    if (!el) return;
    if (el.tabIndex < 0) el.tabIndex = -1;
    el.focus();
  });
}

function useDemo() {
  const me = useOutletContext<Me>();
  const list = useQuery({ queryKey: ["businesses"], queryFn: () => get<Array<{ isDemo: boolean }>>("/businesses") });
  return { admin: me.workspace.role !== "member", businesses: list.data };
}

/** For empty states. Shows only while the workspace has no business at all, to someone who may change it. */
export function LoadDemoButton() {
  const qc = useQueryClient();
  const { admin, businesses } = useDemo();
  const load = useMutation({
    // No body: the route reads none, and a local server drops the connection
    // of a request whose body went unread, failing the next one.
    mutationFn: () => api("POST", "/demo"),
    onSuccess: () => reloadAndFocus(qc, `#${NOTICE_ID}`),
  });
  if (!admin || businesses?.length !== 0) return null;
  return (
    <div className="mx-auto mt-5 max-w-sm space-y-2">
      <p>Just looking around? Fill the app with made-up businesses and scans. It is free, and you can remove it at any time.</p>
      <Button type="button" variant="outline" disabled={load.isPending} onClick={() => load.mutate()}>{load.isPending ? "Loading demo data..." : "Load demo data"}</Button>
      <ErrorNote error={load.error} />
    </div>
  );
}

/** The banner on the list pages while demo data is loaded, with the way to remove it. */
export function DemoBanner() {
  const qc = useQueryClient();
  const { admin, businesses } = useDemo();
  const remove = useMutation({ mutationFn: () => del("/demo"), onSuccess: () => reloadAndFocus(qc, "main h1") });
  const count = businesses?.filter((b) => b.isDemo).length ?? 0;
  if (count === 0) return null;
  const confirmText = `Remove the demo data? This deletes the ${count} made-up businesses with their grids and scans. Any client report links you made for them stop working. Your own businesses are not touched. This cannot be undone.`;
  return (
    <>
      <DemoNotice
        id={NOTICE_ID}
        action={admin && <Button type="button" size="sm" variant="outline" className="no-print" disabled={remove.isPending} onClick={() => { if (confirm(confirmText)) remove.mutate(); }}>{remove.isPending ? "Removing..." : "Remove demo data"}</Button>}
      >
        Businesses marked &ldquo;Demo data&rdquo; and their rankings are made up. They never run scans or cost anything.
      </DemoNotice>
      <ErrorNote error={remove.error} />
    </>
  );
}
