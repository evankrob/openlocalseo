import { Menu } from "@base-ui/react/menu";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowDown, ArrowUp, ArrowUpDown, CalendarDays, ChevronDown, ChevronLeft, ChevronRight, Download, ExternalLink, Layers, MoreHorizontal, Plus, Search } from "lucide-react";
import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { Link, useOutletContext, useSearchParams } from "react-router-dom";
import { rankTier } from "@/shared/rank";
import { NOT_FOUND_RANK } from "@/shared/metrics";
import { del, get, isUnanswered, post } from "../lib/api";
import { cn } from "../lib/cn";
import { chargeLabel, fmtDate, fmtDateTime, fmtDateUtc } from "../lib/format";
import {
  DATE_RANGES, RANGE_PHRASE, STATUS_FILTERS, gridSizeLabel, isScanning, listGrids, mapsUrl, paramsFromState, rescanConfirmText, searchSync, stateFromParams, toggleSort,
  type DateRange, type GridListResult, type GridListState, type GridTab, type SortDir, type SortKey,
} from "../lib/rankGrids";
import type { Me, ScanQuote, SkipPreview, TrackerSummary } from "../lib/types";
import { DemoBadge, DemoBanner, LoadDemoButton } from "../components/Demo";
import { Badge, Button, ButtonLink, Card, EmptyState, ErrorNote, Input, LoadError, MenuContent, MenuSeparator, Select, Spinner, Td, Th, button, menuItem } from "../components/ui";
import { useAlerts } from "./Alerts";
import { PageHeader } from "./shell";

export const statusTone = (status: string) =>
  status === "completed" ? "success" : status === "failed" ? "danger" : "info";

const SORTS: Array<{ value: string; sort: SortKey; dir: SortDir; label: string }> = [
  { value: "last_scan desc", sort: "last_scan", dir: "desc", label: "Newest scan first" },
  { value: "last_scan asc", sort: "last_scan", dir: "asc", label: "Oldest scan first" },
  { value: "business asc", sort: "business", dir: "asc", label: "Business A to Z" },
  { value: "business desc", sort: "business", dir: "desc", label: "Business Z to A" },
];

const TABS: Array<[GridTab, string]> = [["one_time", "One time"], ["scheduled", "Scheduled"]];

/** The same skip-aware quote the tracker page shows; its charge is also the approved cost ceiling. */
const quoteFor = (id: string) => get<SkipPreview>(`/trackers/${id}/skip-plan`).then((p): ScanQuote => p.quote);

type Outcome = { ok: string[]; failed: Array<{ name: string; message: string }> };

/**
 * Runs one call per tracker, one at a time (the scan rate limit counts each), and reports per-row failures.
 * Without an answer it stops: that call may still have gone through, and the next ones would likely hang too.
 */
async function eachTracker(rows: TrackerSummary[], fn: (t: TrackerSummary) => Promise<unknown>): Promise<Outcome> {
  const out: Outcome = { ok: [], failed: [] };
  for (const [i, t] of rows.entries()) {
    const name = `${t.business.name} · ${t.keyword}`;
    try {
      await fn(t);
      out.ok.push(t.id);
    } catch (e) {
      if (isUnanswered(e)) {
        const rest = rows.length - i - 1;
        out.failed.push({ name, message: `no answer, so it may have gone through: check the list before trying again${rest ? `; ${rest} more not tried` : ""}` });
        break;
      }
      out.failed.push({ name, message: e instanceof Error ? e.message : "Failed" });
    }
  }
  return out;
}

/** "Last 365 days" in the middle of a button's text. */
const rangeName = (range: DateRange) => (DATE_RANGES.find((r) => r.value === range)?.label ?? "All time").toLowerCase();

