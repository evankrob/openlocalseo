import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "react-router-dom";
import type { AlertMetricsSide } from "@/shared/alerts";
import { get, post } from "../lib/api";
import { fmtDateTime, fmtNum, fmtPct } from "../lib/format";
import type { AlertList, AlertListItem } from "../lib/types";
import { Badge, Button, ButtonLink, Card, EmptyState, ErrorNote, LoadError, Spinner, Table, Td, Th } from "../components/ui";
import { PageHeader } from "./shell";

export const ALERTS_KEY = ["alerts"] as const;
const ALERTS_SHOWN = 100;

/** Unread count + list, shared by the nav badge, the dashboard banner and this page. */
export function useAlerts(enabled = true) {
  return useQuery({ queryKey: ALERTS_KEY, queryFn: () => get<AlertList>(`/alerts?limit=${ALERTS_SHOWN}`), refetchInterval: 60_000, enabled });
}

const REASON_LABEL: Record<string, string> = {
  atrp: "ATRP worse",
  solv: "SoLV down",
  found_points: "Fewer points found",
  center_top3: "Lost top 3 at center",
  failed_points: "Most points failed",
};

const GBP_KIND_LABEL = { rating_drop: "Google rating dropped", negative_review: "New low-star review" } as const;

function Change({ label, before, after, format }: { label: string; before: number | null | undefined; after: number | null | undefined; format: (n: number | null | undefined) => string }) {
  return (
    <div className="whitespace-nowrap tabular-nums">
      <span className="text-xs text-muted-foreground">{label} </span>
      {format(before)} &rarr; <span className="font-medium">{format(after)}</span>
    </div>
  );
}

/** Where an alert points: the tracker or business it concerns, and the scan or profile to open. */
function target(a: AlertListItem) {
  const business = a.source === "gbp" || (a.source === "job" && a.jobType === "gbp");
  if (business) {
    const id = a.businessId;
    return { name: a.businessName, to: `/businesses/${id}`, sub: "Google profile", view: `/businesses/${id}`, viewLabel: "View profile" };
  }
  const { keyword } = a;
  return {
    name: a.businessName,
    to: `/trackers/${a.trackerId}`,
    sub: keyword ? `“${keyword}”` : "",
    view: `/scans/${a.scanId}`,
    viewLabel: "View scan",
  };
}

function Metrics({ alert }: { alert: AlertListItem }) {
  if (alert.source === "job") {
    return <div className="max-w-xs text-xs">{alert.message}. Nothing is lost: run it again from the tracker or Settings &rarr; Failed jobs.</div>;
  }
  if (alert.source === "gbp") {
    const { rating, reviewCount, negativeReviews } = alert.metrics;
    return (
      <>
        <Change label="Rating" before={rating.before} after={rating.after} format={(n) => fmtNum(n)} />
        <Change label="Reviews" before={reviewCount.before} after={reviewCount.after} format={(n) => fmtNum(n, 0)} />
        {negativeReviews && <div className="text-xs">{negativeReviews.count} new low-star {negativeReviews.count === 1 ? "review" : "reviews"}</div>}
      </>
    );
  }
  const { before, after } = alert.metrics;
  if (alert.kind === "data_problem") {
    return <div className="tabular-nums">{after.failedPoints ?? 0} of {after.totalPoints} points failed</div>;
  }
  const found = (side: AlertMetricsSide | null) => (side?.foundPoints == null ? "-" : `${side.foundPoints}/${side.totalPoints}`);
  return (
    <>
      <Change label="ATRP" before={before?.atrp} after={after.atrp} format={(n) => fmtNum(n)} />
      <Change label="SoLV" before={before?.solv} after={after.solv} format={fmtPct} />
      <div className="whitespace-nowrap tabular-nums"><span className="text-xs text-muted-foreground">Found </span>{found(before)} &rarr; <span className="font-medium">{found(after)}</span></div>
    </>
  );
}

export function AlertsPage() {
  const qc = useQueryClient();
  const q = useAlerts();
  const refresh = () => qc.invalidateQueries({ queryKey: ALERTS_KEY });
  const markRead = useMutation({ mutationFn: (id: string) => post(`/alerts/${id}/read`), onSuccess: refresh });
  const markAll = useMutation({ mutationFn: () => post("/alerts/read-all"), onSuccess: refresh });
  const data = q.data;
  return (
    <>
      <PageHeader
        title="Alerts"
        description="Raised when a scan finishes noticeably worse than the previous one for the same tracker, or when a tracked Google profile's rating drops or a low-star review arrives."
        actions={<Button variant="outline" disabled={!data?.unreadCount || markAll.isPending} onClick={() => markAll.mutate()}>Mark all read</Button>}
      />
      <ErrorNote error={markRead.error ?? markAll.error} />
      {q.error && <LoadError what="alerts" error={q.error} onRetry={() => q.refetch()} />}
      {q.isLoading && <Spinner />}
      {data && (
        <Card>
          {data.alerts.length === 0 ? (
            <EmptyState title="No alerts">A drop in ATRP, SoLV or found points between two scans of the same tracker will show up here. Thresholds are in <Link className="text-primary underline" to="/settings">Settings</Link>.</EmptyState>
          ) : (
            <Table stack>
              <thead><tr><Th>Alert</Th><Th>Tracker</Th><Th>Before &rarr; after</Th><Th>When</Th><Th /></tr></thead>
              <tbody>
                {data.alerts.map((a) => (
                  <tr key={a.id} className={a.readAt ? "text-muted-foreground" : undefined}>
                    <Td>
                      <div className="flex flex-wrap items-center gap-1.5">
                        {!a.readAt && <span className="size-2 rounded-full bg-primary" aria-label="Unread" />}
                        <Badge tone={a.severity === "critical" ? "danger" : "warning"}>{a.severity === "critical" ? "Critical" : "Warning"}</Badge>
                      </div>
                      <div className="mt-1 text-xs">
                        {a.source === "job" ? "Job failed" : a.source === "gbp" ? GBP_KIND_LABEL[a.kind] : a.metrics.reasons.map((r) => REASON_LABEL[r] ?? r).join(", ")}
                      </div>
                    </Td>
                    <Td>
                      <Link className="font-medium hover:underline" to={target(a).to}>{a.businessName}</Link>
                      <div className="text-xs text-muted-foreground">{target(a).sub}</div>
                    </Td>
                    <Td className="text-sm [overflow-wrap:anywhere]"><Metrics alert={a} /></Td>
                    <Td className="whitespace-nowrap text-xs">{fmtDateTime(a.createdAt)}</Td>
                    <Td className="whitespace-nowrap md:text-right">
                      <ButtonLink to={target(a).view} size="sm" variant="outline">{target(a).viewLabel}</ButtonLink>
                      {!a.readAt && <Button size="sm" variant="ghost" className="ml-1" disabled={markRead.isPending} onClick={() => markRead.mutate(a.id)}>Mark read</Button>}
                    </Td>
                  </tr>
                ))}
              </tbody>
            </Table>
          )}
          {data.alerts.length >= ALERTS_SHOWN && <p className="px-5 py-3 text-xs text-muted-foreground">Showing the newest {data.alerts.length} alerts.</p>}
        </Card>
      )}
    </>
  );
}
