// Map pins as real controls: sized to the space they have, and usable from the
// keyboard as one tab stop with arrow keys (a 13x13 grid must not be 169 stops).

export const PIN_MAX = 30;
export const PIN_MIN = 22;

/** Pin diameter that fits `count` points across a map `mapPx` wide, leaving a gap between neighbours. */
export function pinSize(mapPx: number, count: number): number {
  const across = Math.max(2, Math.round(Math.sqrt(count)));
  // The grid fills roughly 80% of the map once it is fitted.
  const spacing = (mapPx * 0.8) / (across - 1);
  return Math.round(Math.min(PIN_MAX, Math.max(PIN_MIN, spacing - 4)));
}

type Spot = { id: string; lat: number; lng: number };

/** The pin an arrow key moves to: same row for left/right, the nearest row for up/down. Null at the edge. */
export function neighbourPin(pins: Spot[], id: string, key: string): string | null {
  const from = pins.find((p) => p.id === id);
  if (!from) return null;
  const EPS = 1e-7;
  if (key === "ArrowLeft" || key === "ArrowRight") {
    const sign = key === "ArrowRight" ? 1 : -1;
    const ahead = pins.filter((p) => Math.abs(p.lat - from.lat) < EPS && (p.lng - from.lng) * sign > EPS);
    return ahead.reduce<Spot | null>((best, p) => (!best || Math.abs(p.lng - from.lng) < Math.abs(best.lng - from.lng) ? p : best), null)?.id ?? null;
  }
  if (key === "ArrowUp" || key === "ArrowDown") {
    const sign = key === "ArrowUp" ? 1 : -1;
    const ahead = pins.filter((p) => (p.lat - from.lat) * sign > EPS);
    if (ahead.length === 0) return null;
    const rowGap = Math.min(...ahead.map((p) => Math.abs(p.lat - from.lat)));
    const row = ahead.filter((p) => Math.abs(Math.abs(p.lat - from.lat) - rowGap) < EPS);
    return row.reduce((best, p) => (Math.abs(p.lng - from.lng) < Math.abs(best.lng - from.lng) ? p : best)).id;
  }
  return null;
}

export type PinControl = Spot & { el: HTMLElement; label: string; activate: () => void };

/** Makes the pins one keyboard control. Call again after a redraw; it puts focus back where it was. */
export function wirePins(pins: PinControl[], tabStopId: string | null, focusId: string | null) {
  const byId = new Map(pins.map((p) => [p.id, p]));
  let current = tabStopId && byId.has(tabStopId) ? tabStopId : pins[0]?.id;
  const moveTo = (id: string) => {
    if (current) byId.get(current)?.el.setAttribute("tabindex", "-1");
    current = id;
    byId.get(id)?.el.setAttribute("tabindex", "0");
  };
  for (const pin of pins) {
    pin.el.dataset.pinId = pin.id;
    pin.el.setAttribute("role", "button");
    pin.el.setAttribute("aria-label", pin.label);
    pin.el.setAttribute("tabindex", pin.id === current ? "0" : "-1");
    pin.el.addEventListener("focus", () => moveTo(pin.id));
    pin.el.addEventListener("keydown", (e) => {
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        e.stopPropagation();
        pin.activate();
        return;
      }
      const next = neighbourPin(pins, pin.id, e.key);
      if (!next && !e.key.startsWith("Arrow")) return;
      // Arrow keys move between pins here; without this Leaflet would also pan the map.
      e.preventDefault();
      e.stopPropagation();
      if (next) byId.get(next)?.el.focus({ preventScroll: true });
    });
  }
  if (focusId) byId.get(focusId)?.el.focus({ preventScroll: true });
}

/** The pin that has focus inside `container`, read before a redraw removes it. */
export function focusedPin(container: HTMLElement): string | null {
  const active = document.activeElement;
  return active instanceof HTMLElement && container.contains(active) ? (active.dataset.pinId ?? null) : null;
}
