import type { CallBilling, DataForSeoProvider } from "./dataforseo/types";
import type { Geocoder } from "./geocode";
// Businesses and trackers (saved grid configurations).
import { and, desc, eq, gte, isNull } from "drizzle-orm";
import { toKm, validateGridInput } from "@/shared/grid";
import { AppError } from "@/shared/errors";
import { asBusinessId, asTrackerId, type BusinessId, type TrackerId, type WorkspaceId } from "@/shared/ids";
import type { BusinessInput, TrackerInput, TrackerPatch } from "@/shared/schemas";
import { EMPTY_OVERRIDES, NO_EXCLUSION, type BusinessType } from "@/shared/skip/plan";
import type { Db } from "./db";
import { businesses, trackers } from "./db/schema";
import { assertNotDemo, assertTrackerNotDemo } from "./demo/guard";
import { newId } from "./lib";
import { lookUpOnce, type LookupDeps } from "./place-lookup";
import { nextMonthlyRun } from "./scans/schedule";

/**
 * An identical "create" this soon after the first is the same one sent twice: a
 * double tap, or a retry after the answer got lost. It gets the first one's row
 * back. A second copy would pay again (for the lookup, or for a second monthly scan).
 */
const REPEAT_WINDOW_MS = 10 * 60_000;
const repeatCutoff = (now: Date) => new Date(now.getTime() - REPEAT_WINDOW_MS).toISOString();

const cleanDomain = (d?: string | null) =>
  d ? d.trim().toLowerCase().replace(/^https?:\/\//, "").replace(/^www\./, "").replace(/\/.*$/, "") || null : null;

export async function listBusinesses(db: Db, workspaceId: WorkspaceId) {
  return db
    .select()
    .from(businesses)
    .where(and(eq(businesses.workspaceId, workspaceId), isNull(businesses.archivedAt)))
    .orderBy(desc(businesses.createdAt));
}

export async function getBusiness(db: Db, workspaceId: WorkspaceId, id: BusinessId) {
  const [row] = await db
    .select()
    .from(businesses)
    .where(and(eq(businesses.id, id), eq(businesses.workspaceId, workspaceId), isNull(businesses.archivedAt)));
  if (!row) throw new AppError("NOT_FOUND", "Business not found");
  return row;
}

const needsLocation = (input: BusinessInput) => input.lat == null || input.lng == null;

/**
 * Fills in what the user did not type: coordinates (and blank name parts) from
 * the Google place ID via DataForSEO, else coordinates from the address.
 */
export async function resolveBusinessInput(
  input: BusinessInput,
  provider: DataForSeoProvider,
  geocode: Geocoder,
  /** Told about the paid place lookup, so its cost is recorded. */
  onBilled?: (billing: CallBilling) => Promise<void>,
): Promise<BusinessInput & { lat: number; lng: number }> {
  if (input.lat != null && input.lng != null) return { ...input, lat: input.lat, lng: input.lng };
  if (!input.placeId && !input.address) {
    throw new AppError("VALIDATION_ERROR", "Add a Google place ID or an address so we can find the business on the map.");
  }
  if (input.placeId && provider.lookupPlace) {
    const found = await provider.lookupPlace(input.placeId);
    await onBilled?.(found.billing);
    const p = found.place;
    // Only trust the lookup when Google answered for the exact place ID typed;
    // a related listing's details would silently track the wrong location.
    if (p?.placeId && p.placeId !== input.placeId) {
      console.warn("business.place-lookup-mismatch", { asked: input.placeId, got: p.placeId });
    } else if (p) {
      return {
        ...input,
        address: input.address ?? p.address,
        category: input.category ?? p.category,
        domain: input.domain ?? p.domain,
        cid: input.cid ?? p.cid,
        lat: p.lat,
        lng: p.lng,
      };
    }
  }
  if (input.address) {
    const geo = await geocode(input.address);
    if (geo) return { ...input, lat: geo.lat, lng: geo.lng };
  }
  throw new AppError(
    "VALIDATION_ERROR",
    input.placeId
      ? "We couldn't confirm that place ID on Google. Check it (it starts with ChIJ), or add the street address instead (for a service-area business with a hidden address, the town or ZIP it serves)."
      : "We couldn't find that address on the map. Try adding the city and state.",
  );
}

type AddBusinessDeps = LookupDeps;
type BusinessRow = typeof businesses.$inferSelect;

const oldestFirst = (a: { createdAt: string; id: string }, b: { createdAt: string; id: string }) =>
  a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id);

