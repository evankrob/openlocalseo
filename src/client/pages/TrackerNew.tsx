// The grid builder: business + keyword, grid size (3x3 to 13x13), radius,
// fixed zoom, data source and queue, schedule, and a live cost estimate.
import { keepPreviousData, useMutation, useQuery } from "@tanstack/react-query";
import { useEffect, useMemo, useState } from "react";
import { Link, useNavigate, useOutletContext, useSearchParams } from "react-router-dom";
import { GRID_DEFAULT_ZOOM, GRID_MAX_SIZE, GRID_MAX_ZOOM, GRID_MIN_SIZE, GRID_MIN_ZOOM, toKm } from "@/shared/grid";
import { applyMarkupUsd, creditsForProviderUsd, estimateScanCostUsd, type QueueMode } from "@/shared/pricing";
import { SHORE_TOLERANCE_M } from "@/shared/skip/water";
import { EMPTY_OVERRIDES, setCellOverride, type SkipOverrides } from "@/shared/skip/plan";
import { get, post } from "../lib/api";
import { saveGrid } from "../lib/save-grid";
import { useMedia } from "../lib/use-media";
import type { Me, SkipPreview } from "../lib/types";
import { GridPreview } from "../components/GridPreview";
import { Button, Card, CardHeader, EmptyState, ErrorNote, Field, Input, LoadError, Select, Spinner } from "../components/ui";
import { PageHeader } from "./shell";

type Business = { id: string; name: string; lat: number; lng: number; isDemo: boolean };
/** Demo businesses can't be scanned, so no grid can be built for them. */
const withoutDemo = (list: Business[]) => list.filter((b) => !b.isDemo);

const QUEUES: Array<{ value: QueueMode; label: string; note: string }> = [
  { value: "standard", label: "Standard", note: "Cheapest. Results in minutes. Best for scheduled scans." },
  { value: "priority", label: "Priority", note: "2x the price. Results in under a minute." },
  { value: "live", label: "Live", note: "3.3x the price. Results immediately." },
];

