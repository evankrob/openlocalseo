// MCP server (Streamable HTTP, stateless) following open-seo's pattern: tools
// are thin wrappers over the same services the REST API uses, each call is
// scoped to the API key's workspace, and tools that spend money take an
// explicit approved cost ceiling.
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { ZodError, z } from "zod";
import { AppError } from "@/shared/errors";
import { emptyGrid, fromKm, setCell } from "@/shared/grid";
import { asBusinessId, asTrackerId } from "@/shared/ids";
import { businessInputSchema, trackerInputSchema } from "@/shared/schemas";
import { BUSINESS_TYPES } from "@/shared/skip/plan";
import { listAlerts } from "../alerts";
import {
  addBusinessOnce,
  createTrackerOnce,
  findDuplicateBusinesses,
  getBusiness,
  getTracker,
  listBusinesses,
  updateTracker,
} from "../catalog";
import { assertNotDemo } from "../demo/guard";
import { nominatimGeocoder } from "../geocode";
import { parsePlaceLink } from "./place-link";
import type { AuthContext } from "../auth/accounts";
import { getGbpOverview, listReviews } from "../gbp/queries";
import { throttleScans } from "../ratelimit";
import { previewTrackerSkips } from "../scans/preview";
import { createScan } from "../scans/service";
import { getScanOverlay } from "../scans/overlay";
import { asScanId } from "@/shared/ids";
import { getScanDetail, listTrackerSummaries, listWorkspaceScans } from "../scans/queries";
import type { ProcessDeps } from "../scans/process";

/** A run_scan that does not name the last scan is taken for a repeat when the tracker was scanned this recently. */
const REPEAT_SCAN_HOURS = 24;

type Ctx = { auth: AuthContext; deps: ProcessDeps; baseUrl: string };

function ok(text: string, structuredContent: Record<string, unknown>): CallToolResult {
  return { content: [{ type: "text", text }], structuredContent };
}

function fail(error: unknown): CallToolResult {
  // Zod errors come from re-checking input against the app's own request schemas
  // (the same ones the REST API uses); report them like the API does.
  const message =
    error instanceof AppError
      ? `${error.code}: ${error.message}`
      : error instanceof ZodError
        ? `VALIDATION_ERROR: ${error.issues.map((i) => `${i.path.join(".") || "input"}: ${i.message}`).join("; ")}`
        : "Unexpected error";
  if (!(error instanceof AppError) && !(error instanceof ZodError)) console.error("mcp.tool-error", error);
  return { isError: true, content: [{ type: "text", text: message }] };
}

const guard =
  <A>(fn: (args: A) => Promise<CallToolResult>) =>
  async (args: A): Promise<CallToolResult> => {
    try {
      return await fn(args);
    } catch (error) {
      return fail(error);
    }
  };

/** Assistants repeat what they read, so a demo business carries the warning in its name. */
const labelled = (name: string, isDemo: boolean) => (isDemo ? `${name} (demo, made-up data)` : name);

type BusinessRow = Awaited<ReturnType<typeof getBusiness>>;
type TrackerRow = Awaited<ReturnType<typeof getTracker>>;

const businessView = (b: BusinessRow) => ({
  businessId: b.id,
  name: labelled(b.name, b.isDemo),
  demo: b.isDemo,
  placeId: b.placeId,
  cid: b.cid,
  address: b.address,
  domain: b.domain,
  category: b.category,
  lat: b.lat,
  lng: b.lng,
  businessType: b.businessType,
  gbpTracking: b.gbpTracking,
  createdAt: b.createdAt,
});

