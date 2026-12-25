import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Link, useOutletContext } from "react-router-dom";
import { del, get, post, put } from "../lib/api";
import { chargeLabel, fmtDateTime, fmtUsd } from "../lib/format";
import type { AlertSettings, FailedJob, FailedJobs, Me, SkipPreview } from "../lib/types";
import type { WebhookSettingsView } from "@/shared/webhooks";
import { useEdits } from "../lib/use-edits";
import { Badge, Button, Card, CardHeader, EmptyState, ErrorNote, Field, Input, LoadError, Spinner, Table, Td, Textarea, Th } from "../components/ui";
import { PageHeader } from "./shell";

type Branding = { brandName: string | null; logoUrl: string | null; primaryColor: string | null; footerText: string | null; contactUrl: string | null; hideAttribution: boolean };
type Key = { id: string; name: string; prefix: string; lastUsedAt: string | null; createdAt: string };

export function Settings() {
  const me = useOutletContext<Me>();
  const admin = me.workspace.role !== "member";
  return (
    <>
      <PageHeader title="Settings" description={`Workspace: ${me.workspace.name}`} />
      {admin ? (
        <>
          <AlertSettingsCard />
          <ScanWebhookCard />
          <FailedJobsCard />
          <BrandingCard />
          <KeysCard />
        </>
      ) : (
        <Card><EmptyState title="Branding and API keys are managed by workspace admins" /></Card>
      )}
    </>
  );
}

/** A settings card that is still loading, or could not load: leaving it out looked like the setting did not exist. */
function PendingCard({ title, what, q }: { title: string; what: string; q: { isLoading: boolean; error: unknown; refetch: () => unknown } }) {
  return (
    <Card>
      <CardHeader title={title} />
      <div className="p-5">{q.error ? <LoadError what={what} error={q.error} onRetry={() => q.refetch()} /> : <Spinner />}</div>
    </Card>
  );
}

const THRESHOLDS = [
  { key: "atrpWorse", label: "ATRP worse by", hint: "Positions, e.g. 2 = from 4.0 to 6.0.", max: 20 },
  { key: "solvDown", label: "SoLV down by", hint: "Percentage points.", max: 100 },
  { key: "foundDropPct", label: "Found points down by", hint: "% of all grid points.", max: 100 },
  { key: "criticalAtrp", label: "Critical when ATRP worse by", hint: "Positions.", max: 20 },
  { key: "criticalSolv", label: "Critical when SoLV down by", hint: "Percentage points.", max: 100 },
] as const;

function AlertSettingsCard() {
  const qc = useQueryClient();
  const q = useQuery({ queryKey: ["alert-settings"], queryFn: () => get<AlertSettings>("/alert-settings") });
  const form = useEdits(q.data);
  const f = form.values;
  const save = useMutation({
    mutationFn: (_sent: Partial<AlertSettings>) => {
      const { webhookConfigured: _configured, ...values } = f!;
      return put("/alert-settings", { ...values, webhookUrl: f!.webhookUrl ?? "" });
    },
    onSuccess: async (_, sent) => { await qc.invalidateQueries({ queryKey: ["alert-settings"] }); form.saved(sent); },
  });
  if (!f) return <PendingCard title="Rank-drop alerts" what="alert settings" q={q} />;
  const set = <K extends keyof AlertSettings>(k: K, v: AlertSettings[K]) => { if (!save.isPending) save.reset(); form.set(k, v); };
  return (
    <Card>
      <CardHeader title="Rank-drop alerts" description="After each scan, compare with the previous scan of the same tracker (same grid, radius, zoom, search type and keyword) and flag a meaningful drop." />
      <form className="grid grid-cols-1 gap-4 p-5 md:grid-cols-2" onSubmit={(e) => { e.preventDefault(); if (!save.isPending) save.mutate(form.edits); }}>
        <label className="flex min-h-11 items-center gap-2 text-sm md:col-span-2 md:min-h-0"><input type="checkbox" checked={f.enabled} onChange={(e) => set("enabled", e.target.checked)} /> Alerts on</label>
        {THRESHOLDS.map(({ key, label, hint, max }) => (
          <Field key={key} label={label} hint={hint}>
            <Input type="number" min={0} max={max} step="any" required value={f[key]} onChange={(e) => set(key, Number(e.target.value))} />
          </Field>
        ))}
        <label className="flex min-h-11 items-center gap-2 self-end text-sm"><input type="checkbox" checked={f.centerTop3} onChange={(e) => set("centerTop3", e.target.checked)} /> Alert when the business leaves the top 3 at the center point</label>
        <Field className="md:col-span-2" label="Webhook URL (optional)" hint="Slack-compatible incoming webhook (https). Receives a short text message for each new alert. Leave empty to turn off.">
          <Input type="url" value={f.webhookUrl ?? ""} onChange={(e) => set("webhookUrl", e.target.value)} placeholder="https://hooks.slack.com/services/..." />
        </Field>
        <div className="md:col-span-2 space-y-2"><ErrorNote error={save.error} /><Button type="submit" disabled={save.isPending}>{save.isSuccess && !form.dirty ? "Saved" : "Save alert settings"}</Button></div>
      </form>
    </Card>
  );
}

