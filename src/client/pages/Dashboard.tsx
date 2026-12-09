import { Menu } from "@base-ui/react/menu";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowDown, ArrowUp, ArrowUpDown, CalendarDays, ChevronDown, ChevronLeft, ChevronRight, Download, ExternalLink, Layers, MoreHorizontal, Plus, Search } from "lucide-react";
import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { Link, useOutletContext, useSearchParams } from "react-router-dom";
import { rankTier } from "@/shared/rank";
import { NOT_FOUND_RANK } from "@/shared/metrics";
import { del, get, post } from "../lib/api";
import { cn } from "../lib/cn";
import { chargeLabel, fmtDate, fmtDateTime } from "../lib/format";
import {
  DATE_RANGES, STATUS_FILTERS, gridSizeLabel, isScanning, listGrids, mapsUrl, paramsFromState, rescanConfirmText, searchSync, stateFromParams, toggleSort,
  type GridListState, type GridTab, type SortKey,
} from "../lib/rankGrids";
import type { Me, ScanQuote, SkipPreview, TrackerSummary } from "../lib/types";
import { Badge, Button, Card, EmptyState, ErrorNote, Input, MenuContent, MenuSeparator, Select, Spinner, Td, Th, button, menuItem } from "../components/ui";
import { useAlerts } from "./Alerts";
import { PageHeader } from "./shell";

export const statusTone = (status: string) =>
  status === "completed" ? "success" : status === "failed" ? "danger" : "info";

const TABS: Array<[GridTab, string]> = [["one_time", "One time"], ["scheduled", "Scheduled"]];

/** The same skip-aware quote the tracker page shows; its charge is also the approved cost ceiling. */
const quoteFor = (id: string) => get<SkipPreview>(`/trackers/${id}/skip-plan`).then((p): ScanQuote => p.quote);

type Outcome = { ok: string[]; failed: Array<{ name: string; message: string }> };

/** Runs one call per tracker, one at a time (the scan rate limit counts each), and reports per-row failures. */
async function eachTracker(rows: TrackerSummary[], fn: (t: TrackerSummary) => Promise<unknown>): Promise<Outcome> {
  const out: Outcome = { ok: [], failed: [] };
  for (const t of rows) {
    try {
      await fn(t);
      out.ok.push(t.id);
    } catch (e) {
      out.failed.push({ name: `${t.business.name} · ${t.keyword}`, message: e instanceof Error ? e.message : "Failed" });
    }
  }
  return out;
}