/** Adds a business from the form: looks up what was not typed, and records what the lookup cost. */
export async function addBusiness(deps: AddBusinessDeps, workspaceId: WorkspaceId, input: BusinessInput, geocode: Geocoder, now = deps.now?.() ?? new Date()) {
  return (await addBusinessOnce(deps, workspaceId, input, geocode, () => findRepeatedBusinesses(deps.db, workspaceId, input, now))).business;
}

/**
 * The one way a business is added by hand (the form and MCP create_business).
 * `findSame` says which businesses count as this one, oldest first: it is asked
 * before the paid lookup, again once this call is the one that may pay (see
 * `lookUpOnce`), and after the insert, since the same request can arrive twice at once.
 */
export async function addBusinessOnce(
  deps: AddBusinessDeps,
  workspaceId: WorkspaceId,
  input: BusinessInput,
  geocode: Geocoder,
  findSame: () => Promise<BusinessRow[]>,
): Promise<{ business: BusinessRow; created: boolean }> {
  const { db, provider } = deps;
  const [before] = await findSame();
  if (before) return { business: before, created: false };
  const save = async (billed?: (billing: CallBilling) => Promise<void>) => {
    const resolved = await resolveBusinessInput(input, provider, geocode, billed);
    const [meanwhile] = await findSame();
    if (meanwhile) return { business: meanwhile, created: false };
    const business = await createBusiness(db, workspaceId, resolved);
    // Two at once can both get here: the later one steps back.
    const [first] = await findSame();
    if (first && first.id !== business.id) {
      await db.delete(businesses).where(and(eq(businesses.id, business.id), eq(businesses.workspaceId, workspaceId)));
      return { business: first, created: false };
    }
    return { business, created: true };
  };
  if (!input.placeId || !needsLocation(input) || !provider.lookupPlace) return save();
  const findDone = async () => {
    const [business] = await findSame();
    return business && { business, created: false };
  };
  return lookUpOnce(deps, workspaceId, input.placeId, findDone, save);
}

/** Businesses an identical request made moments ago (see REPEAT_WINDOW_MS), oldest first. */
async function findRepeatedBusinesses(db: Db, workspaceId: WorkspaceId, input: BusinessInput, now: Date): Promise<BusinessRow[]> {
  const recent = await db
    .select()
    .from(businesses)
    .where(and(eq(businesses.workspaceId, workspaceId), eq(businesses.name, input.name), isNull(businesses.archivedAt), gte(businesses.createdAt, repeatCutoff(now))));
  return recent.filter(
    (b) =>
      !b.isDemo &&
      b.placeId === (input.placeId ?? null) &&
      // Blank fields were filled in by the lookup the first time.
      (input.address == null || b.address === input.address) &&
      (input.lat == null || b.lat === input.lat) &&
      (input.lng == null || b.lng === input.lng),
  ).sort(oldestFirst);
}

export async function createBusiness(db: Db, workspaceId: WorkspaceId, input: BusinessInput & { lat: number; lng: number }) {
  const id = asBusinessId(newId());
  await db.insert(businesses).values({
    id,
    workspaceId,
    name: input.name,
    placeId: input.placeId ?? null,
    cid: input.cid ?? null,
    domain: cleanDomain(input.domain),
    address: input.address ?? null,
    category: input.category ?? null,
    lat: input.lat,
    lng: input.lng,
    businessType: input.businessType ?? "storefront",
  });
  return getBusiness(db, workspaceId, id);
}

export async function setBusinessType(db: Db, workspaceId: WorkspaceId, id: BusinessId, businessType: BusinessType) {
  assertNotDemo(await getBusiness(db, workspaceId, id));
  await db.update(businesses).set({ businessType }).where(and(eq(businesses.id, id), eq(businesses.workspaceId, workspaceId)));
  return getBusiness(db, workspaceId, id);
}

export async function archiveBusiness(db: Db, workspaceId: WorkspaceId, id: BusinessId) {
  assertNotDemo(await getBusiness(db, workspaceId, id));
  const now = new Date().toISOString();
  await db.update(trackers).set({ archivedAt: now, scheduleFrequency: "none", nextRunAt: null }).where(and(eq(trackers.businessId, id), eq(trackers.workspaceId, workspaceId)));
  await db.update(businesses).set({ archivedAt: now, gbpTracking: false, gbpNextRunAt: null }).where(and(eq(businesses.id, id), eq(businesses.workspaceId, workspaceId)));
}