type TestResult = { url: string; delivered: boolean; statusCode: number | null; error: string | null };

function ScanWebhookCard() {
  const qc = useQueryClient();
  const q = useQuery({ queryKey: ["webhook-settings"], queryFn: () => get<WebhookSettingsView>("/webhook-settings") });
  const form = useEdits(q.data);
  const [secret, setSecret] = useState("");
  const [fresh, setFresh] = useState<string | null>(null);
  const refresh = () => qc.invalidateQueries({ queryKey: ["webhook-settings"] });
  const enabled = form.values?.enabled ?? false;
  const url = form.values?.url ?? "";
  const save = useMutation({
    mutationFn: (sent: { edits: typeof form.edits; secret: string; generateSecret?: boolean }) =>
      put<WebhookSettingsView>("/webhook-settings", { enabled, url, ...(sent.secret ? { secret: sent.secret } : {}), ...(sent.generateSecret ? { generateSecret: true } : {}) }),
    onSuccess: async (r, sent) => {
      setSecret((now) => (now === sent.secret ? "" : now));
      setFresh(r.secret ?? null);
      await refresh();
      form.saved(sent.edits);
    },
  });
  const test = useMutation({ mutationFn: () => post<TestResult>("/webhook-settings/test"), onSuccess: refresh });
  if (!q.data) return <PendingCard title="Scan webhook" what="webhook settings" q={q} />;
  const v = q.data;
  // The test goes to the saved URL and secret, so it waits until edits are saved.
  const dirty = enabled !== v.enabled || url !== (v.url ?? "") || secret !== "";
  return (
    <Card>
      <CardHeader title="Scan webhook" description="POST a signed scan.completed JSON event to your endpoint when a scan finishes (manual or scheduled). Failed scans never fire. See the README for the payload and how to verify the signature." />
      <form className="grid gap-4 p-5 md:grid-cols-2" onSubmit={(e) => { e.preventDefault(); if (!save.isPending) save.mutate({ edits: form.edits, secret }); }}>
        <label className="flex min-h-11 items-center gap-2 text-sm md:col-span-2 md:min-h-0"><input type="checkbox" checked={enabled} onChange={(e) => form.set("enabled", e.target.checked)} /> Webhook on</label>
        <Field className="md:col-span-2" label="Endpoint URL" hint="https on a public host. Leave empty to turn off.">
          <Input type="url" value={url} onChange={(e) => form.set("url", e.target.value)} placeholder="https://example.com/hooks/openlocalseo" />
        </Field>
        <Field className="md:col-span-2" label="Signing secret" hint={v.secretMasked ? `Current: ${v.secretMasked}. Paste a new one (16+ characters) to replace it, or generate one.` : "Paste a secret (16+ characters) or generate one."}>
          <div className="flex gap-2">
            <Input type="password" autoComplete="off" value={secret} onChange={(e) => setSecret(e.target.value)} placeholder={v.secretMasked ?? "whsec_..."} />
            <Button type="button" variant="outline" disabled={save.isPending} onClick={() => save.mutate({ edits: form.edits, secret, generateSecret: true })}>Generate</Button>
          </div>
        </Field>
        {fresh && (
          <div className="rounded-lg border border-success/40 bg-success/10 p-3 text-sm md:col-span-2">
            <div className="font-medium">Copy this secret now; it is not shown again.</div>
            <Input readOnly className="mt-2 font-mono text-xs" value={fresh} onFocus={(e) => e.currentTarget.select()} />
          </div>
        )}
        <div className="flex flex-wrap items-center gap-2 md:col-span-2">
          <Button type="submit" disabled={save.isPending}>Save webhook</Button>
          <Button type="button" variant="outline" disabled={test.isPending || dirty || !v.url || !v.secretMasked} onClick={() => test.mutate()}>Send test event</Button>
          {dirty && v.url ? (
            <span className="text-sm text-muted-foreground">Save first: the test event goes to the saved URL.</span>
          ) : test.data ? (
            <span className="text-sm">{test.data.delivered ? `Test delivered to ${test.data.url} (HTTP ${test.data.statusCode})` : `Test to ${test.data.url} failed: ${test.data.error}`}</span>
          ) : v.url ? (
            <span className="text-sm text-muted-foreground">Sends sample data (not a real scan) to {v.url}.</span>
          ) : null}
        </div>
        <div className="md:col-span-2"><ErrorNote error={save.error ?? test.error} /></div>
      </form>
      {v.deliveries.length > 0 && (
        <Table stack>
          <thead><tr><Th>Event</Th><Th>Status</Th><Th>Attempts</Th><Th>Last answer</Th><Th>When</Th></tr></thead>
          <tbody>
            {v.deliveries.map((d) => (
              <tr key={d.id}>
                <Td className="text-xs"><span className="font-mono">{d.event}</span>{d.test && <span className="ml-1 text-muted-foreground">(test)</span>}<div className="font-mono text-muted-foreground">{d.id}</div></Td>
                <Td><Badge tone={d.status === "delivered" ? "success" : d.status === "failed" ? "danger" : "neutral"}>{d.status}</Badge></Td>
                <Td label="Attempts" className="tabular-nums">{d.attempts}</Td>
                <Td className="max-w-xs text-xs">{d.lastStatusCode ? `HTTP ${d.lastStatusCode}` : ""}{d.lastError ? ` ${d.lastError}` : ""}</Td>
                <Td className="whitespace-nowrap text-xs">{fmtDateTime(d.updatedAt ?? d.createdAt)}</Td>
              </tr>
            ))}
          </tbody>
        </Table>
      )}
    </Card>
  );
}