export function Dashboard() {
  const me = useOutletContext<Me>();
  const admin = me.workspace.role !== "member";
  const qc = useQueryClient();
  const q = useQuery({
    queryKey: ["trackers"],
    queryFn: () => get<TrackerSummary[]>("/trackers"),
    refetchInterval: (query) => (query.state.data?.some(isScanning) ? 4000 : false),
  });
  const unread = useAlerts().data?.unreadCount ?? 0;

  const [params, setParams] = useSearchParams();
  // The search box keeps its own state: router updates run as transitions, so binding the
  // input straight to the URL drops keystrokes when typing fast. The URL mirrors it, and a
  // navigation that changes `?q=` (e.g. clicking Dashboard in the nav) resets the box (searchSync).
  const urlQ = params.get("q") ?? "";
  const [search, setSearch] = useState(urlQ);
  const typed = useRef(urlQ);
  const pending = useRef<string[]>([]);
  useEffect(() => {
    const sync = searchSync(urlQ, typed.current, pending.current);
    pending.current = sync.pending;
    if (sync.action === "adopt") { typed.current = urlQ; setSearch(urlQ); }
  }, [urlQ]);
  const onSearch = (value: string) => {
    typed.current = value;
    pending.current.push(value);
    setSearch(value);
    update({ search: value });
  };
  const state = useMemo(() => ({ ...stateFromParams(params), search }), [params, search]);
  const update = (next: Partial<GridListState>, resetPage = true) =>
    setParams(paramsFromState({ ...state, ...(resetPage ? { page: 1 } : {}), ...next }), { replace: true });
  const list = useMemo(() => listGrids(q.data ?? [], state, new Date()), [q.data, state]);

  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  const [notice, setNotice] = useState<{ tone: "success" | "danger"; text: string } | null>(null);
  // Only rows on the current page can be acted on, so a stale selection elsewhere is ignored.
  const picked = list.rows.filter((t) => selected.has(t.id));
  const allPicked = list.rows.length > 0 && picked.length === list.rows.length;
  const togglePick = (id: string) => setSelected((s) => { const n = new Set(s); if (n.has(id)) n.delete(id); else n.add(id); return n; });
  const togglePage = () => setSelected(allPicked ? new Set() : new Set(list.rows.map((t) => t.id)));

  const done = (verb: string, failVerb: string, out: Outcome) => {
    qc.invalidateQueries({ queryKey: ["trackers"] });
    qc.invalidateQueries({ queryKey: ["usage"] });
    setSelected(new Set());
    const ok = out.ok.length ? `${verb} ${out.ok.length} grid${out.ok.length === 1 ? "" : "s"}. ` : "";
    setNotice(out.failed.length
      ? { tone: "danger", text: `${ok}${out.failed.length} ${failVerb}: ${out.failed.map((f) => `${f.name} (${f.message})`).join("; ")}` }
      : { tone: "success", text: ok.trim() });
  };

  const rescan = useMutation({
    mutationFn: async (rows: TrackerSummary[]) => {
      const idle = rows.filter((t) => !isScanning(t));
      if (idle.length === 0) { setNotice({ tone: "danger", text: "Already scanning: wait for the running scan to finish." }); return null; }
      const quotes = await Promise.all(idle.map((t) => quoteFor(t.id)));
      const total = quotes.reduce((a, x) => ({ chargedUsd: a.chargedUsd + x.chargedUsd, credits: a.credits + x.credits }), { chargedUsd: 0, credits: 0 });
      const what = idle.length === 1 ? `"${idle[0]?.business.name} · ${idle[0]?.keyword}"` : `${idle.length} grids`;
      const text = rescanConfirmText({ what, estimate: chargeLabel(total, me.config.billingMode), billingMode: me.config.billingMode, dataMode: me.config.dataMode, alreadyScanning: rows.length - idle.length });
      if (!confirm(text)) return null;
      return eachTracker(idle, (t) => post(`/trackers/${t.id}/scans`, { maxCostUsd: quotes[idle.indexOf(t)]?.chargedUsd }));
    },
    onSuccess: (out) => { if (out) done("Started scans for", "could not start", out); },
  });
  const remove = useMutation({
    mutationFn: async (rows: TrackerSummary[]) => {
      const what = rows.length === 1 ? `"${rows[0]?.business.name} · ${rows[0]?.keyword}"` : `${rows.length} grids`;
      if (!confirm(`Delete ${what}? Scans are kept but the grid stops appearing.`)) return null;
      return eachTracker(rows, (t) => del(`/trackers/${t.id}`));
    },
    onSuccess: (out) => { if (out) done("Deleted", "could not be deleted", out); },
  });
  const busy = rescan.isPending || remove.isPending;

  const empty = q.data?.length === 0;

  // Tabs: arrow keys / Home / End move between them and select (roving tabindex).
  const onTabKey = (e: KeyboardEvent<HTMLDivElement>) => {
    const i = TABS.findIndex(([key]) => key === state.tab);
    const next = e.key === "ArrowRight" ? (i + 1) % TABS.length : e.key === "ArrowLeft" ? (i - 1 + TABS.length) % TABS.length : e.key === "Home" ? 0 : e.key === "End" ? TABS.length - 1 : -1;
    const key = TABS[next]?.[0];
    if (!key) return;
    e.preventDefault();
    update({ tab: key });
    document.getElementById(`grids-tab-${key}`)?.focus();
  };

  return (
    <>
      <PageHeader
        title="Rank grids"
        description="Where each client ranks in Google Maps, point by point across their service area."
        actions={
          <div className="flex flex-wrap gap-2 whitespace-nowrap">
            {/* Placeholders: no export or bulk-create exists yet (see the PR); shown disabled so the layout is final. */}
            <Button variant="outline" disabled title="Export is not available yet"><Download className="size-4" /> Export</Button>
            <Button variant="outline" disabled title="Bulk scan is not available yet"><Layers className="size-4" /> Bulk scan</Button>
            <Link to="/trackers/new" className={button()}><Plus className="size-4" /> New scan</Link>
          </div>
        }
      />
      {unread > 0 && (
        <Link to="/alerts" className="block rounded-lg border border-destructive/40 bg-destructive/10 px-4 py-3 text-sm hover:bg-destructive/15">
          <Badge tone="danger" className="mr-2">{unread}</Badge>
          {unread === 1 ? "unread alert" : "unread alerts"}: rankings dropped or a scan had data problems. Review them.
        </Link>
      )}
      <ErrorNote error={q.error ?? rescan.error ?? remove.error} />
      {notice && (
        <div role="status" className={cn("flex items-start justify-between gap-3 rounded-lg border px-4 py-2 text-sm", notice.tone === "success" ? "border-success/40 bg-success/10" : "border-destructive/40 bg-destructive/10")}>
          <span>{notice.text}</span>
          <button type="button" className="text-muted-foreground hover:text-foreground" onClick={() => setNotice(null)} aria-label="Dismiss">&times;</button>
        </div>
      )}
      {q.isLoading && <Spinner />}
      {empty && (
        <Card>
          <EmptyState title="No grid scans yet">
            <Link className="text-primary underline" to="/businesses">Add a business</Link>, then build a grid for a keyword.
            <div className="mt-2">Want to see it with data first? Run <code>npm run db:seed:local</code> to load the fictional demo business.</div>
          </EmptyState>
        </Card>
      )}
      {q.data && !empty && (
        <Card>
          <div className="flex flex-wrap items-end justify-between gap-3 border-b border-border px-4 pt-2">
            <div className="flex gap-1" role="tablist" aria-label="Grid type" onKeyDown={onTabKey}>
              {TABS.map(([key, label]) => (
                <button
                  key={key}
                  id={`grids-tab-${key}`}
                  role="tab"
                  aria-selected={state.tab === key}
                  aria-controls="grids-panel"
                  tabIndex={state.tab === key ? 0 : -1}
                  onClick={() => update({ tab: key })}
                  className={cn("-mb-px whitespace-nowrap border-b-2 px-3 py-2 text-sm", state.tab === key ? "border-primary font-medium" : "border-transparent text-muted-foreground hover:text-foreground")}
                >
                  {label} <span className="tabular-nums">({list.counts[key]})</span>
                </button>
              ))}
            </div>
            <label className="relative mb-2 flex items-center gap-2 text-sm text-muted-foreground">
              <CalendarDays className="size-4" aria-hidden="true" />
              <span className="sr-only">Last scanned</span>
              <Select className="h-8 w-auto" value={state.range} onChange={(e) => update({ range: e.target.value as GridListState["range"] })} title="Filter by last scan date">
                {DATE_RANGES.map((r) => <option key={r.value} value={r.value}>{r.label}</option>)}
              </Select>
            </label>
          </div>

          <div id="grids-panel" role="tabpanel" aria-labelledby={`grids-tab-${state.tab}`}>
          <div className="flex flex-wrap items-center gap-2 px-4 py-3">
            <Menu.Root>
              <Menu.Trigger className={button({ variant: "outline", size: "sm" })} disabled={busy}>
                Actions{picked.length > 0 && <Badge tone="info">{picked.length}</Badge>} <ChevronDown className="size-3.5" />
              </Menu.Trigger>
              <MenuContent align="start">
                <Menu.Item className={menuItem} disabled={picked.length === 0} onClick={() => rescan.mutate(picked)}>Run scan now</Menu.Item>
                {admin && <Menu.Item className={cn(menuItem, "text-destructive")} disabled={picked.length === 0} onClick={() => remove.mutate(picked)}>Delete</Menu.Item>}
                {picked.length === 0 && <div className="px-2.5 py-1.5 text-xs text-muted-foreground">Select rows first</div>}
              </MenuContent>
            </Menu.Root>
            <div className="relative min-w-48 flex-1 sm:max-w-xs">
              <Search className="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-muted-foreground" aria-hidden="true" />
              <Input
                type="search"
                className="h-8 pl-8"
                placeholder="Search business or keyword"
                aria-label="Search business or keyword"
                value={state.search}
                onChange={(e) => onSearch(e.target.value)}
              />
            </div>
            <Select className="h-8 w-auto" aria-label="Filter by status" value={state.status} onChange={(e) => update({ status: e.target.value as GridListState["status"] })}>
              {STATUS_FILTERS.map((s) => <option key={s.value} value={s.value}>{s.label}</option>)}
            </Select>
            {busy && <Spinner />}
            <nav className="ml-auto flex items-center gap-1 text-sm text-muted-foreground" aria-label="Pagination">
              <span className="tabular-nums" aria-live="polite">{list.rangeLabel}</span>
              <Button size="icon" variant="ghost" className="size-8" aria-label="Previous page" disabled={list.page <= 1} onClick={() => update({ page: list.page - 1 }, false)}><ChevronLeft className="size-4" /></Button>
              <Button size="icon" variant="ghost" className="size-8" aria-label="Next page" disabled={list.page >= list.pageCount} onClick={() => update({ page: list.page + 1 }, false)}><ChevronRight className="size-4" /></Button>
            </nav>
          </div>

          {/* relative: keeps the absolutely positioned sr-only header text inside the scroll box on phones. */}
          <div className="relative overflow-x-auto">
            <table className="w-full min-w-[860px] text-left text-sm">
              <thead>
                <tr>
                  <Th className="w-10">
                    <input
                      type="checkbox"
                      className="size-4 align-middle"
                      aria-label="Select all rows on this page"
                      checked={allPicked}
                      ref={(el) => { if (el) el.indeterminate = picked.length > 0 && !allPicked; }}
                      onChange={togglePage}
                    />
                  </Th>
                  <SortTh label="Business" column="business" state={state} onSort={(k) => update(toggleSort(state, k))} />
                  <Th>Keywords</Th>
                  <Th title={`Average rank over every scanned grid point (ATRP); points where the business is not in the top 20 count as ${NOT_FOUND_RANK}.`}>Avg. rank</Th>
                  <Th>Grid size</Th>
                  <SortTh label="Last scan" column="last_scan" state={state} onSort={(k) => update(toggleSort(state, k))} />
                  <Th className="w-12"><span className="sr-only">Row actions</span></Th>
                </tr>
              </thead>
              <tbody>
                {list.rows.map((t) => (
                  <Row key={t.id} t={t} admin={admin} picked={selected.has(t.id)} onPick={() => togglePick(t.id)} busy={busy} onRescan={() => rescan.mutate([t])} onDelete={() => remove.mutate([t])} />
                ))}
              </tbody>
            </table>
            {list.total === 0 && (
              <EmptyState title="No grids match">
                Try another search, status or date range.{" "}
                {state.tab === "one_time" && list.counts.scheduled > 0 && <button type="button" className="text-primary underline" onClick={() => update({ tab: "scheduled" })}>{list.counts.scheduled} scheduled</button>}
                {state.tab === "scheduled" && list.counts.one_time > 0 && <button type="button" className="text-primary underline" onClick={() => update({ tab: "one_time" })}>{list.counts.one_time} one time</button>}
              </EmptyState>
            )}
          </div>
          </div>
        </Card>
      )}
    </>
  );
}

