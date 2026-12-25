import { describe, expect, it } from "vitest";
import { buildGrid } from "@/shared/grid";
import { PIN_MAX, PIN_MIN, neighbourPin, pinSize } from "./pins";

const pins = buildGrid({ centerLat: 35.78, centerLng: -78.64, size: 5, radiusKm: 8 }).map((p) => ({ id: `${p.row},${p.col}`, lat: p.lat, lng: p.lng }));

describe("neighbourPin", () => {
  it("moves one pin in each direction, north up", () => {
    expect(neighbourPin(pins, "2,2", "ArrowRight")).toBe("2,3");
    expect(neighbourPin(pins, "2,2", "ArrowLeft")).toBe("2,1");
    expect(neighbourPin(pins, "2,2", "ArrowUp")).toBe("1,2");
    expect(neighbourPin(pins, "2,2", "ArrowDown")).toBe("3,2");
  });
  it("stops at the edges and ignores other keys", () => {
    expect(neighbourPin(pins, "0,0", "ArrowUp")).toBeNull();
    expect(neighbourPin(pins, "0,0", "ArrowLeft")).toBeNull();
    expect(neighbourPin(pins, "4,4", "ArrowDown")).toBeNull();
    expect(neighbourPin(pins, "4,4", "ArrowRight")).toBeNull();
    expect(neighbourPin(pins, "2,2", "a")).toBeNull();
    expect(neighbourPin(pins, "missing", "ArrowUp")).toBeNull();
  });
});

describe("pinSize", () => {
  it("uses full-size pins when there is room and never drops below the minimum", () => {
    expect(pinSize(900, 49)).toBe(PIN_MAX);
    expect(pinSize(330, 49)).toBe(PIN_MAX);
    expect(pinSize(330, 169)).toBe(PIN_MIN);
  });
  it("shrinks as the grid gets denser", () => {
    expect(pinSize(330, 121)).toBeLessThan(pinSize(330, 81));
  });
});
