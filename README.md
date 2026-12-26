# OpenLocalSEO

An open-source **local SEO map-grid rank tracker**: see where a business shows up in Google Maps, point by point across its service area, the way Local Falcon or Local Dominator do, on infrastructure you control.

**Self-hosted, bring your own key.** There is no hosted service to sign up for: you deploy your own copy to your Cloudflare account, put your own DataForSEO key in, and DataForSEO bills you directly at its list prices. The app has no accounts, credits or markup of its own.

![Heatmap](docs/screenshots/heatmap.png)

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/evankrob/openlocalseo)

One click copies this repo into your GitHub, creates the database, storage and queues in your Cloudflare account, and deploys it. It starts on mock data and locked; see [After a one-click deploy](#after-a-one-click-deploy) to open it up.

- **Grid builder**: business + keyword, 3x3 to 13x13 grid, radius in miles or km, fixed zoom, live cost estimate.
- **Scans** through DataForSEO's Google Maps and Local Finder endpoints. The Standard queue is the default (cheapest); Priority and Live are options.
- **Heatmap** on OpenStreetMap + Leaflet (no Google Maps API). Click any pin to see who ranks there.
- **Metrics**: ARP, ATRP, SoLV. **Competitor view** scored from the same SERPs, at no extra cost. **Competitor overlay**: pick one competitor (default top 5 by top-3 appearances, pin up to 10 more, hide any), see their rank heatmap on the same scale, or a green/red/grey client-vs-competitor view with head-to-head W/L; hover or tap a point for the top businesses there.
- **History**: scan list, ATRP/SoLV trend charts, side-by-side comparison of two scans.
- **Monthly scheduled scans** via Cron.
- **White-label client reports**: revocable public links with your logo, colour and footer; print to PDF.
- **Rank-drop alerts**: each finished scan is compared with the previous one; a meaningful drop raises an alert in the app, over MCP, and optionally to a Slack-compatible webhook.
- **Scan webhook**: a signed (HMAC-SHA256) `scan.completed` JSON event to your endpoint whenever a scan finishes, with retries and a delivery log. See [Scan webhook](#scan-webhook).
- **Google Business Profile tracking** (opt-in): rating, review count, review velocity, new reviews with owner-reply status and profile health, snapshotted monthly or on demand. See [Profile & review tracking](#profile--review-tracking).
- **MCP server** (`run_scan`, `list_scans`, `get_scan`, `list_trackers`, `list_alerts`, `get_gbp_profile`, `list_reviews`, plus `list_businesses`, `create_business`, `create_tracker`, `pause_tracker`, `resume_tracker`) for AI assistants.
- **Bring your own key**: you pay DataForSEO directly. The cost DataForSEO reports for every call is recorded (Usage page), and every scan is checked against an approved cost ceiling before it starts.

> **Safe by default.** Out of the box the app uses a **mock DataForSEO provider** with realistic fixtures: no API key, no network calls, no cost. Real scanning is an explicit opt-in (`DATAFORSEO_MODE=live`).

| | |
|---|---|
| ![Dashboard](docs/screenshots/dashboard.png) | ![Builder](docs/screenshots/grid-builder.png) |
| ![Trends](docs/screenshots/trends.png) | ![Client report](docs/screenshots/client-report.png) |

## Quick start (local, mock data)

Requires **Node 22+** (Wrangler's requirement).

```bash
npm install
cp .env.example .env          # defaults: mock data, local_noauth
npm run db:reset:local        # create the local D1 database, apply migrations, load demo data
npm run dev                   # http://localhost:5173
```

The seed loads a **fictional** business ("Maple & Ember Coffee Roasters") with four months of history, branding for a fictional agency, and a public report link:
`http://localhost:5173/r/olrep_demo_maple_ember_fictional`

Without a terminal, an empty workspace offers the same businesses and scans through **Load demo data** on the dashboard and on Businesses (owners and admins only). Everything it adds is marked "Demo data", in client reports too, and is read-only: it cannot be edited, scanned or scheduled, so it never costs anything. **Remove demo data** deletes only those rows, plus any report links made from them. The button goes away once you have a business of your own.

Demo data loaded by a version before this button is not marked, so the app treats it as real. `npm run db:reset:local` clears the whole local database and loads the marked set.

(The demo's map backdrop is a real city because it needs real coordinates; the business and every competitor are invented.)

Try it: **New grid scan** -> pick the business, type a keyword -> *Save & run scan*. With mock data a Standard scan finishes in about 15 seconds. Everything runs on local Wrangler/Miniflare state in `.wrangler/`. Nothing is deployed and no Cloudflare resources are created.

Other commands:

| | |
|---|---|
| `npm test` | Unit and integration tests (Vitest, real SQL against the real migrations) |
| `npm run typecheck` | `tsc --noEmit` |
| `npm run build` | Production build (`vite build` + typecheck) |
| `npm run db:migrate:local` | Apply migrations to the local D1 database |
| `npm run db:seed:local` | (Re)generate and load the demo data (replaces only the demo rows) |

Trigger the monthly-schedule Cron locally while `npm run dev` is running:

```bash
curl -X POST "http://localhost:5173/cdn-cgi/local/explorer/api/local/scheduled?worker=openlocalseo" \
  -H 'content-type: application/json' -d '{"cron":"15 6 * * *"}'
```

## How scans work

```
UI / MCP / Cron  ->  createScan  ->  D1 (scan + points)  ->  Queue "post"
Queue "post":     one task_post per 100 points (Standard/Priority), or fan out live searches
Queue "collect":  task_get for up to 25 points, re-queues itself while tasks are pending
last point done:  metrics, alerts, webhook, scan = completed
```

- Every grid point is one SERP. DataForSEO bills at `task_post` time; collecting results is free.
- Every step is idempotent (queue messages can be delivered twice). A partial unique index allows only one active scan per tracker. A daily Cron also stops scans stuck in an active state.
- If some points fail the scan still completes: metrics cover the points that finished and the history shows a note.
- Raw SERP JSON is archived to R2 (one object per collect job); normalized results live in D1 for the heatmap and competitor view.
- The **source** (Maps or Local Finder) and **zoom** are fixed per tracker and snapshotted onto each scan, so history stays comparable (see *Accuracy* below).

### Metrics

| | Definition |
|---|---|
| **ARP** | average rank over the points where the business was found (top 20) |
| **ATRP** | average rank over all points, not-found counted as 21 |
| **SoLV** | share of points where the business ranks in the top 3 |

### Skipped grid points

A grid point that cannot hold a customer is skipped: greyed out on the heatmap with a small label (`skipped: water`, `skipped: outside area`, `skipped: user`), never searched, never charged, and left out of ATRP, ARP, SoLV and the top-3 share. Each metric card says "x of y points scanned". A scanned point with no result in the top 20 still counts as 21.

- **Water.** A point is skipped only when it is *on* water (ocean, sounds, bays, lakes, reservoirs) and more than 750 m from the nearest shore (`SHORE_TOLERANCE_M`), so a beach, pier or causeway is always scanned. The data is Natural Earth 10m ocean and lakes (public domain), simplified and bundled into the Worker by `npm run build:water` (about 0.74 MB gzipped as binary, 0.81 MB as the bundled module; lazily imported). Rivers are centre lines in that dataset, so narrow rivers are never skipped. Natural Earth is drawn for 1:10,000,000 maps, which is why the tolerance is generous. Turn it off per tracker with "Skip points on open water".
- **Outside the service area.** A business is a *storefront* (default: never skipped for being out of area) or a *service-area business*. A service-area business lists the cities, ZIPs or counties it serves; points more than 0.5 mi (805 m) outside them are skipped, but only when every listed area has a boundary. **The app ships no boundaries and Google Business Profile data (as returned by DataForSEO) has none**, so names without a boundary show "Not applied: no boundary data" and skip nothing. You can attach a GeoJSON boundary to each area (for example a US Census TIGER/Line ZCTA, place or county export) on the business page or via `PUT /api/businesses/:id/service-area`.
- **Your own choices.** Click any point on the new-grid map or the tracker's "Grid points" tab to scan it anyway or skip it. These per-cell overrides, and an optional drawn exclusion circle (off by default), apply to future scans; every scan stores the final status of each point, so history never changes. Changing the grid's size, radius or centre clears the per-cell choices.
- **Cost.** The quote, the per-scan ceiling and `quote_scan` MCP tool count only the points that will be scanned (`quote.points`); `POST /api/skip-preview` and `GET /api/trackers/:id/skip-plan` show the plan and quote before anything runs.
- **Repeat requests.** `POST /api/trackers/:id/scans` refuses a second scan while one is running. Once that scan has finished, the same request starts a new, paid one. If your script may send a request twice, also send `lastSeenScanId`: the tracker's newest scan ID, or `null` if it has none. A request that names an older scan is refused, so a repeat cannot pay again.

### Cost (DataForSEO list prices per SERP, depth <= 100)

| | Standard | Priority | Live |
|---|---|---|---|
| price per point | $0.0006 | $0.0012 | $0.002 |
| 7x7 (49 pts) | $0.0294 | $0.0588 | $0.098 |
| 13x13 (169 pts) | $0.1014 | $0.2028 | $0.338 |

Prices are per point actually scanned: skipped points (above) are not charged.

These are upper-bound estimates; the real cost of each call is read from DataForSEO's response and stored in `api_calls` (Usage page). Re-check [DataForSEO pricing](https://dataforseo.com/pricing) before budgeting.

## Configuration

See [`.env.example`](.env.example) for every variable.

**Auth modes** (`AUTH_MODE`)

- `local_noauth`: local development only. The Worker refuses any non-loopback hostname in this mode, so a deployed copy left on the default is not open to the internet.
- `cloudflare_access` (default when unset): validates Cloudflare Access JWTs (`TEAM_DOMAIN`, `POLICY_AUD`). Everyone behind the Access app shares one workspace; the first person is owner. Optional `ADMIN_EMAILS` (comma-separated) makes those people admins of that workspace when they sign in (also in `local_noauth`); it never downgrades the owner.
- Any other value (including the retired `hosted`) means `cloudflare_access`.

**Billing.** None in the app: every DataForSEO call uses your own `DATAFORSEO_API_KEY` and DataForSEO bills your account. The Usage page shows the cost DataForSEO reported per call, and a scan or profile refresh is refused if its estimate is above the `maxCostUsd` you approved. (Earlier versions had a hosted mode with email/password accounts and prepaid credits; it was removed. Its database tables are left in place and unused, so upgrading needs no migration.)

## Self-hosting on Cloudflare

This repo never deploys or creates resources on its own: you run your own copy in your own Cloudflare account, either with the button or by hand. Check current Cloudflare plan limits for Queues; jobs are chunked to stay under per-invocation subrequest limits.

### One-click deploy

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/evankrob/openlocalseo)

The button copies this repo into a new GitHub repo of yours and connects it to [Workers Builds](https://developers.cloudflare.com/workers/ci-cd/builds/), so every push to it redeploys. On the setup page you name the Worker and its resources; Cloudflare then creates the D1 database, R2 bucket and the two queues, builds the app (`npm run build`), applies the database migrations and deploys (`npm run deploy`).

The setup page also asks for:
- `DATAFORSEO_API_KEY` (secret): base64 of `login:password` from [DataForSEO](https://app.dataforseo.com/api-access). No key yet? Enter `none`; it is only read in live mode.
- `DATAFORSEO_MODE`: `mock` (default, free simulated results) or `live` (real calls, billed to your key).
- `AUTH_MODE`: leave it on `local_noauth` for now (see below).

#### After a one-click deploy

The new copy starts **locked**: `local_noauth` only answers on `localhost`, so every page says "for local development only" instead of being open to the internet. To open it to your team:

1. **Put Cloudflare Access in front of it.** Dashboard -> **Workers & Pages** -> your Worker -> **Settings** -> **Domains & Routes** -> `workers.dev` -> turn on Cloudflare Access, and choose who may sign in (or add a custom domain and protect it with an Access application).
2. **Note two values** in Zero Trust: the Access application's **Application Audience (AUD) tag** (Access -> Applications -> your app), and your **team domain** (`https://<team>.cloudflareaccess.com`, under Zero Trust settings).
3. **Edit `wrangler.jsonc` in your new repo** (top-level `"vars"`, not `env.production`), then commit. Workers Builds redeploys on the push:
   ```jsonc
   "vars": {
     "AUTH_MODE": "cloudflare_access",
     "DATAFORSEO_MODE": "mock",            // "live" once your key is in
     "TEAM_DOMAIN": "https://<team>.cloudflareaccess.com",
     "POLICY_AUD": "<application AUD tag>"
   }
   ```
   Set these in the file, not in the dashboard: each build deploys the file's `vars` and replaces dashboard edits.
4. Open the `workers.dev` URL, sign in through Access. The first person in becomes the workspace owner.

To change the DataForSEO key later: Worker -> **Settings** -> **Variables and Secrets**, or `npx wrangler secret put DATAFORSEO_API_KEY`.

### Manual deploy (wrangler)

Keep the top level of `wrangler.jsonc` for local dev and put your deployed settings in an `env.production` block (copy the one in this repo's `wrangler.jsonc` and swap in your own ids and Access values).

```bash
npx wrangler login
# If your login can see more than one Cloudflare account, pick one for every command below:
export CLOUDFLARE_ACCOUNT_ID=<your account id>

# 1. Create resources, then put the D1 database_id into env.production in wrangler.jsonc
npx wrangler d1 create openlocalseo
npx wrangler r2 bucket create openlocalseo
npx wrangler queues create openlocalseo-scans
npx wrangler queues create openlocalseo-scans-dlq

# 2. Protect the app with Cloudflare Access (Zero Trust -> Access -> Applications),
#    then set in env.production "vars":
#      "AUTH_MODE": "cloudflare_access",
#      "TEAM_DOMAIN": "https://<your-team>.cloudflareaccess.com",
#      "POLICY_AUD": "<application AUD tag>"

# 3. Go live with DataForSEO (optional; stay on mock until you are ready)
#      "DATAFORSEO_MODE": "live"
npx wrangler secret put DATAFORSEO_API_KEY --env production   # base64 of login:password

# 4. Build for production, migrate, deploy
CLOUDFLARE_ENV=production npm run build
grep -E '"(AUTH_MODE|DATAFORSEO_MODE|database_id)"' dist/openlocalseo/wrangler.json   # check before uploading
npx wrangler d1 migrations apply DB --remote --env production
npx wrangler deploy        # no --env here: it deploys the build in dist/
```

**Why the environment goes on the build, not the deploy.** The Cloudflare Vite plugin writes the final Worker config to `dist/openlocalseo/wrangler.json` at build time, and `wrangler deploy` uploads that file. `wrangler deploy --env production` does not switch it. A plain `npm run build` bakes in the top-level local settings (`local_noauth`, mock data, the placeholder D1 id), and deploying that build would ship them. Always build with `CLOUDFLARE_ENV=production` and check the grep output shows your Access mode and real database id.

The app is not meant to be indexed: `public/robots.txt` disallows everything, `public/_headers` adds `X-Robots-Tag: noindex, nofollow` to static asset responses, and `index.html` carries a `noindex,nofollow` robots meta tag.

The Cron (`15 6 * * *`) starts due monthly scans and Google Business Profile snapshots. MCP clients must reach `/mcp` with a bearer API key, so exclude `/mcp` from the Access policy (API keys authenticate it) or use an Access service token.

## MCP

Create an API key under **Settings -> API keys & MCP**, then:

```bash
claude mcp add --transport http openlocalseo http://localhost:5173/mcp \
  --header "Authorization: Bearer olseo_..."
```

| Tool | |
|---|---|
| `list_trackers` | saved grids with their latest result |
| `run_scan` | starts a scan; **requires `maxCostUsd`**, the amount the user approved, and refuses if the estimate is higher. A tracker scanned in the last 24 hours is refused too, so a repeated call never pays twice; to scan it again on purpose, pass its newest scan as `lastSeenScanId` |
| `list_scans` | recent scans with ARP / ATRP / SoLV |
| `get_scan` | status, metrics, a rank grid (rows north to south) and top competitors |
| `list_alerts` | rank-drop, rating-drop and negative-review alerts with before/after metrics, unread first |
| `get_gbp_profile` | latest Google Business Profile snapshot of a business (rating, reviews, velocity, unanswered, health) and its history; read-only |
| `list_reviews` | stored Google reviews of a business, newest first, optionally unanswered only; read-only |
| `list_businesses` | businesses in the workspace (including ones with no tracker yet); read-only |
| `create_business` | adds a business from its name plus a place ID, a Google Maps link containing one, or an address; coordinates are filled in like the web app (place ID lookup via DataForSEO, else geocoding). A retry with the same place ID (or same name + address) returns the existing business (`created: false`), also when two calls arrive at once: the second waits for the first, so one lookup is paid for |
| `create_tracker` | adds a keyword grid for a business with the web app's defaults (7x7, 5 km, zoom 15, Maps, standard queue, mobile, `en`, depth 20, no schedule, skip water); spends nothing. Same business + same keyword (case-insensitive) returns the existing tracker (`created: false`) |
| `pause_tracker` / `resume_tracker` | turns a tracker's monthly schedule off / back on (`day` 1-28, default the saved day). A paused tracker can still be scanned with `run_scan` |

## Competitor overlay

On a scan (app only, not yet the public report) the **Competitor overlay** card maps one competitor at a time from the stored per-point results, so nothing is rescanned and nothing is billed.

- **Which competitors:** the top 5 other businesses by how many points they rank top 3 (ties by average rank, not found = 21). Pin up to 10 more and hide any; the choices are saved per tracker and apply to every scan of it. Your own listing, listings that look like it (same phone and a near-identical name) and listings with your website are left out.
- **Matching:** by Google place ID, else CID. Results with neither are never merged by name (each stays a one-point result and cannot be pinned). Two different listings with a near-identical name **and** the same phone are flagged "possible duplicate", never merged. Phone numbers come from the Maps / Local Finder items and are stored on `scan_results`; scans made before this feature have none, so they show no duplicate flags.
- **Views:** competitor rank (same colours as your heatmap) or you vs competitor (green ▲ you rank higher, red ▼ they do, grey = tie, – neither in the top 20). Hover or tap a point for the top 5 there.
- **Metrics:** ATRP, SoLV (the top-3 share), points found, ARP and your head-to-head wins/losses/ties.
- **Kept data:** `scan_results` keeps every business at every point (rank, place ID, CID, name, rating, category, address, phone) for 400 days (`RETENTION_SCAN_RESULTS_DAYS`), then the overlay shows "expired"; the grid and your metrics stay forever. MCP `get_scan` returns the same metrics as `overlay`.

## Alerts

When a scan completes, it is compared with the tracker's previous completed scan, **only if both used the same grid size, radius, zoom, search type and keyword** (so editing a tracker never causes a false alarm). One `rank_drop` alert is raised if any of these hold (defaults, editable per workspace under **Settings -> Rank-drop alerts**):

- ATRP is worse by 2.0 or more;
- SoLV is down by 15 percentage points or more;
- found points are down by 25% of the total points or more;
- the business was in the top 3 at the center point and no longer is (odd grid sizes only).

It is `critical` when ATRP is worse by 5 or SoLV is down by 30 points, otherwise `warning`. A scan that completes with more than half of its points failed raises a separate `data_problem` alert instead (its metrics are not a reliable rank signal). Alerts are unique per scan and kind, so queue redelivery cannot duplicate them, and a failure while evaluating them is logged and never fails the scan. Alerts can be switched off per workspace.

Alerts show up under **Alerts** (with an unread count in the sidebar and on the dashboard) and via `GET /api/alerts`, `POST /api/alerts/:id/read`, `POST /api/alerts/read-all`, `GET/PUT /api/alert-settings`.

**Webhook (optional, off by default).** Set a Slack-compatible incoming webhook URL (https only) in the same settings card; each new alert sends one `POST {"text": "..."}` with a 5 second timeout. It is sent once, never retried, and a failure never affects the scan. Only workspace admins can see or change the URL.

## Scan webhook

A signed JSON `POST` to your own endpoint whenever a scan **completes**, so a finished scan can start something else (for example a monthly client-report flow). It fires for manual, scheduled (monthly Cron) and MCP scans; a **failed scan never fires**. It is separate from the Slack-style alert webhook above, which stays unsigned text.

**Setup.** Settings -> **Scan webhook** (admins only): enter the endpoint URL (https on a public host), paste a signing secret of 16+ characters or click **Generate** (a generated secret is shown once; afterwards only its last 4 characters are shown, e.g. `••••3f9a`), tick **Webhook on**, save. **Send test event** posts one signed event with sample data (never a real scan) to the *saved* URL right away; it works before the hook is switched on, and is disabled while the form has unsaved changes. The same card lists the last 10 deliveries with their status, attempts and last HTTP answer. API: `GET`/`PUT /api/webhook-settings` (`{ enabled, url, secret | generateSecret }`), `POST /api/webhook-settings/test`. In `local_noauth` mode (itself loopback only) a receiver on this machine (`localhost`, `127.x.x.x`, `[::1]`, http or https) is also accepted, for trying it against a local server; any other destination still needs https on a public host. These are checks on the URL's name only (lower-cased, trailing dot removed; `localhost`, `*.local`, `*.localhost`, `*.internal`, `*.lan` and bare IP addresses are refused); DNS is not resolved, and in production Workers' `global_fetch_strictly_public` keeps requests off private addresses.

The secret is stored in D1 (it has to be: it signs every request), is never returned by the API after it is set and is never logged; neither is the URL.

**Request.**

```
POST <your url>
Content-Type: application/json
User-Agent: OpenLocalSEO-Webhook/1
X-OpenLocalSEO-Event: scan.completed
X-OpenLocalSEO-Delivery: evt_6d6f9f4e2a404d6198c224ad8d0497c9
X-OpenLocalSEO-Timestamp: 1796848400
X-OpenLocalSEO-Signature: v1=82fc61a0...  (64 hex chars)
```

```json
{
  "id": "evt_6d6f9f4e2a404d6198c224ad8d0497c9",
  "event": "scan.completed",
  "timestamp": "2026-12-09T20:32:46.196Z",
  "test": false,
  "data": {
    "scan": {
      "id": "9b653d79-4889-4347-9e2d-85b020f212c2",
      "trackerId": "c24df21c-85ec-4e82-ab0f-dddc497d89f9",
      "trigger": "manual",
      "status": "completed",
      "createdAt": "2026-12-09T20:32:29.903Z",
      "completedAt": "2026-12-09T20:32:46.186Z",
      "url": "https://seo.example.com/scans/9b653d79-4889-4347-9e2d-85b020f212c2",
      "metrics": { "arp": 6.96, "atrp": 6.96, "solv": 34.69, "foundPoints": 49, "top3Points": 17, "scannedPoints": 49, "failedPoints": 0, "skippedPoints": 0 }
    },
    "business": { "id": "26c8566f-…", "name": "Maple & Ember Coffee Roasters", "placeId": "ChIJdemoMapleEmber0001", "cid": null, "address": "101 Fictional Ave, Fictionville, NC 27999" },
    "keyword": "espresso near me",
    "grid": { "size": 7, "radiusKm": 6.437376, "zoom": 15, "searchType": "maps", "queue": "standard", "device": "mobile", "languageCode": "en", "center": { "lat": 35.7796, "lng": -78.6382 } }
  }
}
```

`trigger` is `manual`, `schedule` or `mcp`. Metrics are as in [How scans work](#how-scans-work) (`arp`/`atrp` can be `null` when nothing was found; `scannedPoints` excludes skipped points). `scan.url` links to the scan in the app, using the address the settings were last saved from; it is `null` if unknown. Test events have `"test": true` and sample data, so ignore them in production flows.

**Verifying the signature.** The signature is `v1=` + 64 lowercase hex characters: HMAC-SHA256 of `"<timestamp>.<raw request body>"` keyed with your secret, where `<timestamp>` is the `X-OpenLocalSEO-Timestamp` header exactly as sent. Check the header formats first, check the HMAC against the **raw** body (before JSON parsing) in constant time, and reject timestamps more than 5 minutes from your clock to stop replays. Only the timestamp and the body are signed, so take the event id from the verified body, not from a header. Node:

```js
import { createHmac, timingSafeEqual } from "node:crypto";

/** The parsed event when the request is authentic and fresh; null for a forged, stale, malformed or non-JSON request. `rawBody` is the body as a string. */
export function verifyOpenLocalSeo(secret, headers, rawBody, toleranceSeconds = 300) {
  const timestamp = String(headers["x-openlocalseo-timestamp"] ?? "");
  const signature = String(headers["x-openlocalseo-signature"] ?? "");
  if (!/^[0-9]{1,12}$/.test(timestamp) || !/^v1=[0-9a-f]{64}$/.test(signature)) return null;
  if (Math.abs(Date.now() / 1000 - Number(timestamp)) > toleranceSeconds) return null;
  const expected = createHmac("sha256", secret).update(`${timestamp}.${rawBody}`).digest(); // 32 bytes
  if (!timingSafeEqual(Buffer.from(signature.slice(3), "hex"), expected)) return null;
  try {
    return JSON.parse(rawBody); // authenticated: dedupe on event.id
  } catch {
    return null;
  }
}

// Express: app.post("/hooks/olseo", express.raw({ type: "application/json" }), (req, res) => {
//   const event = verifyOpenLocalSeo(process.env.OLSEO_WEBHOOK_SECRET, req.headers, req.body.toString("utf8"));
//   if (!event) return res.sendStatus(401);
//   if (alreadyProcessed(event.id)) return res.sendStatus(200); // retries resend the same id
//   ... res.sendStatus(200);
// });
```

**Delivery and retries.** Each completed scan creates exactly one event (one row per scan and event, created only by the step that finishes the scan, so queue redelivery cannot duplicate it). Delivery runs as its own queue job, so a slow or broken receiver never delays or fails the scan. Any 2xx answer is success; anything else (including a redirect, a network error or the 5 second timeout) is retried after **30 s, 2 min, 10 min and 30 min**, 5 attempts in all, then the event is marked `failed`. Every attempt resends the **same body and event id** with a fresh timestamp and signature. Each attempt is claimed in the database before it is sent, so two copies of the same queue message never both send it. Delivery is still at-least-once (a receiver that answers after our timeout, or a crash after the request left, leads to a retry of an event you may already have), so **dedupe on the `id` of the verified body** (`X-OpenLocalSEO-Delivery` carries the same value for logging, but it is not signed). The daily Cron is the safety net: it creates the event for any scan that completed (after the hook was switched on, within the last 7 days) but has none, for example because the Worker stopped right after the scan finished; and it re-queues events that have been `pending` for over an hour because their queue message was lost (a queue outage, a crash). Such events are sent late rather than lost. The delivery log shows fixed error texts only (`Webhook answered HTTP 503`, `Timed out after 5s`, `Network error: could not reach the webhook URL`, ...), never a raw error message. If the webhook is switched off while an event is waiting, the event is marked failed instead of sent. There is no `scan.failed` event yet.

## Profile & review tracking

Open a business (**Businesses -> Profile & reviews**) to track its Google Business Profile over time. It needs the business's Google place ID. Each snapshot records the rating, review count and star distribution, claimed status, categories, photo count, phone and website, plus the newest 20 reviews (star rating, text up to 2000 characters, date, reviewer's display name and whether the owner replied; reviewer profile links and images are never stored). From the stored snapshots it derives **new reviews since the last snapshot**, their average rating, **review velocity** (reviews per 30 days) and the **unanswered count among the newest 20**. The first snapshot is a baseline: it raises no alerts.

Tracking is **off by default**, because it spends money. Turn on **Track monthly** to snapshot on the 1st of every month from the daily Cron (enabling it spends nothing right away; use **Refresh now** for the baseline), or refresh on demand. A refresh shows its quote on the button and is refused if the estimate is higher. One refresh runs at a time per business.

**Cost.** One snapshot is a Business Profile call (about $0.0054) plus a reviews task (about $0.00075 per 10 reviews; $0.0015 at depth 20): **about $0.007 per business per month**. Both calls are recorded in the usage log. A failed reviews post is never retried, since it may already have been billed.

**Alerts.** Two more alert kinds, using the same Alerts page, MCP tool and webhook as rank drops: `rating_drop` (rating down by 0.2 or more since the previous completed snapshot; critical at 0.5) and `negative_review` (a review of 2 stars or fewer that is new in this snapshot). One alert per snapshot and kind, and they follow the workspace's alerts on/off switch.

API: `PATCH /api/businesses/:id` (`{"gbpTracking": true}`), `GET /api/businesses/:id/gbp` (latest snapshot, change, history series, quote), `POST /api/businesses/:id/gbp/refresh` (202 with the quote; optional `maxCostUsd`), `GET /api/businesses/:id/reviews?limit&cursor&unanswered=1`.

## Operations: rate limits, retention, failed jobs

**Rate limits.** Over a limit the API answers `429` with `{"error":{"code":"RATE_LIMITED","retryAfterSeconds":N}}` and a `Retry-After` header.

| Rule | Default | Counted per | Variable |
|---|---|---|---|
| `GET /api/public/reports/*` | 60 / minute | client IP (`cf-connecting-ip`) | `RATE_LIMIT_PUBLIC_REPORT_PER_MIN` |
| starting a scan (`POST /api/trackers/:id/scans`, `POST /api/scans/:id/retry`, MCP `run_scan`) and `POST /api/businesses/:id/gbp/refresh` | 30 / hour | workspace | `RATE_LIMIT_SCANS_PER_HOUR` |
| any request authenticated with an API key (`/api`, `/mcp`) | 600 / minute | API key | `RATE_LIMIT_API_KEY_PER_MIN` |

A value of `0` turns a rule off. Scheduled scans are not limited.

Two backends sit behind one interface (`src/worker/ratelimit/`). The per-minute rules (`RL_PUBLIC`, `RL_API_KEY`) use the **Workers Rate Limiting binding** when `wrangler.jsonc` declares it (`ratelimits`); the limit and period then come from wrangler.jsonc and the two per-minute variables above are ignored. (`RL_AUTH` in wrangler.jsonc is no longer used.) Everything else (the hourly rule), and the per-minute rules when the binding is absent (local dev, tests), use a **D1 fixed-window counter** (`rate_limits` table, one upsert per check). The counter is exact but costs a D1 write per request; if the limiter itself errors, the request is let through and the error is logged.

**Retention.** The daily Cron prunes after the schedules run, in bounded batches (5000 rows per statement, at most 20 per step; a backlog drains over the next days). It logs a `retention.tick` summary.

| Data | Kept for | Variable |
|---|---|---|
| `scan_results` (per-point competitor lists) and the raw R2 archive of the scan | 400 days | `RETENTION_SCAN_RESULTS_DAYS` |
| `api_calls` (the Usage page's call log and monthly spend) | 180 days | `RETENTION_API_CALLS_DAYS` |
| `rate_limits` rows | 1 day | `RETENTION_RATE_LIMIT_ROWS` |

`0` keeps that data forever. **Scans and scan points (the rank grid and every metric), GBP snapshots and reviews are never pruned.** A scan whose competitor rows are gone keeps its heat map and metrics; its competitor table and per-point lists show "Competitor detail expired after N days", in the app and in public reports.

**Failed jobs.** Transient errors (DataForSEO 5xx or timeout, D1 busy) retry with exponential backoff (10s, 20s, 40s ... capped at 5 minutes, up to 5 retries). Permanent errors (validation, not found, bad DataForSEO key) fail the scan at once instead of burning retries. A job that exhausts its retries goes to `openlocalseo-scans-dlq`, which the same Worker consumes: the scan (or Google profile snapshot) is marked `failed` ("Processing failed after retries"), its unfinished points are failed, and one `job_failed` alert is raised (Alerts page, MCP, webhook). Redelivery changes nothing. A billed DataForSEO task is never posted again.

Admins see failed scans and snapshots of the last 30 days, with error and cost, under **Settings -> Failed jobs** (`GET /api/ops/failed-jobs`). **Retry** (`POST /api/scans/:id/retry`, failed scans only) starts a new scan for the same tracker with a fresh quote; `maxCostUsd` is optional as for any scan.

## Testing

- `npm run check`: typecheck, lint and the unit/API tests (vitest, SQLite with the real migrations). CI runs it, plus `npx vite build`.
- `npm run test:e2e`: Playwright smoke tests (`tests/e2e/`). They start their own `vite dev` server on port 5199 with the mock DataForSEO provider and `local_noauth`, so no network or secrets are needed. `demo.spec.ts` needs an empty workspace, so a second server on port 5198 runs with its own throwaway database (`.wrangler/e2e-demo`, deleted at the start of each run). First time: `npx playwright install chromium`. The others add uniquely named records to your local D1 state and leave the rest alone. `E2E_SERVER_LOGS=1` shows the server output.
- Structural tests in `tests/` guard the code itself: route ordering and auth guards (`routes.test.ts`), raw SQL allow-list (`raw-sql.test.ts`), `fetch` allow-list (`no-fetch.test.ts`), spend authorization (`spend.test.ts`).

TODO (needs a funded DataForSEO key): a manually triggered contract test that runs one real 3x3 scan and checks the response shapes against the recorded fixtures. Deliberately not added; nothing in CI or the test suites spends real money.

## Mocked vs real

| Mocked by default | Real |
|---|---|
| DataForSEO (`src/worker/dataforseo/mock.ts`) behind the `DataForSeoProvider` interface | Everything else: D1, Queues, Cron, R2 (local emulation), auth, usage log, MCP |

The live client (`http.ts`) is complete but has **never been run against the real API** in this repository's tests; its tests use recorded-shape fixtures with a stubbed `fetch`. Do a small first scan (3x3) and check the Usage page before relying on it.

## Accuracy notes

- Coordinate-based SERPs simulate a searcher at each point. They can differ from a real phone because of personalization and history. Zoom changes results, so it is fixed per tracker.
- Maps, Local Finder and the 3-pack can rank differently. Reports state which source was used.
- Standard-queue turnaround is minutes; use Priority or Live for on-demand scans.

## Architecture

```
src/shared/     grid math, metrics, pricing, rank tiers, zod schemas (used by worker + UI)
src/worker/     Hono API, queue consumer, cron, MCP, D1 (Drizzle), auth, usage log, DataForSEO
src/client/     React SPA (Vite, Tailwind, TanStack Query, Leaflet, Recharts)
migrations/     D1 SQL (generated by drizzle-kit from src/worker/db/schema.ts)
tests/          integration tests on in-memory SQLite with the real migrations
scripts/seed.ts loads src/worker/demo into the local database
```

## Credits and license

OpenLocalSEO is MIT-licensed. It is based on **[open-seo](https://github.com/every-app/open-seo)** by Ben Senescu (MIT, Copyright (c) 2026 Ben Senescu), and keeps its copyright notice in [LICENSE](LICENSE). What it reuses or adapts from open-seo:

- the Cloudflare Worker setup (wrangler config, Vite plugin, D1/R2/Queues layout);
- the DataForSEO client: authenticated transport with retry rules, response-envelope status ladder, and per-call cost metadata (`src/worker/dataforseo/envelope.ts`, `http.ts`);
- bring-your-own-key cost tracking: cost per call recorded (`src/shared/pricing.ts`, `src/worker/billing/`);
- the auth modes (`local_noauth`, `cloudflare_access`) and workspaces;
- the MCP server pattern (stateless Streamable HTTP, per-workspace tools, explicit cost approval);
- the UI theme tokens and component style.

open-seo's general SEO tools (keyword research, backlinks, site audits) are not included. This project is independent and not affiliated with open-seo or DataForSEO. Map data (c) OpenStreetMap contributors.