function SortTh({ label, column, state, onSort }: { label: string; column: SortKey; state: GridListState; onSort: (k: SortKey) => void }) {
  const active = state.sort === column;
  const Icon = !active ? ArrowUpDown : state.dir === "asc" ? ArrowUp : ArrowDown;
  return (
    <Th aria-sort={active ? (state.dir === "asc" ? "ascending" : "descending") : "none"}>
      <button type="button" className={cn("inline-flex items-center gap-1 uppercase tracking-wide hover:text-foreground", active && "text-foreground")} onClick={() => onSort(column)}>
        {label} <Icon className="size-3.5" aria-hidden="true" />
      </button>
    </Th>
  );
}

function Row({ t, admin, picked, onPick, busy, onRescan, onDelete }: { t: TrackerSummary; admin: boolean; picked: boolean; onPick: () => void; busy: boolean; onRescan: () => void; onDelete: () => void }) {
  const done = t.lastCompleted;
  const latest = t.latestScan;
  const scanning = isScanning(t);
  const avg = done?.atrp ?? null;
  return (
    <tr className={cn("hover:bg-accent/50", picked && "bg-primary/5")}>
      <Td><input type="checkbox" className="size-4 align-middle" aria-label={`Select ${t.business.name} · ${t.keyword}`} checked={picked} onChange={onPick} /></Td>
      <Td className="max-w-80">
        <div className="flex items-center gap-1.5">
          <Link to={`/trackers/${t.id}`} className="truncate font-semibold hover:underline">{t.business.name}</Link>
          <a href={mapsUrl(t.business)} target="_blank" rel="noreferrer" className="shrink-0 text-muted-foreground hover:text-foreground" aria-label={`View ${t.business.name} on Google Maps (opens in a new tab)`} title="View on Google Maps">
            <ExternalLink className="size-3.5" />
          </a>
        </div>
        {t.business.address && <div className="truncate text-xs text-muted-foreground" title={t.business.address}>{t.business.address}</div>}
        <Badge tone="neutral" className="mt-1 px-1.5 py-0 text-[10px] uppercase tracking-wide">{t.searchType === "maps" ? "Maps" : "Local Finder"}</Badge>
      </Td>
      <Td><Badge tone="info" className="max-w-56 truncate">{t.keyword}</Badge></Td>
      <Td>
        {avg == null ? <span className="text-muted-foreground">-</span> : (
          <span className="inline-flex items-center gap-2 font-semibold tabular-nums">
            <span className="size-2.5 shrink-0 rounded-full" style={{ background: `var(--rank-${rankTier(avg)})` }} aria-hidden="true" />
            {avg.toFixed(2)}
          </span>
        )}
      </Td>
      <Td className="whitespace-nowrap text-xs tabular-nums">{gridSizeLabel(t)}</Td>
      <Td className="whitespace-nowrap">
        {latest ? <div className="tabular-nums">{fmtDateTime(latest.createdAt)}</div> : <div className="text-muted-foreground">Not scanned yet</div>}
        <div className="mt-0.5 flex items-center gap-1.5 text-xs text-muted-foreground">
          {scanning ? <Badge tone="info">Scanning</Badge> : latest?.status === "failed" ? <Badge tone="danger" title={latest.error ?? undefined}>Failed</Badge> : null}
          {t.scheduleFrequency === "monthly" && t.nextRunAt && <span>Next {fmtDate(t.nextRunAt)}</span>}
        </div>
      </Td>
      <Td className="text-right">
        <Menu.Root>
          <Menu.Trigger className={button({ variant: "ghost", size: "icon" })} aria-label={`Actions for ${t.business.name} · ${t.keyword}`}>
            <MoreHorizontal className="size-4" />
          </Menu.Trigger>
          <MenuContent>
            <Menu.LinkItem className={menuItem} render={<Link to={`/trackers/${t.id}`} />}>Open grid</Menu.LinkItem>
            {/* "Last scan" is the latest attempt (the Last scan column); a failed or running attempt
                also offers the last completed one, if there is an older one. */}
            {latest && <Menu.LinkItem className={menuItem} render={<Link to={`/scans/${latest.id}`} />}>Open last scan</Menu.LinkItem>}
            {done && done.id !== latest?.id && <Menu.LinkItem className={menuItem} render={<Link to={`/scans/${done.id}`} />}>Open last completed scan</Menu.LinkItem>}
            <Menu.Item className={menuItem} disabled={scanning || busy} onClick={onRescan}>{scanning ? "Scan running" : "Run scan now"}</Menu.Item>
            {admin && <Menu.LinkItem className={menuItem} render={<Link to={`/trackers/${t.id}?tab=share`} />}>Client report link</Menu.LinkItem>}
            <Menu.LinkItem className={menuItem} render={<Link to={`/trackers/${t.id}?tab=settings`} />}>Schedule</Menu.LinkItem>
            {admin && (
              <>
                <MenuSeparator />
                <Menu.Item className={cn(menuItem, "text-destructive")} disabled={busy} onClick={onDelete}>Delete</Menu.Item>
              </>
            )}
          </MenuContent>
        </Menu.Root>
      </Td>
    </tr>
  );
}