export async function getTracker(db: Db, workspaceId: WorkspaceId, id: TrackerId) {
  const [row] = await db
    .select()
    .from(trackers)
    .where(and(eq(trackers.id, id), eq(trackers.workspaceId, workspaceId), isNull(trackers.archivedAt)));
  if (!row) throw new AppError("NOT_FOUND", "Tracker not found");
  return row;
}

export async function createTracker(db: Db, workspaceId: WorkspaceId, input: TrackerInput, now = new Date()) {
  const business = await getBusiness(db, workspaceId, asBusinessId(input.businessId));
  assertNotDemo(business);
  const id = asTrackerId(newId());
  const values = {
    workspaceId,
    businessId: business.id,
    keyword: input.keyword,
    centerLat: input.centerLat ?? business.lat,
    centerLng: input.centerLng ?? business.lng,
    gridSize: input.gridSize,
    radiusKm: toKm(input.radius.value, input.radius.unit),
    radiusUnit: input.radius.unit,
    zoom: input.zoom,
    searchType: input.searchType,
    queueMode: input.queueMode,
    device: input.device,
    languageCode: input.languageCode,
    depth: input.depth,
    autoSkipWater: input.autoSkipWater ?? true,
    skipOverrides: input.skipOverrides ?? EMPTY_OVERRIDES,
    skipExclusion: input.exclusion ?? NO_EXCLUSION,
    scheduleFrequency: input.schedule.frequency,
    scheduleDay: input.schedule.day,
    nextRunAt: input.schedule.frequency === "monthly" ? nextMonthlyRun(now, input.schedule.day).toISOString() : null,
  };
  const keys = Object.keys(values) as Array<keyof typeof values>;
  const findSame = async () => (await db
    .select()
    .from(trackers)
    .where(and(eq(trackers.businessId, business.id), eq(trackers.workspaceId, workspaceId), eq(trackers.keyword, input.keyword), isNull(trackers.archivedAt), gte(trackers.createdAt, repeatCutoff(now)))))
    .filter((t) => keys.every((k) => values[k] === undefined || JSON.stringify(t[k]) === JSON.stringify(values[k])));
  const [repeat] = await findSame();
  if (repeat) return repeat;
  await db.insert(trackers).values({ id, ...values });
  // The same request sent twice at once: both got past the check above, so the later one steps back.
  const twins = await findSame();
  const first = twins.sort(oldestFirst)[0];
  if (first && first.id !== id) {
    await db.delete(trackers).where(and(eq(trackers.id, id), eq(trackers.workspaceId, workspaceId)));
    return first;
  }
  return getTracker(db, workspaceId, id);
}

/**
 * Edits apply to future scans only: finished scans keep the settings they ran
 * with. Changing grid, zoom or search type breaks comparability with earlier
 * scans, which the UI warns about.
 */