function olderText(older: NonNullable<GridListResult["older"]>, range: DateRange, filtered: boolean) {
  const when = range === "this_year" ? `before ${fmtDate(new Date(older.before).toISOString())}` : "before that";
  return `${older.count.toLocaleString()} ${filtered ? "matching " : ""}${older.count === 1 ? "grid was" : "grids were"} last scanned ${when}.`;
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
  // With nothing scheduled (demo data, or only one-time grids), the page opens on the tab that has the grids.
  const noneScheduled = Boolean(q.data?.length) && !q.data?.some((t) => t.scheduleFrequency === "monthly");
  const state = useMemo((): GridListState => {
    const fromUrl = stateFromParams(params);
    return { ...fromUrl, search, tab: noneScheduled && !params.has("tab") ? "one_time" : fromUrl.tab };
  }, [params, search, noneScheduled]);
  const update = (next: Partial<GridListState>, resetPage = true) => {
    const merged = { ...state, ...(resetPage ? { page: 1 } : {}), ...next };
    const p = paramsFromState(merged);
    if (noneScheduled && merged.tab === "scheduled") p.set("tab", "scheduled");
    setParams(p, { replace: true });
  };
  const list = useMemo(() => listGrids(q.data ?? [], state, new Date()), [q.data, state]);

  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  const [notice, setNotice] = useState<{ tone: "success" | "danger"; text: string } | null>(null);
  // Only rows on the current page can be acted on, so a stale selection elsewhere is ignored.
  // Demo grids can't be scanned or deleted one by one, so they can't be picked either.
  const pickable = list.rows.filter((t) => !t.business.isDemo);
  const picked = pickable.filter((t) => selected.has(t.id));
  const allPicked = pickable.length > 0 && picked.length === pickable.length;
  const togglePick = (id: string) => setSelected((s) => { const n = new Set(s); if (n.has(id)) n.delete(id); else n.add(id); return n; });
  const togglePage = () => setSelected(allPicked ? new Set() : new Set(pickable.map((t) => t.id)));

  const done = (verb: string, failVerb: string, out: Outcome) => {
    setSelected(new Set());
    const ok = out.ok.length ? `${verb} ${out.ok.length} grid${out.ok.length === 1 ? "" : "s"}. ` : "";
    setNotice(out.failed.length
      ? { tone: "danger", text: `${ok}${out.failed.length} ${failVerb}: ${out.failed.map((f) => `${f.name} (${f.message})`).join("; ")}` }
      : { tone: "success", text: ok.trim() });
  };

  // One action at a time. A ref, because a second press can come before the buttons redraw as disabled.
  const acting = useRef(false);
  const once = (mutate: (rows: TrackerSummary[]) => void, rows: TrackerSummary[]) => {
    if (acting.current) return;
    acting.current = true;
    setNotice(null);
    mutate(rows);
  };
  // The next action waits for the fresh list, so it knows about the scans this one started.
  const settled = async () => {
    qc.invalidateQueries({ queryKey: ["usage"] });
    await qc.invalidateQueries({ queryKey: ["trackers"] });
    acting.current = false;
  };

  const rescan = useMutation({
    mutationFn: async (rows: TrackerSummary[]) => {
      const idle = rows.filter((t) => !isScanning(t));
      if (idle.length === 0) { setNotice({ tone: "danger", text: "Already scanning: wait for the running scan to finish." }); return null; }
      const quotes = new Map(await Promise.all(idle.map(async (t) => [t.id, (await quoteFor(t.id)).chargedUsd] as const)));
      const total = { chargedUsd: [...quotes.values()].reduce((sum, usd) => sum + usd, 0) };
      const what = idle.length === 1 ? `"${idle[0]?.business.name} · ${idle[0]?.keyword}"` : `${idle.length} grids`;
      const text = rescanConfirmText({ what, estimate: chargeLabel(total), dataMode: me.config.dataMode, alreadyScanning: rows.length - idle.length });
      if (!confirm(text)) return null;
      // The newest scan in this list goes along: if there is a newer one, the server starts (and charges) nothing.
      return eachTracker(idle, (t) => post(`/trackers/${t.id}/scans`, { maxCostUsd: quotes.get(t.id), lastSeenScanId: t.latestScan?.id ?? null }));
    },
    onSuccess: (out) => { if (out) done("Started scans for", "could not start", out); },
    onSettled: settled,
  });
  const remove = useMutation({
    mutationFn: async (rows: TrackerSummary[]) => {
      const what = rows.length === 1 ? `"${rows[0]?.business.name} · ${rows[0]?.keyword}"` : `${rows.length} grids`;
      if (!confirm(`Delete ${what}? Scans are kept but the grid stops appearing.`)) return null;
      return eachTracker(rows, (t) => del(`/trackers/${t.id}`));
    },
    onSuccess: (out) => { if (out) done("Deleted", "could not be deleted", out); },
    onSettled: settled,
  });
  const busy = rescan.isPending || remove.isPending;

  const empty = q.data?.length === 0;
  const filtered = state.search.trim() !== "" || state.status !== "all";
  const showOlder = () => { if (list.older) update({ range: list.older.range }); };
  const other = state.tab === "scheduled" ? "one_time" : "scheduled";
  const otherTab = list.counts[other] > 0 && (
    <button type="button" className="text-primary underline" onClick={() => update({ tab: other })}>{list.counts[other]} {other === "scheduled" ? "scheduled" : "one time"}</button>
  );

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
            <ButtonLink to="/trackers/new"><Plus className="size-4" /> New scan</ButtonLink>
          </div>
        }
      />
      <DemoBanner />
      {unread > 0 && (
        <Link to="/alerts" className="block rounded-lg border border-destructive/40 bg-destructive/10 px-4 py-3 text-sm hover:bg-destructive/15">
          <Badge tone="danger" className="mr-2">{unread}</Badge>
          {unread === 1 ? "unread alert" : "unread alerts"}: rankings dropped or a scan had data problems. Review them.
        </Link>
      )}
      {q.error && <LoadError what="your grids" error={q.error} onRetry={() => q.refetch()} />}
      <ErrorNote error={rescan.error ?? remove.error} />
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
            <LoadDemoButton />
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
                  className={cn("-mb-px whitespace-nowrap border-b-2 px-3 py-3 text-sm md:py-2", state.tab === key ? "border-primary font-medium" : "border-transparent text-muted-foreground hover:text-foreground")}
                >
                  {label} <span className="tabular-nums">({list.counts[key]})</span>
                </button>
              ))}
            </div>
            <label className="relative mb-2 flex items-center gap-2 text-sm text-muted-foreground">
              <CalendarDays className="size-4" aria-hidden="true" />
              <span className="sr-only">Last scanned</span>
              <Select className="w-auto md:h-8" value={state.range} onChange={(e) => update({ range: e.target.value as GridListState["range"] })} title="Filter by last scan date">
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
                <Menu.Item className={menuItem} disabled={picked.length === 0} onClick={() => once(rescan.mutate, picked)}>Run scan now</Menu.Item>
                {admin && <Menu.Item className={cn(menuItem, "text-destructive")} disabled={picked.length === 0} onClick={() => once(remove.mutate, picked)}>Delete</Menu.Item>}
                {picked.length === 0 && <div className="px-2.5 py-1.5 text-xs text-muted-foreground">Select rows first</div>}
              </MenuContent>
            </Menu.Root>
            <div className="relative min-w-48 flex-1 sm:max-w-xs">
              <Search className="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-muted-foreground" aria-hidden="true" />
              <Input
                type="search"
                className="pl-8 md:h-8"
                placeholder="Search business or keyword"
                aria-label="Search business or keyword"
                value={state.search}
                onChange={(e) => onSearch(e.target.value)}
              />
            </div>
            <Select className="w-auto md:h-8" aria-label="Filter by status" value={state.status} onChange={(e) => update({ status: e.target.value as GridListState["status"] })}>
              {STATUS_FILTERS.map((s) => <option key={s.value} value={s.value}>{s.label}</option>)}
            </Select>
            {busy && <Spinner />}
            <nav className="ml-auto flex items-center gap-1 text-sm text-muted-foreground" aria-label="Pagination">
              <span className="tabular-nums" aria-live="polite">{list.rangeLabel}</span>
              <Button size="icon" variant="ghost" className="md:size-8" aria-label="Previous page" disabled={list.page <= 1} onClick={() => update({ page: list.page - 1 }, false)}><ChevronLeft className="size-4" /></Button>
              <Button size="icon" variant="ghost" className="md:size-8" aria-label="Next page" disabled={list.page >= list.pageCount} onClick={() => update({ page: list.page + 1 }, false)}><ChevronRight className="size-4" /></Button>
            </nav>
          </div>

          {/* Phones show each grid as a block, without the table's headings: sorting and Select all go here. */}
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border px-5 pb-2 md:hidden">
            <label className="flex min-h-11 items-center gap-2 text-sm"><input type="checkbox" className="size-5" checked={allPicked} disabled={pickable.length === 0} onChange={togglePage} /> Select all</label>
            <Select className="w-auto" aria-label="Sort by" value={`${state.sort} ${state.dir}`} onChange={(e) => { const sort = SORTS.find((s) => s.value === e.target.value); if (sort) update({ sort: sort.sort, dir: sort.dir }); }}>
              {SORTS.map((s) => <option key={s.value} value={s.value}>{s.label}</option>)}
            </Select>
          </div>
          {/* relative: keeps the absolutely positioned sr-only header text inside the scroll box on phones. */}
          <div className="relative overflow-x-auto">
            <table className="stack-table w-full text-left text-sm md:min-w-[860px]">
              <thead>
                <tr>
                  <Th className="w-10">
                    <input
                      type="checkbox"
                      className="size-4 align-middle"
                      aria-label="Select all rows on this page"
                      checked={allPicked}
                      disabled={pickable.length === 0}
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
                  <Row key={t.id} t={t} admin={admin} picked={selected.has(t.id)} onPick={() => togglePick(t.id)} busy={busy} onRescan={() => once(rescan.mutate, [t])} onDelete={() => once(remove.mutate, [t])} />
                ))}
              </tbody>
            </table>
            {list.total === 0 && (list.older ? (
              <EmptyState title={`No ${filtered ? "matching grids" : "grids"} scanned ${RANGE_PHRASE[state.range]}`}>
                <p>{olderText(list.older, state.range, filtered)} Your data is still here.</p>
                <Button className="mt-3" onClick={showOlder}>Show {rangeName(list.older.range)}</Button>
                {otherTab && <p className="mt-3">Or see {otherTab}.</p>}
              </EmptyState>
            ) : (
              <EmptyState title="No grids match">Try another search, status or date range. {otherTab}</EmptyState>
            ))}
            {/* The default range, which nobody picked: say that it leaves grids out. */}
            {list.total > 0 && list.older && state.range === "this_year" && (
              <p className="flex flex-wrap items-center gap-x-2 border-t border-border px-5 py-2 text-sm text-muted-foreground">
                {olderText(list.older, state.range, filtered)}
                <Button variant="outline" size="sm" onClick={showOlder}>Show {rangeName(list.older.range)}</Button>
              </p>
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
  const demo = t.business.isDemo;
  const avg = done?.atrp ?? null;
  return (
    <tr className={cn("hover:bg-accent/50", picked && "bg-primary/5")}>
      <Td>{!demo && <input type="checkbox" className="size-5 align-middle md:size-4" aria-label={`Select ${t.business.name} · ${t.keyword}`} checked={picked} onChange={onPick} />}</Td>
      <Td className="md:max-w-80">
        <div className="flex items-center gap-1.5">
          <Link to={`/trackers/${t.id}`} className="truncate font-semibold hover:underline">{t.business.name}</Link>
          {/* A made-up business is not on Google Maps. */}
          {demo ? <DemoBadge className="shrink-0" /> : <a href={mapsUrl(t.business)} target="_blank" rel="noreferrer" className="shrink-0 text-muted-foreground hover:text-foreground" aria-label={`View ${t.business.name} on Google Maps (opens in a new tab)`} title="View on Google Maps">
            <ExternalLink className="size-3.5" />
          </a>}
        </div>
        {t.business.address && <div className="truncate text-xs text-muted-foreground" title={t.business.address}>{t.business.address}</div>}
        <Badge tone="neutral" className="mt-1 px-1.5 py-0 text-[10px] uppercase tracking-wide">{t.searchType === "maps" ? "Maps" : "Local Finder"}</Badge>
      </Td>
      <Td><Badge tone="info" className="max-w-56 truncate">{t.keyword}</Badge></Td>
      <Td label="Avg. rank">
        {avg == null ? <span className="text-muted-foreground">-</span> : (
          <span className="inline-flex items-center gap-2 font-semibold tabular-nums">
            <span className="size-2.5 shrink-0 rounded-full" style={{ background: `var(--rank-${rankTier(avg)})` }} aria-hidden="true" />
            {avg.toFixed(2)}
          </span>
        )}
      </Td>
      <Td label="Grid size" className="whitespace-nowrap text-xs tabular-nums">{gridSizeLabel(t)}</Td>
      <Td className="whitespace-nowrap">
        {latest ? <div className="tabular-nums">{fmtDateTime(latest.createdAt)}</div> : <div className="text-muted-foreground">Not scanned yet</div>}
        <div className="mt-0.5 flex items-center gap-1.5 text-xs text-muted-foreground">
          {scanning ? <Badge tone="info">Scanning</Badge> : latest?.status === "failed" ? <Badge tone="danger" title={latest.error ?? undefined}>Failed</Badge> : null}
          {t.scheduleFrequency === "monthly" && t.nextRunAt && <span>Next {fmtDateUtc(t.nextRunAt)}</span>}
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
            {!demo && <Menu.Item className={menuItem} disabled={scanning || busy} onClick={onRescan}>{scanning ? "Scan running" : "Run scan now"}</Menu.Item>}
            {admin && <Menu.LinkItem className={menuItem} render={<Link to={`/trackers/${t.id}?tab=share`} />}>Client report link</Menu.LinkItem>}
            {!demo && <Menu.LinkItem className={menuItem} render={<Link to={`/trackers/${t.id}?tab=settings`} />}>Schedule</Menu.LinkItem>}
            {admin && !demo && (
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
