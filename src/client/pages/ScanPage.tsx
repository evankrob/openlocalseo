import { useQuery } from "@tanstack/react-query";
import { Link, useParams } from "react-router-dom";
import { get } from "../lib/api";
import { fmtDateTime, fmtUsd } from "../lib/format";
import type { ScanDetail } from "../lib/types";
import { DemoBadge, DemoNotice } from "../components/Demo";
import { ScanView, OtherListingsNote } from "../components/ScanView";
import { Badge, ErrorNote, LoadError, Spinner } from "../components/ui";
import { statusTone } from "./Dashboard";
import { PageHeader } from "./shell";
import { loadScanPoint, toViewData } from "./TrackerDetail";

export function ScanPage() {
  const { id = "" } = useParams();
  const q = useQuery({
    queryKey: ["scan", id],
    queryFn: () => get<ScanDetail>(`/scans/${id}`),
    refetchInterval: (query) => (query.state.data && ["queued", "posting", "polling"].includes(query.state.data.scan.status) ? 3000 : false),
  });
  if (q.isLoading) return <Spinner />;
  if (!q.data) return <LoadError what="this scan" error={q.error} onRetry={() => q.refetch()} />;
  const { scan, business } = q.data;
  return (
    <>
      <PageHeader
        title={<>{business.name} <span className="font-normal text-muted-foreground">&ldquo;{scan.keyword}&rdquo;</span>{business.isDemo && <> <DemoBadge className="align-middle" /></>}</>}
        description={<>Scan from {fmtDateTime(scan.createdAt)} &middot; <Badge tone={statusTone(scan.status)}>{scan.status}</Badge> &middot; {scan.queueMode} queue &middot; cost {fmtUsd(scan.costUsd)} &middot; <Link className="underline" to={`/trackers/${scan.trackerId}`}>tracker</Link></>}
      />
      {business.isDemo && <DemoNotice>This business and its rankings are made up, so nothing here can be scanned, scheduled or changed.</DemoNotice>}
      {scan.error && <ErrorNote error={new Error(scan.error)} />}
      {scan.status === "completed" || q.data.points.some((p) => p.status === "completed") ? (
        <>
          <OtherListingsNote listings={q.data.otherListings} />
          <ScanView showOverlay data={toViewData(q.data)} loadPoint={loadScanPoint(id)} queryKey={["scan", id]} />
        </>
      ) : (
        <p className="text-sm text-muted-foreground">Results appear when the scan finishes.</p>
      )}
    </>
  );
}
