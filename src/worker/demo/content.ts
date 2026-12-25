// The one definition of the demo data: three fictional businesses. Both the
// "Load demo data" button (./service.ts) and the terminal seed
// (scripts/seed.ts) build their rows from it.
import type { ServiceAreaInput } from "@/shared/schemas";
import { EMPTY_OVERRIDES, type BusinessType, type SkipOverrides } from "@/shared/skip/plan";

export type DemoScan = {
  /** 0-1 strength of the business in the simulated market; grows so the history shows progress. */
  prominence: number;
  overrides: SkipOverrides;
};

export type DemoTracker = {
  keyword: string;
  gridSize: number;
  radius: { value: number; unit: "km" | "mi" };
  /** One scan a month, oldest first; the last is the most recent. */
  scans: DemoScan[];
};

export type DemoBusiness = {
  key: string;
  name: string;
  placeId: string;
  domain: string | null;
  address: string;
  category: string;
  lat: number;
  lng: number;
  businessType: BusinessType;
  serviceAreas: ServiceAreaInput["areas"];
  trackers: DemoTracker[];
};

/** Four scans, the business gaining ground each month. */
const improving = (base: number): DemoScan[] =>
  [0, 1, 2, 3].map((month) => ({ prominence: base + month * 0.09, overrides: EMPTY_OVERRIDES }));

export const DEMO_BUSINESSES: DemoBusiness[] = [
  {
    key: "maple-ember",
    name: "Maple & Ember Coffee Roasters",
    placeId: "ChIJdemoMapleEmber0001",
    domain: "mapleember.example",
    address: "101 Fictional Ave, Fictionville, NC 27999",
    category: "Coffee shop",
    lat: 35.7796,
    lng: -78.6382,
    businessType: "storefront",
    serviceAreas: [],
    trackers: [
      { keyword: "coffee shop", gridSize: 9, radius: { value: 4, unit: "mi" }, scans: improving(0.4) },
      { keyword: "espresso near me", gridSize: 7, radius: { value: 4, unit: "mi" }, scans: improving(0.3) },
    ],
  },
  {
    // Coastal: water points are skipped, near-shore points are not. Nags Head on the Outer Banks has
    // the Atlantic to the east and the sounds to the west. The first scan uses the automatic skips
    // only. In the second, (4,3), a point on the sound, is switched back on, and (5,4), on land, is
    // skipped by hand.
    key: "dune-tide",
    name: "Dune & Tide Linen Rental",
    placeId: "ChIJdemoOuterBanksTowel01",
    domain: "duneandtide.example",
    address: "1 Fictional Beach Rd, Nags Head, NC 27959",
    category: "Linen rental service",
    lat: 35.96,
    lng: -75.62,
    businessType: "storefront",
    serviceAreas: [],
    trackers: [
      {
        keyword: "beach towel rental",
        gridSize: 7,
        radius: { value: 12, unit: "km" },
        scans: [
          { prominence: 0.35, overrides: EMPTY_OVERRIDES },
          { prominence: 0.5, overrides: { include: [{ row: 4, col: 3 }], exclude: [{ row: 5, col: 4 }] } },
        ],
      },
    ],
  },
  {
    // A service-area business with names but no boundary data: nothing is skipped, and the UI says why.
    key: "outer-banks-mobile",
    name: "Outer Banks Mobile Detailing",
    placeId: "ChIJdemoOuterBanksMobile01",
    domain: null,
    address: "Dare County, NC",
    category: "Car detailing service",
    lat: 35.9,
    lng: -75.66,
    businessType: "service_area",
    serviceAreas: [
      { name: "Nags Head", kind: "city" },
      { name: "Kill Devil Hills", kind: "city" },
      { name: "Dare County", kind: "county" },
    ],
    trackers: [],
  },
];