export async function updateTracker(db: Db, workspaceId: WorkspaceId, id: TrackerId, patch: TrackerPatch, now = new Date()) {
  const current = await getTracker(db, workspaceId, id);
  await assertTrackerNotDemo(db, current);
  const set: Partial<typeof trackers.$inferInsert> = {};
  if (patch.keyword !== undefined) set.keyword = patch.keyword;
  if (patch.centerLat !== undefined) set.centerLat = patch.centerLat;
  if (patch.centerLng !== undefined) set.centerLng = patch.centerLng;
  if (patch.gridSize !== undefined) set.gridSize = patch.gridSize;
  if (patch.radius !== undefined) {
    set.radiusKm = toKm(patch.radius.value, patch.radius.unit);
    set.radiusUnit = patch.radius.unit;
  }
  if (patch.zoom !== undefined) set.zoom = patch.zoom;
  if (patch.searchType !== undefined) set.searchType = patch.searchType;
  if (patch.queueMode !== undefined) set.queueMode = patch.queueMode;
  if (patch.device !== undefined) set.device = patch.device;
  if (patch.languageCode !== undefined) set.languageCode = patch.languageCode;
  if (patch.autoSkipWater !== undefined) set.autoSkipWater = patch.autoSkipWater;
  if (patch.exclusion !== undefined) set.skipExclusion = patch.exclusion;
  if (patch.skipOverrides !== undefined) set.skipOverrides = patch.skipOverrides;
  // Overrides are keyed by grid cell, so they mean nothing once the grid moves or changes shape.
  const gridChanged =
    (set.gridSize !== undefined && set.gridSize !== current.gridSize) ||
    (set.radiusKm !== undefined && set.radiusKm !== current.radiusKm) ||
    (set.centerLat !== undefined && set.centerLat !== current.centerLat) ||
    (set.centerLng !== undefined && set.centerLng !== current.centerLng);
  if (gridChanged && patch.skipOverrides === undefined) set.skipOverrides = EMPTY_OVERRIDES;
  if (patch.schedule) {
    set.scheduleFrequency = patch.schedule.frequency;
    set.scheduleDay = patch.schedule.day;
    set.nextRunAt = patch.schedule.frequency === "monthly" ? nextMonthlyRun(now, patch.schedule.day).toISOString() : null;
  }
  const gridError = validateGridInput({
    centerLat: set.centerLat ?? current.centerLat,
    centerLng: set.centerLng ?? current.centerLng,
    size: set.gridSize ?? current.gridSize,
    radiusKm: set.radiusKm ?? current.radiusKm,
  });
  if (gridError) throw new AppError("VALIDATION_ERROR", gridError);
  if (Object.keys(set).length > 0) {
    await db.update(trackers).set(set).where(and(eq(trackers.id, id), eq(trackers.workspaceId, workspaceId)));
  }
  return getTracker(db, workspaceId, id);
}

export async function archiveTracker(db: Db, workspaceId: WorkspaceId, id: TrackerId) {
  await assertTrackerNotDemo(db, await getTracker(db, workspaceId, id));
  await db
    .update(trackers)
    .set({ archivedAt: new Date().toISOString(), scheduleFrequency: "none", nextRunAt: null })
    .where(and(eq(trackers.id, id), eq(trackers.workspaceId, workspaceId)));
}

const sameText = (a: string | null | undefined, b: string | null | undefined) =>
  (a ?? "").trim().toLowerCase() === (b ?? "").trim().toLowerCase();

/**
 * The active businesses in this workspace that are clearly the same listing as
 * `input`, oldest first: same Google place ID, or (with no place ID given) the same name and
 * address. Used by MCP create_business so a retried call returns the first
 * business instead of adding a second one (and paying for a second lookup).
 */
export async function findDuplicateBusinesses(
  db: Db,
  workspaceId: WorkspaceId,
  input: { name: string; placeId?: string | null; address?: string | null },
) {
  // Demo businesses are made up: one is never the listing asked for.
  const rows = (await listBusinesses(db, workspaceId)).filter((b) => !b.isDemo).sort(oldestFirst);
  if (input.placeId) return rows.filter((b) => b.placeId === input.placeId);
  if (!input.address) return [];
  return rows.filter((b) => sameText(b.name, input.name) && sameText(b.address, input.address));
}

/** For MCP create_tracker: one grid per business and keyword, whatever its settings, also for two calls at once. */
export async function createTrackerOnce(db: Db, workspaceId: WorkspaceId, input: TrackerInput, now = new Date()) {
  const businessId = asBusinessId(input.businessId);
  const existing = await findTrackerByKeyword(db, workspaceId, businessId, input.keyword);
  if (existing) return { tracker: existing, created: false };
  const tracker = await createTracker(db, workspaceId, input, now);
  const first = await findTrackerByKeyword(db, workspaceId, businessId, input.keyword);
  if (first && first.id !== tracker.id) {
    await db.delete(trackers).where(and(eq(trackers.id, tracker.id), eq(trackers.workspaceId, workspaceId)));
    return { tracker: first, created: false };
  }
  return { tracker, created: true };
}

/** An active tracker for this business with the same keyword (trimmed, case-insensitive), oldest first. */
export async function findTrackerByKeyword(db: Db, workspaceId: WorkspaceId, businessId: BusinessId, keyword: string) {
  const rows = await db
    .select()
    .from(trackers)
    .where(and(eq(trackers.workspaceId, workspaceId), eq(trackers.businessId, businessId), isNull(trackers.archivedAt)))
    .orderBy(trackers.createdAt, trackers.id);
  return rows.find((t) => sameText(t.keyword, keyword)) ?? null;
}