export function TrackerNew() {
  const me = useOutletContext<Me>();
  const nav = useNavigate();
  const [params] = useSearchParams();
  const businesses = useQuery({ queryKey: ["businesses"], queryFn: () => get<Business[]>("/businesses"), select: withoutDemo });
  // In one column the map comes first and stays in view, so each change to the settings shows on it.
  const wide = useMedia("(min-width: 64rem)");
  const [businessId, setBusinessId] = useState(params.get("business") ?? "");
  const [keyword, setKeyword] = useState("");
  const [size, setSize] = useState(7);
  const [radius, setRadius] = useState(5);
  const [unit, setUnit] = useState<"km" | "mi">("mi");
  const [zoom, setZoom] = useState(GRID_DEFAULT_ZOOM);
  const [searchType, setSearchType] = useState<"maps" | "local_finder">("maps");
  const [queueMode, setQueueMode] = useState<QueueMode>("standard");
  const [device, setDevice] = useState<"mobile" | "desktop">("mobile");
  const [monthly, setMonthly] = useState(true);
  const [day, setDay] = useState(1);
  const [override, setOverride] = useState<{ lat: number; lng: number } | null>(null);
  const [skipWater, setSkipWater] = useState(true);
  const [overrides, setOverrides] = useState<SkipOverrides>(EMPTY_OVERRIDES);

  const business = businesses.data?.find((b) => b.id === (businessId || businesses.data?.[0]?.id));
  const center = override ?? (business ? { lat: business.lat, lng: business.lng } : null);

  // Which grid points will be skipped (water, outside the service area) and what the scan costs without them.
  // Per-point choices are keyed by grid cell, so they reset when the grid itself changes.
  useEffect(() => setOverrides(EMPTY_OVERRIDES), [business?.id, center?.lat, center?.lng, size, radius, unit]);
  const radiusOk = radius > 0 && toKm(radius, unit) <= 80;
  const previewBody = business && center && radiusOk
    ? { businessId: business.id, centerLat: center.lat, centerLng: center.lng, gridSize: size, radius: { value: radius, unit }, queueMode, autoSkipWater: skipWater, skipOverrides: overrides }
    : null;
  const preview = useQuery({
    queryKey: ["skip-preview", previewBody],
    queryFn: () => post<SkipPreview>("/skip-preview", previewBody),
    enabled: !!previewBody,
    placeholderData: keepPreviousData,
  });
  const skipSummary = preview.data?.summary;
  // The price on screen still belongs to the previous grid: wait for the new one before spending.
  const pricing = preview.isPlaceholderData || preview.isLoading;

  const quote = useMemo(() => {
    // Only the points that will really be searched are charged.
    const points = skipSummary?.scannablePoints ?? size * size;
    const raw = estimateScanCostUsd(points, queueMode);
    const hosted = me.config.billingMode === "hosted";
    return { points, raw, charged: hosted ? applyMarkupUsd(raw, me.config.markup) : raw, credits: hosted ? creditsForProviderUsd(raw, me.config.markup) : 0 };
  }, [size, queueMode, me.config, skipSummary]);

  const save = useMutation({
    mutationFn: (runNow: boolean) => saveGrid(
      () => post<{ id: string }>("/trackers", {
        businessId: business!.id,
        keyword,
        centerLat: center!.lat,
        centerLng: center!.lng,
        gridSize: size,
        radius: { value: radius, unit },
        zoom,
        searchType,
        queueMode,
        device,
        schedule: { frequency: monthly ? "monthly" : "none", day },
        autoSkipWater: skipWater,
        skipOverrides: overrides,
      }),
      runNow ? (id) => post(`/trackers/${id}/scans`, { maxCostUsd: quote.charged, lastSeenScanId: null }) : undefined,
    ),
    onSuccess: ({ id, scanError }) => nav(`/trackers/${id}`, { state: scanError ? { scanError } : null }),
  });

  if (!businesses.data) {
    return (
      <>
        <PageHeader title="New grid scan" />
        {businesses.isLoading ? <Spinner /> : <LoadError what="your businesses" error={businesses.error} onRetry={() => businesses.refetch()} />}
      </>
    );
  }
  if (businesses.data.length === 0) {
    return (
      <>
        <PageHeader title="New grid scan" />
        <Card><EmptyState title="Add a business first"><Link className="text-primary underline" to="/businesses">Go to Businesses</Link></EmptyState></Card>
      </>
    );
  }

  const radiusKm = toKm(radius, unit);
  const ready = !!business && !!center && keyword.trim().length > 0 && radius > 0 && radiusKm <= 80 && (skipSummary?.scannablePoints ?? 1) > 0;

  const settings = (
    <Card key="settings" className="max-lg:[&_:is(input,select,button)]:scroll-mt-64 sm:max-lg:[&_:is(input,select,button)]:scroll-mt-96">
      <CardHeader title="Grid settings" description={wide ? undefined : "Tap the map to move the grid center. Tap a blue dot to skip that point, or a grey one to scan it."} />
      <form className="space-y-4 p-5" onSubmit={(e) => { e.preventDefault(); if (ready && !pricing && !save.isPending) save.mutate(true); }}>
        <Field label="Business">
          <Select value={business?.id ?? ""} onChange={(e) => { setBusinessId(e.target.value); setOverride(null); }}>
            {businesses.data.map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}
          </Select>
        </Field>
        <Field label="Keyword" hint="What a customer would search, e.g. &ldquo;coffee shop&rdquo;.">
          <Input required value={keyword} onChange={(e) => setKeyword(e.target.value)} />
        </Field>
        <Field label={`Grid size: ${size} x ${size} (${size * size} points)`} htmlFor="grid-size">
          <input id="grid-size" type="range" className="h-11 w-full md:h-auto" min={GRID_MIN_SIZE} max={GRID_MAX_SIZE} value={size} onChange={(e) => setSize(Number(e.target.value))} aria-label="Grid size" />
        </Field>
        <Field label="Radius" hint="Distance from the center to the outer edge of the grid.">
          <div className="flex gap-2">
            <Input type="number" min={0.5} step={0.5} value={radius} onChange={(e) => setRadius(Number(e.target.value))} />
            <Select aria-label="Radius unit" className="w-24" value={unit} onChange={(e) => setUnit(e.target.value as "km" | "mi")}><option value="mi">miles</option><option value="km">km</option></Select>
          </div>
          {radiusKm > 80 && <p className="text-xs text-destructive">Maximum radius is 80 km (50 mi).</p>}
        </Field>
        <Field group label="Skip water" hint={`Leaves out points that are on open water, more than ${SHORE_TOLERANCE_M} m from any shore. They are shown greyed out, never searched and never charged. Click a point on the map to switch it back on (or off).`}>
          <label className="flex min-h-11 items-center gap-2 text-sm md:min-h-0 md:pt-1"><input type="checkbox" checked={skipWater} onChange={(e) => setSkipWater(e.target.checked)} /> Skip points on open water</label>
        </Field>
        <Field label="Map zoom" hint="Fixed for every scan of this grid so results stay comparable over time. Lower zoom = wider viewport per point.">
          <Select value={zoom} onChange={(e) => setZoom(Number(e.target.value))}>
            {Array.from({ length: GRID_MAX_ZOOM - GRID_MIN_ZOOM + 1 }, (_, i) => GRID_MIN_ZOOM + i).map((z) => <option key={z} value={z}>{z}z{z === GRID_DEFAULT_ZOOM ? " (default)" : ""}</option>)}
          </Select>
        </Field>
        <div className="grid grid-cols-2 gap-3">
          <Field label="Source" hint="Which result list counts as truth.">
            <Select value={searchType} onChange={(e) => setSearchType(e.target.value as "maps" | "local_finder")}><option value="maps">Google Maps</option><option value="local_finder">Local Finder</option></Select>
          </Field>
          <Field label="Device"><Select value={device} onChange={(e) => setDevice(e.target.value as "mobile" | "desktop")}><option value="mobile">Mobile</option><option value="desktop">Desktop</option></Select></Field>
        </div>
        <Field label="Queue" hint={QUEUES.find((q) => q.value === queueMode)?.note}>
          <Select value={queueMode} onChange={(e) => setQueueMode(e.target.value as QueueMode)}>{QUEUES.map((q) => <option key={q.value} value={q.value}>{q.label}</option>)}</Select>
        </Field>
        <Field group label="Schedule">
          <div className="flex items-center gap-3 text-sm">
            <label className="flex min-h-11 items-center gap-2 md:min-h-0"><input type="checkbox" checked={monthly} onChange={(e) => setMonthly(e.target.checked)} /> Scan monthly on day</label>
            <Select aria-label="Day of the month" className="w-20" disabled={!monthly} value={day} onChange={(e) => setDay(Number(e.target.value))}>{Array.from({ length: 28 }, (_, i) => i + 1).map((d) => <option key={d}>{d}</option>)}</Select>
          </div>
        </Field>

        <div className="rounded-lg border border-border bg-muted p-3 text-sm" aria-live="polite">
          <div className="flex justify-between"><span>{quote.points} searches &times; {queueMode}</span><strong className="tabular-nums">${quote.charged.toFixed(4)}</strong></div>
          {skipSummary && (
            <p className="mt-1 text-xs" data-testid="skip-summary">
              <strong>{skipSummary.scannablePoints} of {skipSummary.gridPoints} points will be scanned.</strong>{" "}
              {skipSummary.skippedPoints > 0
                ? `${skipSummary.skippedPoints} skipped and not charged (${[["water", skipSummary.byReason.water], ["outside area", skipSummary.byReason.outside_area], ["user", skipSummary.byReason.user]].filter(([, n]) => Number(n) > 0).map(([label, n]) => `${n} ${label}`).join(", ")}).`
                : "None skipped."}
              {skipSummary.scannablePoints === 0 && <span className="text-destructive"> Nothing would be scanned: include some points.</span>}
            </p>
          )}
          {preview.isError && <p role="alert" className="mt-1 text-xs text-destructive">Could not check which points will be skipped, so this counts every point. The real cost can only be lower.</p>}
          <p className="mt-1 text-xs text-muted-foreground">
            {me.config.billingMode === "hosted"
              ? `${quote.credits} credits (DataForSEO cost $${quote.raw.toFixed(4)} + ${Math.round((me.config.markup - 1) * 100)}%).`
              : `Billed by DataForSEO to your own account. ${me.config.dataMode === "mock" ? "Mock mode: nothing is actually charged." : ""}`}
          </p>
        </div>
        <ErrorNote error={save.error} />
        <div className="flex gap-2">
          <Button type="submit" disabled={!ready || pricing || save.isPending}>{save.isPending ? "Saving..." : <>Save &amp; run scan</>}</Button>
          <Button type="button" variant="outline" disabled={!ready || save.isPending} onClick={() => save.mutate(false)}>Save only</Button>
        </div>
      </form>
    </Card>
  );
  const map = (
    <Card key="map" className="isolate z-10 self-start p-3 max-lg:[@media(min-height:600px)]:sticky max-lg:top-2">
      {center ? (
        <>
          <GridPreview
            className="h-[200px] w-full overflow-hidden rounded-xl border border-border sm:h-[320px] lg:h-[420px]"
            center={center}
            size={size}
            radiusKm={Math.min(radiusKm, 80)}
            onCenterChange={setOverride}
            plan={preview.data?.points}
            onTogglePoint={(p) => setOverrides((o) => setCellOverride(o, p, p.skip ? "scan" : "skip"))}
          />
          {wide && <p className="px-1 pt-2 text-xs text-muted-foreground">Click the map or drag the marker to move the grid center. Each blue dot is one search, as a customer standing there would see it. Grey dots are skipped; click any dot to switch it.</p>}
        </>
      ) : <EmptyState title="Choose a business" />}
    </Card>
  );

  return (
    <>
      <PageHeader title="New grid scan" description="Pick a business and keyword, shape the grid, and see what it will cost before anything runs." />
      {/* Reordered in the page itself, not by CSS, so tabbing and screen readers follow what is on screen. */}
      <div className="grid grid-cols-1 gap-6 lg:grid-cols-[400px_1fr]">
        {wide ? [settings, map] : [map, settings]}
      </div>
    </>
  );
}
