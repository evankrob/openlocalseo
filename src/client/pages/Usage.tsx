import { RECENT_CALLS_LIMIT } from "@/shared/limits";
import { useQuery } from "@tanstack/react-query";
import { get } from "../lib/api";
import { fmtDateTime, fmtUsd } from "../lib/format";
import { Badge, Card, CardHeader, EmptyState, LoadError, Spinner, Stat, Table, Td, Th } from "../components/ui";
import { PageHeader } from "./shell";

type Usage = {
  providerCostUsd: number; providerCalls: number; providerTasks: number; simulatedCostUsd: number; scans: number;
  recentCalls: Array<{ id: string; mode: "mock" | "live"; path: string; taskCount: number; costUsd: number; createdAt: string }>;
};

export function UsagePage() {
  const q = useQuery({ queryKey: ["usage"], queryFn: () => get<Usage>("/usage") });
  if (!q.data) return q.isLoading ? <Spinner /> : <LoadError what="usage" error={q.error} onRetry={() => q.refetch()} />;
  const u = q.data;
  return (
    <>
      <PageHeader title="Usage &amp; cost" description="DataForSEO bills your own account directly. This page tracks what each scan cost." />
      <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
        <Stat label="DataForSEO spend (month)" value={fmtUsd(u.providerCostUsd)} hint={`${u.providerTasks} searches`} />
        <Stat label="Scans (month)" value={u.scans} />
        {u.simulatedCostUsd > 0 && <Stat label="Simulated (mock)" value={fmtUsd(u.simulatedCostUsd)} hint="Not real money" />}
      </div>
      <Card>
        <CardHeader title="Recent DataForSEO calls" description="The cost DataForSEO reported on each call, recorded as it happened." />
        {u.recentCalls.length === 0 ? <EmptyState title="No calls yet" /> : (
          <Table stack>
            <thead><tr><Th>When</Th><Th>Endpoint</Th><Th>Mode</Th><Th className="text-right">Searches</Th><Th className="text-right">Cost</Th></tr></thead>
            <tbody>{u.recentCalls.map((c) => (
              <tr key={c.id}><Td className="text-xs">{fmtDateTime(c.createdAt)}</Td><Td className="font-mono text-xs [overflow-wrap:anywhere]">{c.path}</Td><Td label="Mode"><Badge tone={c.mode === "mock" ? "warning" : "neutral"}>{c.mode}</Badge></Td><Td label="Searches" className="text-right tabular-nums">{c.taskCount}</Td><Td label="Cost" className="text-right tabular-nums">{fmtUsd(c.costUsd)}</Td></tr>
            ))}</tbody>
          </Table>
        )}
        {u.recentCalls.length >= RECENT_CALLS_LIMIT && <p className="px-5 py-3 text-xs text-muted-foreground">Showing the newest {u.recentCalls.length} calls. The totals above count every call.</p>}
      </Card>
    </>
  );
}