function FailedJobsCard() {
  const q = useQuery({ queryKey: ["failed-jobs"], queryFn: () => get<FailedJobs>("/ops/failed-jobs") });
  const jobs = q.data?.jobs ?? [];
  return (
    <Card>
      <CardHeader title="Failed jobs" description="Scans and Google profile refreshes that failed in the last 30 days. Retrying starts a new scan with a fresh cost estimate; it never reuses the failed scan's DataForSEO tasks." />
      <div className="px-5 pb-1 pt-3"><ErrorNote error={q.error} /></div>
      {!q.data ? (q.isLoading ? <div className="p-5"><Spinner /></div> : null) : jobs.length === 0 ? (
        <EmptyState title="No failed jobs" />
      ) : (
        <Table stack>
          <thead><tr><Th>What</Th><Th>Error</Th><Th>Cost</Th><Th>When</Th><Th /></tr></thead>
          <tbody>
            {jobs.map((j) => (
              <tr key={`${j.kind}-${j.id}`}>
                <Td>{j.businessName}<div className="text-xs text-muted-foreground">{j.kind === "scan" ? `Scan “${j.keyword}”` : "Google profile"}</div></Td>
                <Td className="max-w-xs text-sm">{j.error ?? "Unknown error"}</Td>
                <Td className="whitespace-nowrap tabular-nums">{fmtUsd(j.costUsd)}</Td>
                <Td className="whitespace-nowrap text-xs">{fmtDateTime(j.createdAt)}</Td>
                <Td className="whitespace-nowrap text-right">
                  <RetryJob job={j} />
                </Td>
              </tr>
            ))}
          </tbody>
        </Table>
      )}
      {q.data?.more && <p className="px-5 py-3 text-xs text-muted-foreground">Showing the newest {jobs.length}. Older failures are in each grid&rsquo;s scan history.</p>}
    </Card>
  );
}

