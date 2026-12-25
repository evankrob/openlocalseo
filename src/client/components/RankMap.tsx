// OpenStreetMap + Leaflet heatmap: one numbered pin per grid point, colored by
// rank tier. No Google Maps API; tiles are OSM's (attribution is required).
import L from "leaflet";
import "leaflet/dist/leaflet.css";
import { useEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { rankLabel, rankTier } from "@/shared/rank";
import { SKIP_REASON_LABEL, type SkipReason } from "@/shared/skip/plan";
import { cn } from "../lib/cn";
import { focusedPin, PIN_MAX, pinSize, wirePins, type PinControl } from "../lib/pins";

export type MapPoint = {
  id: string;
  lat: number;
  lng: number;
  /** Grid position, for the spoken name of the pin. */
  row?: number;
  col?: number;
  rank: number | null;
  status?: string;
  /** Why a "skipped" point was not scanned. */
  skipReason?: SkipReason | null;
  /** Head-to-head view: replaces the rank colour and label with a symbol (client vs competitor). */
  versus?: "win" | "loss" | "tie" | "neither";
  /** Hover / tap card: a heading and optional lines, rendered as escaped text. */
  card?: { title: string; lines: string[]; list?: Array<{ rank: number; name: string; you: boolean }> };
};

export const VERSUS_SYMBOL = { win: "▲", loss: "▼", tie: "=", neither: "–" } as const;
const VERSUS_TIER = { win: "win", loss: "loss", tie: "even", neither: "even" } as const;
const VERSUS_TITLE = { win: "You rank higher", loss: "Competitor ranks higher", tie: "Tie", neither: "Neither in the top 20" } as const;

const escapeHtml = (text: string) => text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

function cardHtml(card: NonNullable<MapPoint["card"]>) {
  const list = card.list?.length
    ? `<ol class="point-card-list">${card.list.map((r) => `<li${r.you ? ' class="you"' : ""}><b>${r.rank}</b> ${escapeHtml(r.name)}${r.you ? " (you)" : ""}</li>`).join("")}</ol>`
    : "";
  return `<div class="point-card"><strong>${escapeHtml(card.title)}</strong>${card.lines.map((l) => `<div>${escapeHtml(l)}</div>`).join("")}${list}</div>`;
}

export const OSM_TILES = "https://tile.openstreetmap.org/{z}/{x}/{y}.png";
export const OSM_ATTRIBUTION = '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors';

/** Widest map that fits a Letter or A4 page with normal margins. */
const PRINT_WIDTH = 640;
/** Short enough for the title, the four figures and the whole heatmap to share the first page. */
const PRINT_HEIGHT = 420;
/** Room under the grid for the zoom buttons on a narrow map. */
const ZOOM_STRIP = 34;

const SKIP_SHORT: Record<SkipReason, string> = { water: "water", outside_area: "outside area", user: "user" };

/** What a pin says, e.g. "Row 2, column 3: rank 5". */
export function pinLabel(point: MapPoint): string {
  const place = point.row !== undefined && point.col !== undefined ? `Row ${point.row + 1}, column ${point.col + 1}: ` : "";
  if (point.status === "skipped") return `${place}${SKIP_REASON_LABEL[point.skipReason ?? "user"]}`;
  if (point.versus) return place + VERSUS_TITLE[point.versus].toLowerCase();
  if (point.status === "failed") return `${place}search failed`;
  return place + (point.rank ? `rank ${point.rank}` : "not in the top 20");
}

function pinHtml(point: MapPoint, small: boolean, size: number) {
  const dims = small ? ` style="width:${size}px;height:${size}px${size >= 26 ? ";font-size:12px" : ""}"` : "";
  if (point.status === "skipped") {
    const reason = point.skipReason ?? "user";
    const text = SKIP_REASON_LABEL[reason];
    // Skipped points are never hidden: a grey pin, plus a small label unless the grid is dense.
    const label = small ? "" : `<span class="pin-skip-label">skipped:<br>${SKIP_SHORT[reason]}</span>`;
    return `<div class="rank-pin${small ? " small" : ""}" data-tier="skipped"${dims} title="${text} (not scanned, not charged)">&ndash;${label}</div>`;
  }
  if (point.versus) {
    const label = VERSUS_TITLE[point.versus];
    return `<div class="rank-pin${small ? " small" : ""}" data-tier="${VERSUS_TIER[point.versus]}" data-versus="${point.versus}"${dims} title="${label}">${VERSUS_SYMBOL[point.versus]}</div>`;
  }
  const failed = point.status === "failed";
  const tier = failed ? "failed" : rankTier(point.rank);
  const label = failed ? "!" : rankLabel(point.rank);
  const title = failed ? "Search failed" : point.rank ? `Rank ${point.rank}` : "Not in the top 20";
  return `<div class="rank-pin${small ? " small" : ""}" data-tier="${tier}"${dims} title="${title}">${label}</div>`;
}

export function RankMap({
  points,
  business,
  selectedId,
  onSelect,
  className,
  small,
}: {
  points: MapPoint[];
  business?: { lat: number; lng: number; name: string };
  selectedId?: string | null;
  onSelect?: (id: string) => void;
  className?: string;
  small?: boolean;
}) {
  const el = useRef<HTMLDivElement>(null);
  const map = useRef<L.Map | null>(null);
  const layer = useRef<L.LayerGroup | null>(null);
  const fitted = useRef<string>("");
  const refit = useRef<() => void>(() => {});
  const pinEls = useRef(new Map<string, HTMLElement>());
  const [width, setWidth] = useState(0);
  const onSelectRef = useRef(onSelect);
  onSelectRef.current = onSelect;

  useEffect(() => {
    if (!el.current) return;
    const container = el.current;
    // Whole zoom steps can leave the grid at half the width of a phone map: allow in-between steps there.
    const narrow = container.clientWidth < 520;
    const instance = L.map(container, { scrollWheelZoom: false, zoomControl: false, attributionControl: true, zoomSnap: narrow ? 0.25 : 1 });
    L.control.zoom({ position: narrow ? "bottomleft" : "topleft" }).addTo(instance);
    L.tileLayer(OSM_TILES, { maxZoom: 19, attribution: OSM_ATTRIBUTION }).addTo(instance);
    layer.current = L.layerGroup().addTo(instance);
    map.current = instance;
    // A fresh map has no view yet (StrictMode remounts reuse this ref).
    fitted.current = "";
    // The container can settle after the first fit (grids, scrollbars, tabs): re-measure and fit again.
    const observer = new ResizeObserver(() => {
      instance.invalidateSize();
      fitted.current = "";
      setWidth(container.clientWidth);
      refit.current();
    });
    observer.observe(container);
    // A printed page is narrower than a desktop window and wider than a phone. Shrink a wide map to
    // the page and refit it; enlarge a narrow one as it is, so no new map tiles are needed.
    const layout = (w: string, h: string, zoom: string) => {
      container.style.width = w;
      container.style.height = h;
      container.style.zoom = zoom;
      instance.invalidateSize({ animate: false });
      fitted.current = "";
      flushSync(() => setWidth(container.clientWidth));
      refit.current();
    };
    const beforePrint = () => {
      const { clientWidth: w, clientHeight: h } = container;
      if (!w || !h) return;
      if (narrow) {
        // Fix the size first: the page is wide enough to switch on the taller desktop map.
        container.style.width = `${w}px`;
        container.style.height = `${h}px`;
        container.style.zoom = String(Math.min(PRINT_HEIGHT / h, PRINT_WIDTH / w));
        return;
      }
      instance.options.zoomSnap = 0.25;
      layout(`${Math.min(w, PRINT_WIDTH)}px`, `${PRINT_HEIGHT}px`, "");
    };
    const afterPrint = () => {
      instance.options.zoomSnap = narrow ? 0.25 : 1;
      layout("", "", "");
    };
    window.addEventListener("beforeprint", beforePrint);
    window.addEventListener("afterprint", afterPrint);
    return () => {
      window.removeEventListener("beforeprint", beforePrint);
      window.removeEventListener("afterprint", afterPrint);
      observer.disconnect();
      instance.remove();
      map.current = null;
    };
  }, []);

  useEffect(() => {
    const instance = map.current;
    const group = layer.current;
    if (!instance || !group || !el.current) return;
    const focusId = focusedPin(el.current);
    const controls: PinControl[] = [];
    pinEls.current.clear();
    group.clearLayers();
    // On a narrow map (phones) pins sit too close for text labels: use compact pins, label stays in the tooltip.
    const mapWidth = el.current.clientWidth || 1000;
    const compact = !!small || mapWidth < 520;
    const size = compact ? pinSize(mapWidth, points.length) : PIN_MAX;
    for (const point of points) {
      const marker = L.marker([point.lat, point.lng], {
        icon: L.divIcon({ className: "", html: pinHtml(point, compact, size), iconSize: [size, size], iconAnchor: [size / 2, size / 2] }),
        // Leaflet would make every pin a tab stop; wirePins() makes the grid one stop with arrow keys.
        keyboard: false,
      });
      if (point.card) {
        // Hover on desktop, tap (click) everywhere: a tooltip plus a popup that replaces it.
        const html = cardHtml(point.card);
        marker.bindTooltip(html, { direction: "top", offset: [0, -size / 2], className: "point-card-tip" });
        marker.bindPopup(html, { className: "point-card-popup", minWidth: 190, maxWidth: 260, autoPanPadding: [16, 16], offset: [0, -size / 2] });
        marker.on("popupopen", () => marker.closeTooltip());
        marker.on("tooltipopen", () => {
          if (marker.isPopupOpen()) marker.closeTooltip();
        });
      }
      marker.on("click", () => onSelectRef.current?.(point.id));
      marker.addTo(group);
      const pin = marker.getElement();
      if (pin) {
        pinEls.current.set(point.id, pin);
        if (onSelectRef.current || point.card) {
          controls.push({ id: point.id, lat: point.lat, lng: point.lng, el: pin, label: pinLabel(point), activate: () => { marker.openPopup(); onSelectRef.current?.(point.id); } });
        }
      }
    }
    wirePins(controls, focusId, focusId);
    if (business) {
      L.marker([business.lat, business.lng], {
        icon: L.divIcon({ className: "", html: '<div class="business-marker"></div>', iconSize: [14, 14], iconAnchor: [7, 7] }),
        title: business.name,
        interactive: false,
        zIndexOffset: -1000,
      }).addTo(group);
    }
    // Fit once per point set (and again when the container resizes), so selecting a pin does not move the map.
    const key = points.map((p) => p.id).join(",");
    const fit = () => {
      if (key !== fitted.current && points.length) {
        fitted.current = key;
        instance.fitBounds(L.latLngBounds(points.map((p) => [p.lat, p.lng] as [number, number])).pad(0.12), { animate: false, paddingBottomRight: [0, instance.getContainer().clientWidth < 520 ? ZOOM_STRIP : 0] });
      }
    };
    refit.current = fit;
    fit();
  }, [points, business, small, width]);

  // Selection only restyles pins. Redrawing them here could swallow a tap that was already under way.
  useEffect(() => {
    for (const [id, pin] of pinEls.current) {
      pin.firstElementChild?.setAttribute("data-selected", String(id === selectedId));
      if (pin.getAttribute("role") === "button") pin.setAttribute("aria-pressed", String(id === selectedId));
    }
  }, [points, business, small, width, selectedId]);

  return <div ref={el} role="group" aria-label="Rank map, north at the top" className={cn("rank-map h-[360px] sm:h-[520px] w-full overflow-hidden rounded-xl border border-border", className)} />;
}

/** Legend for the client-vs-competitor view: colour plus symbol plus words. */
export function VersusLegend({ className }: { className?: string }) {
  const items: Array<[keyof typeof VERSUS_SYMBOL, string]> = [
    ["win", "You rank higher"],
    ["loss", "Competitor ranks higher"],
    ["tie", "Tie"],
    ["neither", "Neither in top 20"],
  ];
  return (
    <ul className={cn("flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-muted-foreground", className)} aria-label="Head-to-head legend">
      {items.map(([key, label]) => (
        <li key={key} className="flex items-center gap-1.5">
          <span className="rank-pin small !cursor-default" data-tier={VERSUS_TIER[key]} aria-hidden="true">{VERSUS_SYMBOL[key]}</span>
          {label}
        </li>
      ))}
    </ul>
  );
}

export function RankLegend({ className, showSkipped }: { className?: string; showSkipped?: boolean }) {
  const tiers: Array<[string, string]> = [
    ["1", "Rank 1-3"],
    ["2", "4-7"],
    ["3", "8-12"],
    ["4", "13-20"],
    ["none", "Not in top 20"],
  ];
  return (
    <ul className={cn("flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-muted-foreground", className)} aria-label="Rank colour legend">
      {tiers.map(([tier, label]) => (
        <li key={tier} className="flex items-center gap-1.5">
          <span className="legend-swatch" style={{ background: `var(--rank-${tier})` }} />
          {label}
        </li>
      ))}
      {showSkipped && (
        <li className="flex items-center gap-1.5">
          <span className="legend-swatch" style={{ background: "var(--rank-skipped)", border: "2px dashed var(--rank-skipped-line)" }} /> Skipped (not scanned)
        </li>
      )}
      <li className="flex items-center gap-1.5">
        <span className="business-marker !size-2.5 !border-2" /> Your business
      </li>
    </ul>
  );
}