const trackerView = (t: TrackerRow, baseUrl: string) => ({
  trackerId: t.id,
  businessId: t.businessId,
  keyword: t.keyword,
  grid: `${t.gridSize}x${t.gridSize}`,
  gridSize: t.gridSize,
  radius: { value: Math.round(fromKm(t.radiusKm, t.radiusUnit) * 1000) / 1000, unit: t.radiusUnit },
  center: { lat: t.centerLat, lng: t.centerLng },
  zoom: t.zoom,
  searchType: t.searchType,
  queueMode: t.queueMode,
  device: t.device,
  languageCode: t.languageCode,
  depth: t.depth,
  autoSkipWater: t.autoSkipWater,
  schedule: { frequency: t.scheduleFrequency, day: t.scheduleDay, nextRunAt: t.nextRunAt },
  autoScan: t.scheduleFrequency === "monthly",
  createdAt: t.createdAt,
  url: `${baseUrl}/trackers/${t.id}`,
});

export function buildMcpServer({ auth, deps, baseUrl }: Ctx): McpServer {
  const server = new McpServer({ name: "openlocalseo", version: "0.1.0" });
  const ws = auth.workspaceId;

  server.registerTool(
    "list_trackers",
    {
      title: "List trackers",
      description:
        "List saved rank-grid trackers (business + keyword + grid settings) with their latest scan result. Use the id with run_scan or list_scans.",
      inputSchema: {},
      annotations: { readOnlyHint: true },
    },
    guard(async () => {
      const trackers = await listTrackerSummaries(deps.db, ws);
      const rows = trackers.map((t) => ({
        trackerId: t.id,
        businessId: t.business.id,
        business: labelled(t.business.name, t.business.isDemo),
        keyword: t.keyword,
        grid: `${t.gridSize}x${t.gridSize}`,
        queue: t.queueMode,
        lastScan: t.latestScan && { scanId: t.latestScan.id, status: t.latestScan.status, at: t.latestScan.createdAt },
        lastCompleted: t.lastCompleted && {
          scanId: t.lastCompleted.id,
          atrp: t.lastCompleted.atrp,
          arp: t.lastCompleted.arp,
          solv: t.lastCompleted.solv,
        },
      }));
      return ok(
        rows.length
          ? rows.map((r) => `${r.trackerId}: ${r.business} / "${r.keyword}" (${r.grid}, ${r.queue})`).join("\n")
          : "No trackers yet. Create one in the web app first.",
        { trackers: rows },
      );
    }),
  );

  server.registerTool(
    "quote_scan",
    {
      title: "Quote scan",
      description:
        "Preview what a scan of this tracker would cost and which grid points it would skip (on open water, outside the service area, or skipped by the user). Only the scanned points are charged. Read-only: starts nothing and spends nothing. Show the user this before run_scan.",
      inputSchema: { trackerId: z.string().describe("Tracker id from list_trackers.") },
      annotations: { readOnlyHint: true },
    },
    guard(async (args: { trackerId: string }) => {
      const preview = await previewTrackerSkips(deps, ws, asTrackerId(args.trackerId));
      const { quote, summary } = preview;
      const skipped = preview.points.filter((p) => p.skip).map((p) => ({ row: p.row, col: p.col, reason: p.skip }));
      return ok(
        `${quote.points} of ${quote.gridPoints} points would be scanned (${quote.skippedPoints} skipped: ${summary.byReason.water} water, ${summary.byReason.outside_area} outside area, ${summary.byReason.user} user); ${quote.queueMode} queue, estimated $${quote.chargedUsd}.`,
        { quote, skipped, serviceArea: preview.serviceArea },
      );
    }),
  );

  server.registerTool(
    "run_scan",
    {
      title: "Run scan",
      description:
        "Start a rank-grid scan for a tracker. This spends money on your DataForSEO account: show the user the cost and pass the amount they approved as maxCostUsd. The scan is rejected if its estimated charge is higher. Standard-queue scans take minutes; poll get_scan until status is completed. If the answer to this call got lost, look at list_scans before calling again: a tracker scanned in the last 24 hours is only scanned again when lastSeenScanId names its newest scan.",
      inputSchema: {
        trackerId: z.string().describe("Tracker id from list_trackers."),
        maxCostUsd: z.number().positive().describe("Maximum estimated charge in USD the user approved."),
        lastSeenScanId: z
          .string()
          .max(64)
          .optional()
          .describe("The tracker's newest scan (lastScan.scanId from list_trackers) that the user has seen. Needed only to scan again within 24 hours of the last scan. Nothing starts if there is a newer one."),
      },
      annotations: { readOnlyHint: false, openWorldHint: true, destructiveHint: false },
    },
    guard(async (args: { trackerId: string; maxCostUsd: number; lastSeenScanId?: string }) => {
      await throttleScans(deps, ws);
      const { scanId, quote } = await createScan(deps, ws, asTrackerId(args.trackerId), {
        trigger: "mcp",
        maxCostUsd: args.maxCostUsd,
        lastSeenScanId: args.lastSeenScanId === undefined ? undefined : asScanId(args.lastSeenScanId),
        noScanSince: new Date((deps.now?.() ?? new Date()).getTime() - REPEAT_SCAN_HOURS * 3_600_000),
      });
      return ok(
        `Scan ${scanId} started (${quote.points} points scanned, ${quote.skippedPoints} skipped, ${quote.queueMode} queue, estimated $${quote.chargedUsd}). Poll get_scan until it completes.`,
        { scanId, status: "queued", estimatedCostUsd: quote.chargedUsd, points: quote.points, skippedPoints: quote.skippedPoints, url: `${baseUrl}/scans/${scanId}` },
      );
    }),
  );

  server.registerTool(
    "list_scans",
    {
      title: "List scans",
      description: "List recent scans with their metrics (ARP, ATRP, SoLV), newest first. Optionally filter by tracker.",
      inputSchema: {
        trackerId: z.string().optional(),
        limit: z.number().int().min(1).max(100).default(20),
      },
      annotations: { readOnlyHint: true },
    },
    guard(async (args: { trackerId?: string; limit: number }) => {
      const rows = await listWorkspaceScans(deps.db, ws, { trackerId: args.trackerId, limit: args.limit });
      const scans = rows.map((s) => ({
        scanId: s.id,
        trackerId: s.trackerId,
        business: labelled(s.businessName, s.isDemo),
        keyword: s.keyword,
        status: s.status,
        createdAt: s.createdAt,
        arp: s.arp,
        atrp: s.atrp,
        solv: s.solv,
        foundPoints: s.foundPoints,
        totalPoints: s.totalPoints,
        skippedPoints: s.skippedPoints,
      }));
      return ok(
        scans.length
          ? scans
              .map((s) => `${s.scanId} ${s.createdAt} ${s.status} ${s.business} / "${s.keyword}" ATRP ${s.atrp ?? "-"} SoLV ${s.solv ?? "-"}%`)
              .join("\n")
          : "No scans yet.",
        { scans },
      );
    }),
  );

  server.registerTool(
    "get_scan",
    {
      title: "Get scan",
      description:
        "Get one scan: status, metrics, a grid of ranks (rows north to south, columns west to east; null = not found in the top 20, or skipped: see skippedGrid) and the top competitors. Skipped points (water, outside area, user) are left out of every metric. `overlay` lists the tracker's chosen competitors (default top 5 by top-3 appearances plus any pinned, hidden ones removed) with average rank (not found = 21), SoLV, points found and head-to-head wins/losses/ties against the client.",
      inputSchema: {
        scanId: z.string(),
        competitors: z.number().int().min(0).max(25).default(10).describe("How many top competitors to include."),
      },
      annotations: { readOnlyHint: true },
    },
    guard(async (args: { scanId: string; competitors: number }) => {
      const detail = await getScanDetail(deps.db, args.scanId, { workspaceId: ws });
      const size = detail.scan.gridSize;
      const grid = emptyGrid<number | null>(size, null);
      const skippedGrid = emptyGrid<string | null>(size, null);
      for (const p of detail.points) {
        setCell(grid, p.row, p.col, p.rank);
        setCell(skippedGrid, p.row, p.col, p.skipReason);
      }
      const competitors = detail.competitors.slice(0, args.competitors).map((c) => ({
        name: c.name, atrp: c.atrp, arp: c.arp, solv: c.solv, rating: c.rating, ratingCount: c.ratingCount,
      }));
      const overlay = detail.scan.status === "completed" && args.competitors > 0 ? await getScanOverlay(deps.db, ws, asScanId(args.scanId)) : null;
      const s = detail.scan;
      const business = labelled(detail.business.name, detail.business.isDemo);
      const summary =
        s.status === "completed"
          ? `${business} / "${s.keyword}": ATRP ${s.atrp}, ARP ${s.arp ?? "n/a"}, SoLV ${s.solv}% (found at ${s.foundPoints}/${s.totalPoints} points scanned${s.skippedPoints ? `; ${s.skippedPoints} more skipped` : ""}).`
          : `Scan is ${s.status}${s.error ? `: ${s.error}` : ""}.`;
      return ok(summary, {
        scanId: s.id,
        status: s.status,
        business,
        keyword: s.keyword,
        createdAt: s.createdAt,
        metrics: detail.metrics,
        grid,
        skippedGrid,
        skippedPoints: s.skippedPoints,
        competitors,
        overlay: overlay && {
          // expired: retention removed the per-point results; the grid and metrics above remain
          expired: overlay.expired,
          competitors: overlay.competitors.map((c) => ({
            name: c.name,
            source: c.source,
            atrp: c.metrics.atrp,
            arp: c.metrics.arp,
            solv: c.metrics.solv,
            foundPoints: c.metrics.foundPoints,
            totalPoints: c.metrics.totalPoints,
            headToHead: c.headToHead,
            possibleDuplicateOf: c.possibleDuplicateOf,
          })),
        },
        error: s.error,
        url: `${baseUrl}/scans/${s.id}`,
      });
    }),
  );

  server.registerTool(
    "list_alerts",
    {
      title: "List alerts",
      description:
        "List rank-drop alerts (ATRP/SoLV/found-points drops, lost top-3 at the center, or scans with mostly failed points), failed jobs, Google profile rating drops and low-star reviews, unread first. Each shows the metrics before and after.",
      inputSchema: {
        unreadOnly: z.boolean().default(false),
        limit: z.number().int().min(1).max(100).default(20),
      },
      annotations: { readOnlyHint: true },
    },
    guard(async (args: { unreadOnly: boolean; limit: number }) => {
      const { alerts: all, unreadCount } = await listAlerts(deps.db, ws, { limit: args.unreadOnly ? 200 : args.limit });
      const rows = (args.unreadOnly ? all.filter((a) => a.readAt === null) : all).slice(0, args.limit).map((a) => {
        const common = { alertId: a.id, kind: a.kind, severity: a.severity, business: a.businessName, createdAt: a.createdAt, read: a.readAt !== null };
        const line = `${common.read ? "  " : "* "}${a.severity} ${a.kind} ${a.businessName}`;
        if (a.source === "job") {
          return {
            row: { ...common, jobType: a.jobType, trackerId: a.trackerId, businessId: a.businessId, scanId: a.scanId, snapshotId: a.snapshotId, keyword: a.keyword, message: a.message },
            text: `${line}${a.keyword ? ` / "${a.keyword}"` : ""}: job failed (${a.message})`,
          };
        }
        if (a.source === "gbp") {
          const { rating, reviewCount, negativeReviews } = a.metrics;
          return {
            row: { ...common, businessId: a.businessId, snapshotId: a.snapshotId, rating, reviewCount, negativeReviews: negativeReviews ?? null, url: `${baseUrl}/businesses` },
            text: `${line}: rating ${rating.before ?? "-"} -> ${rating.after ?? "-"}${negativeReviews ? `, ${negativeReviews.count} new low review(s)` : ""}`,
          };
        }
        return {
          row: {
            ...common,
            trackerId: a.trackerId,
            keyword: a.keyword,
            scanId: a.scanId,
            reasons: a.metrics.reasons,
            before: a.metrics.before,
            after: a.metrics.after,
            url: `${baseUrl}/scans/${a.scanId}`,
          },
          text: `${line} / "${a.keyword}": ATRP ${a.metrics.before?.atrp ?? "-"} -> ${a.metrics.after.atrp ?? "-"}, SoLV ${a.metrics.before?.solv ?? "-"} -> ${a.metrics.after.solv ?? "-"}%`,
        };
      });
      return ok(rows.length ? rows.map((r) => r.text).join("\n") : "No alerts.", { unreadCount, alerts: rows.map((r) => r.row) });
    }),
  );

  server.registerTool(
    "get_gbp_profile",
    {
      title: "Get Google Business Profile",
      description:
        "Latest tracked Google Business Profile snapshot for a business: rating, review count, review velocity (reviews per 30 days), unanswered reviews among the newest 20, claimed status, category, photo count, plus the rating/review-count history. Read-only: snapshots are taken monthly for businesses with tracking turned on, or from the web app.",
      inputSchema: { businessId: z.string().describe("Business id (list_trackers shows it).") },
      annotations: { readOnlyHint: true },
    },
    guard(async (args: { businessId: string }) => {
      const overview = await getGbpOverview(deps.db, ws, asBusinessId(args.businessId));
      const l = overview.latest;
      const name = labelled(overview.business.name, overview.business.isDemo);
      return ok(
        l
          ? `${name}: ${l.rating ?? "n/a"} stars from ${l.reviewCount ?? "n/a"} reviews, ${l.velocity30d ?? "n/a"} new per 30 days, ${l.unansweredLast20 ?? "n/a"} of the newest 20 unanswered (${l.takenAt}).`
          : `${name}: no profile snapshot yet. Turn on tracking or refresh from the web app.`,
        { ...overview, url: `${baseUrl}/businesses` },
      );
    }),
  );

  server.registerTool(
    "list_reviews",
    {
      title: "List reviews",
      description:
        "Stored Google reviews for a business, newest first, with star rating, date and whether the owner replied. Page with nextCursor. Read-only.",
      inputSchema: {
        businessId: z.string(),
        unansweredOnly: z.boolean().default(false),
        limit: z.number().int().min(1).max(100).default(20),
        cursor: z.string().max(200).optional().describe("nextCursor from the previous page."),
      },
      annotations: { readOnlyHint: true },
    },
    guard(async (args: { businessId: string; unansweredOnly: boolean; limit: number; cursor?: string }) => {
      const page = await listReviews(deps.db, ws, asBusinessId(args.businessId), {
        limit: args.limit,
        cursor: args.cursor,
        unansweredOnly: args.unansweredOnly,
      });
      return ok(
        page.reviews.length
          ? page.reviews
              .map((r) => `${r.publishedAt.slice(0, 10)} ${r.rating}* ${r.ownerAnswered ? "answered" : "UNANSWERED"} ${r.text?.slice(0, 80) ?? ""}`)
              .join("\n")
          : "No reviews stored.",
        { ...page },
      );
    }),
  );

  // ---- catalog writes: businesses and trackers --------------------------------
  // Same code path as POST /api/businesses and POST /api/trackers (catalog.ts and
  // the shared zod schemas), so a record made here is identical to one made in
  // the web app. Only difference: retried calls return the existing record.

  server.registerTool(
    "list_businesses",
    {
      title: "List businesses",
      description:
        "List the businesses (locations) in this workspace, newest first, including ones with no tracker yet. Use the id with create_tracker or get_gbp_profile.",
      inputSchema: {},
      annotations: { readOnlyHint: true },
    },
    guard(async () => {
      const rows = (await listBusinesses(deps.db, ws)).map(businessView);
      return ok(
        rows.length ? rows.map((b) => `${b.businessId}: ${b.name}${b.address ? ` (${b.address})` : ""}`).join("\n") : "No businesses yet. Add one with create_business.",
        { businesses: rows },
      );
    }),
  );

  server.registerTool(
    "create_business",
    {
      title: "Create business",
      description:
        "Add a business (location) to track. Needs the name plus one of: a Google place ID (starts with ChIJ), a Google Maps link that contains one, or a street address. Coordinates are filled in automatically, exactly as in the web app: from the place ID via Google Business data (a few tenths of a cent per lookup), else by geocoding the address. If a business with the same place ID (or, without one, the same name and address) already exists, it is returned with created=false instead of adding a duplicate.",
      inputSchema: {
        name: z.string().describe("Business name as shown on Google."),
        placeId: z.string().optional().describe("Google place ID, e.g. ChIJ..."),
        mapsUrl: z
          .string()
          .max(2000)
          .optional()
          .describe("A Google Maps / Business Profile link containing the place ID (query_place_id=, place_id:, or a ChIJ... id) and/or cid=. Short links (maps.app.goo.gl) are not followed."),
        address: z
          .string()
          .optional()
          .describe("Street address with city and state; geocoded when there is no place ID or Google has no location for it. For a service-area business with a hidden address, give the town or ZIP it serves (e.g. \"Fuquay-Varina, NC 27526\") together with its placeId and businessType service_area."),
        lat: z.number().optional().describe("Only if you already know the exact coordinates; otherwise leave blank."),
        lng: z.number().optional(),
        domain: z.string().optional().describe("Website domain."),
        category: z.string().optional().describe("Primary Google category."),
        cid: z.string().optional().describe("Google CID, if known."),
        businessType: z.enum(BUSINESS_TYPES).optional().describe("storefront (default) or service_area."),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    guard(async (args: {
      name: string;
      placeId?: string;
      mapsUrl?: string;
      address?: string;
      lat?: number;
      lng?: number;
      domain?: string;
      category?: string;
      cid?: string;
      businessType?: (typeof BUSINESS_TYPES)[number];
    }) => {
      const { mapsUrl, ...rest } = args;
      const link = mapsUrl ? parsePlaceLink(mapsUrl) : null;
      if (link && !link.placeId && !link.cid) {
        throw new AppError("VALIDATION_ERROR", "That link has no Google place ID or CID in it. Pass placeId or address instead (short maps.app.goo.gl links are not followed).");
      }
      if (link?.placeId && rest.placeId && link.placeId !== rest.placeId.trim()) {
        throw new AppError("VALIDATION_ERROR", "placeId and the place ID in mapsUrl differ. Send one of them.");
      }
      const input = businessInputSchema.parse({ ...rest, placeId: rest.placeId ?? link?.placeId, cid: rest.cid ?? link?.cid });
      const { business, created } = await addBusinessOnce(deps, ws, input, deps.geocode ?? nominatimGeocoder, () => findDuplicateBusinesses(deps.db, ws, input));
      if (!created) {
        return ok(`Business already exists: ${business.id} ${business.name}. Not created again.`, { created: false, business: businessView(business) });
      }
      return ok(`Created business ${business.id}: ${business.name} at ${business.lat.toFixed(5)}, ${business.lng.toFixed(5)}.`, {
        created: true,
        business: businessView(business),
      });
    }),
  );

  server.registerTool(
    "create_tracker",
    {
      title: "Create tracker",
      description:
        "Add a keyword to track for a business (a rank-grid tracker). Only businessId and keyword are required; everything else defaults exactly like the web app: 7x7 grid, 5 km radius, centered on the business, zoom 15, Google Maps, standard queue, mobile, language en, depth 20, no schedule, skip open water. Creating a tracker spends nothing; scans are started separately with run_scan. If this business already has an active tracker with the same keyword (case-insensitive), that tracker is returned with created=false and its settings are left as they are.",
      inputSchema: {
        ...trackerInputSchema.shape,
        businessId: z.string().min(1).describe("Business id from list_businesses or create_business."),
        keyword: z.string().trim().min(1).max(120).describe("Search keyword, e.g. \"coffee shop\"."),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    guard(async (args: Record<string, unknown>) => {
      // Re-parse with the full API schema so its cross-field rules (radius cap) apply too.
      const input = trackerInputSchema.parse(args);
      const business = await getBusiness(deps.db, ws, asBusinessId(input.businessId));
      assertNotDemo(business);
      const { tracker, created } = await createTrackerOnce(deps.db, ws, input, deps.now?.() ?? new Date());
      if (!created) {
        return ok(`Tracker already exists: ${tracker.id} ${business.name} / "${tracker.keyword}". Not created again.`, {
          created: false,
          tracker: trackerView(tracker, baseUrl),
        });
      }
      const view = trackerView(tracker, baseUrl);
      return ok(`Created tracker ${tracker.id}: ${business.name} / "${tracker.keyword}" (${view.grid}, ${view.radius.value} ${view.radius.unit}, ${tracker.queueMode} queue). Use quote_scan, then run_scan.`, {
        created: true,
        tracker: view,
      });
    }),
  );

  server.registerTool(
    "pause_tracker",
    {
      title: "Pause tracker",
      description:
        "Pause a tracker's automatic monthly scans (sets its schedule to none, the same as choosing \"No schedule\" in the web app). Its history is kept and it can still be scanned on demand with run_scan. Undo with resume_tracker. Pausing an already paused tracker changes nothing.",
      inputSchema: { trackerId: z.string().describe("Tracker id from list_trackers.") },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    guard(async (args: { trackerId: string }) => {
      const id = asTrackerId(args.trackerId);
      const current = await getTracker(deps.db, ws, id);
      const tracker =
        current.scheduleFrequency === "none"
          ? current
          : await updateTracker(deps.db, ws, id, { schedule: { frequency: "none", day: current.scheduleDay } }, deps.now?.() ?? new Date());
      return ok(`Tracker ${tracker.id} ("${tracker.keyword}") is paused: no automatic scans.`, { changed: tracker !== current, tracker: trackerView(tracker, baseUrl) });
    }),
  );

  server.registerTool(
    "resume_tracker",
    {
      title: "Resume tracker",
      description:
        "Turn a tracker's automatic monthly scan back on (the web app's \"Monthly\" schedule). Each scheduled scan spends on your DataForSEO account like run_scan. day is the day of the month (1-28) and defaults to the tracker's saved day. A tracker that is already on that monthly schedule is left as it is.",
      inputSchema: {
        trackerId: z.string().describe("Tracker id from list_trackers."),
        day: z.number().int().min(1).max(28).optional().describe("Day of the month to scan on; defaults to the tracker's saved day (1 unless changed)."),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    guard(async (args: { trackerId: string; day?: number }) => {
      const id = asTrackerId(args.trackerId);
      const current = await getTracker(deps.db, ws, id);
      const day = args.day ?? current.scheduleDay;
      const unchanged = current.scheduleFrequency === "monthly" && current.scheduleDay === day;
      const tracker = unchanged ? current : await updateTracker(deps.db, ws, id, { schedule: { frequency: "monthly", day } }, deps.now?.() ?? new Date());
      return ok(`Tracker ${tracker.id} ("${tracker.keyword}") scans monthly on day ${tracker.scheduleDay}; next run ${tracker.nextRunAt}.`, {
        changed: !unchanged,
        tracker: trackerView(tracker, baseUrl),
      });
    }),
  );

  return server;
}

/** Handles one stateless MCP request; a fresh server and transport per request. */
export async function handleMcpRequest(request: Request, ctx: Ctx): Promise<Response> {
  const server = buildMcpServer(ctx);
  const transport = new WebStandardStreamableHTTPServerTransport({ enableJsonResponse: true });
  await server.connect(transport);
  try {
    return await transport.handleRequest(request);
  } finally {
    // Response is fully buffered in JSON mode, so the server can be released.
    void server.close();
  }
}