/** A retry is a new paid scan, so the first press shows what it costs and the second one starts it. */
function RetryJob({ job }: { job: FailedJob }) {
  const qc = useQueryClient();
  const [asked, setAsked] = useState(false);
  const quote = useQuery({ queryKey: ["tracker", job.trackerId, "skip-plan"], queryFn: () => get<SkipPreview>(`/trackers/${job.trackerId}/skip-plan`), enabled: asked, select: (plan) => plan.quote });
  const retry = useMutation({
    mutationFn: (maxCostUsd: number) => post(`/scans/${job.id}/retry`, { maxCostUsd }),
    onSettled: () => qc.invalidateQueries({ queryKey: ["failed-jobs"] }),
  });
  if (job.kind !== "scan" || !job.trackerId) return null;
  const grid = <Link className="text-primary underline" to={`/trackers/${job.trackerId}`}>Open grid</Link>;
  if (job.superseded) return <span className="text-xs text-muted-foreground">Scanned again since. {grid}</span>;
  return (
    <div className="space-y-1">
      {!asked ? <Button size="sm" variant="outline" onClick={() => setAsked(true)}>Retry</Button>
        : <Button size="sm" disabled={!quote.data || retry.isPending} onClick={() => quote.data && retry.mutate(quote.data.chargedUsd)}>{quote.data ? `Start new scan · ${chargeLabel(quote.data)}` : "Getting the cost..."}</Button>}
      <ErrorNote error={retry.error ?? quote.error} />
    </div>
  );
}

function BrandingCard() {
  const qc = useQueryClient();
  const q = useQuery({ queryKey: ["branding"], queryFn: () => get<Branding>("/branding") });
  const form = useEdits(q.data);
  const f = form.values;
  const save = useMutation({
    mutationFn: (_sent: Partial<Branding>) => put("/branding", { brandName: f!.brandName ?? "", logoUrl: f!.logoUrl ?? "", primaryColor: f!.primaryColor || null, footerText: f!.footerText ?? "", contactUrl: f!.contactUrl ?? "", hideAttribution: f!.hideAttribution }),
    onSuccess: async (_, sent) => { await qc.invalidateQueries({ queryKey: ["branding"] }); form.saved(sent); },
  });
  if (!f) return <PendingCard title="Client report branding" what="branding" q={q} />;
  const set = <K extends keyof Branding>(k: K, v: Branding[K]) => { if (!save.isPending) save.reset(); form.set(k, v); };
  return (
    <Card>
      <CardHeader title="Client report branding" description="Shown on shared report links: your name, logo and colour instead of ours." />
      <form className="grid grid-cols-1 gap-4 p-5 md:grid-cols-2" onSubmit={(e) => { e.preventDefault(); if (!save.isPending) save.mutate(form.edits); }}>
        <Field label="Brand name"><Input value={f.brandName ?? ""} onChange={(e) => set("brandName", e.target.value)} placeholder="Your agency" /></Field>
        <Field label="Accent colour" hint="Hex, e.g. #0f766e"><div className="flex gap-2"><Input pattern="#[0-9a-fA-F]{6}" title="A colour like #0f766e" value={f.primaryColor ?? ""} onChange={(e) => set("primaryColor", e.target.value)} placeholder="#0f766e" /><input type="color" aria-label="Pick colour" className="h-11 w-14 shrink-0 rounded md:h-9 md:w-12 border border-input" value={/^#[0-9a-f]{6}$/i.test(f.primaryColor ?? "") ? f.primaryColor! : "#1f6feb"} onChange={(e) => set("primaryColor", e.target.value)} /></div></Field>
        <Field label="Logo URL" hint="Public https image."><Input value={f.logoUrl ?? ""} onChange={(e) => set("logoUrl", e.target.value)} placeholder="https://..." /></Field>
        <Field label="Contact link"><Input value={f.contactUrl ?? ""} onChange={(e) => set("contactUrl", e.target.value)} placeholder="https://..." /></Field>
        <Field className="md:col-span-2" label="Footer text"><Textarea value={f.footerText ?? ""} onChange={(e) => set("footerText", e.target.value)} /></Field>
        <label className="flex min-h-11 items-center gap-2 text-sm md:col-span-2 md:min-h-0"><input type="checkbox" checked={f.hideAttribution} onChange={(e) => set("hideAttribution", e.target.checked)} /> Hide the &ldquo;Powered by OpenLocalSEO&rdquo; line</label>
        <div className="md:col-span-2 space-y-2"><ErrorNote error={save.error} /><Button type="submit" disabled={save.isPending}>{save.isSuccess && !form.dirty ? "Saved" : "Save branding"}</Button></div>
      </form>
    </Card>
  );
}

function KeysCard() {
  const qc = useQueryClient();
  const keys = useQuery({ queryKey: ["keys"], queryFn: () => get<Key[]>("/api-keys") });
  const [name, setName] = useState("");
  const [fresh, setFresh] = useState<string | null>(null);
  const create = useMutation({
    mutationFn: () => post<{ key: string }>("/api-keys", { name }),
    onSuccess: (r) => { setFresh(r.key); setName(""); qc.invalidateQueries({ queryKey: ["keys"] }); },
  });
  const revoke = useMutation({ mutationFn: (id: string) => del(`/api-keys/${id}`), onSuccess: () => qc.invalidateQueries({ queryKey: ["keys"] }) });
  const origin = window.location.origin;
  return (
    <Card>
      <CardHeader title="API keys &amp; MCP" description="Let an AI assistant run and read scans. Tools: list_trackers, run_scan, list_scans, get_scan, list_alerts." />
      <div className="space-y-4 p-5">
        <form className="flex gap-2" onSubmit={(e) => { e.preventDefault(); create.mutate(); }}>
          <Input aria-label="Key name" required value={name} onChange={(e) => setName(e.target.value)} placeholder="Key name, e.g. Claude" />
          <Button type="submit" disabled={create.isPending}>Create key</Button>
        </form>
        <ErrorNote error={create.error ?? revoke.error ?? keys.error} />
        {fresh && (
          <div className="rounded-lg border border-success/40 bg-success/10 p-3 text-sm">
            <div className="font-medium">Copy this key now; it is not shown again.</div>
            <Input aria-label="New API key" readOnly className="mt-2 font-mono text-xs" value={fresh} onFocus={(e) => e.currentTarget.select()} />
            <p className="mt-3 font-medium">Connect Claude Code:</p>
            <pre className="mt-1 overflow-x-auto rounded bg-card p-2 text-xs">{`claude mcp add --transport http openlocalseo ${origin}/mcp \\\n  --header "Authorization: Bearer ${fresh}"`}</pre>
          </div>
        )}
        {keys.data?.length ? (
          <Table stack>
            <thead><tr><Th>Name</Th><Th>Key</Th><Th>Last used</Th><Th /></tr></thead>
            <tbody>{keys.data.map((k) => (
              <tr key={k.id}><Td>{k.name}</Td><Td className="font-mono text-xs">{k.prefix}&hellip;</Td><Td label="Last used" className="text-xs">{k.lastUsedAt ? fmtDateTime(k.lastUsedAt) : "never"}</Td><Td className="text-right"><Button size="sm" variant="ghost" disabled={revoke.isPending} onClick={() => { if (confirm(`Revoke the key “${k.name}”? Anything using it stops working. This cannot be undone.`)) revoke.mutate(k.id); }}>Revoke</Button></Td></tr>
            ))}</tbody>
          </Table>
        ) : keys.data ? <p className="text-sm text-muted-foreground">No keys yet.</p> : null}
      </div>
    </Card>
  );
}
