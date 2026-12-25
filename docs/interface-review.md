# Interface review, December 2026

**Verdict: the app is solid, but on a phone it hid important things and stayed quiet when something failed.** The top five below are fixed on this branch.

1. **Printed reports lost the heatmap colours.** Client report, Print / save as PDF. With the browser's usual settings, every pin and legend dot printed white. The heatmap is the point of the report. *Fixed.*
2. **A failed scan start made duplicate grids.** New grid, "Save & run scan". Three tries left three grids, each with its own monthly scan. With real data, each could cost money every month. *Fixed.*
3. **A failed address search said nothing.** Businesses, "Find". The button did nothing you could see, so adding a business looked broken. *Fixed.*
4. **Business buttons were cut off.** Businesses, on a phone. "Profile & reviews", "New grid" and "Remove" ran off the right edge, hiding the next step. *Fixed.*
5. **Tapping a pin seemed to do nothing.** Heatmap, on a phone. The rankings opened below the screen, and pins were small and tightly packed. *Fixed.*

## How this was checked

The app ran locally with made-up data at 390px and desktop width, in light and dark. Failures were forced in the browser. Map tiles and real address lookups were blocked, so maps had a plain grey background.

Not checked: a real phone, real map tiles or address lookups, live data, hosted sign-in and billing, screen reader software, and Safari or Firefox.

## Other problems seen in the app

Ranked by how much they get in the way. All are fixed unless marked.

| Where | What happened | Now |
|---|---|---|
| Grid page | If the scan list failed to load, it said "No completed scan yet. Run a scan", which could prompt a needless paid scan | Says it could not load, with "Try again" |
| Report link | The expiry date ended at the start of the chosen day (UTC) | Lasts to the end of that day, your time |
| Report page | A server error was shown as an expired link | Only a missing link says so |
| Report page | Browser tab said "OpenLocalSEO" | Shows the client and your brand |
| Printed report | Map was off-centre; dark mode printed pale grey text | Centred on page one, always dark on white |
| Phone menu | Businesses, Usage and Settings were off-screen | All six pages show |
| Alerts, on a phone | "View" and "Mark read" were off-screen | Each alert stacks, with its buttons |
| Dashboard, on a phone | Long names stretched cards past the screen | Names shorten |
| Grid page, on a phone | Tabs ran off-screen | Tabs wrap |
| Next scan date | A scan due on the 1st showed as the evening before | Shows the 1st |
| Radius | Entered in miles, shown in km | Shows the unit you entered |
| Copy report link | No sign that it worked | Says "Copied", or how to copy by hand |
| Several pages | Failed loads showed nothing or a spinner | Error with "Try again" |
| Accent colour | A bad value showed the raw name `primaryColor` | Browser asks for a colour like #0f766e |
| Forms | Most fields had no label for screen readers | All fields labelled |
| Heatmap | Pins could not be used from the keyboard | Arrow keys move, Enter opens |
| Throughout | Low-contrast text and controls 16 to 38px tall on phones | Contrast fixed; main controls 44px on phones |
| Usage | Raw endpoint paths such as `v3/serp/google/maps/task_post` | **Not changed**, see below |
| Heatmap pins | Still about 30px on a 7x7 grid, smaller on bigger grids | **Limit**: 44px pins would overlap |

## Found by reading the code

These were not reproduced in the old version.

- Editing an address after picking a match kept the old map location. *Fixed.*
- "Tap a point" in Compare did nothing on a tap. *Fixed.*
- Revoking a report link or API key had no confirmation. *Fixed.*
- "Saved" stayed on screen after further edits. *Fixed.*
- Removing a business could fail silently. *Fixed.*
- Sign out and the workspace switcher were hidden on phones in hosted mode. *Fixed, but not tested in hosted mode.*

## What works well

- The cost estimate updates as you change the grid and shows before you run.
- Scan progress, and the reasons for skipped points, are clear.
- Comparing two scans gives a readable summary and change grid.

## Suggestions (opinion)

1 to 3 are not built. 4 and 5 were built afterwards.

1. **Use plain names for ATRP, ARP and SoLV in client reports.** "Average rank" and "Top 3 share" need no explaining. Best value of these.
2. **Name Usage entries by job,** such as "Maps scan" or "Reviews refresh", instead of endpoint paths.
3. **Draw service areas on the map.** Importing a boundary needs a GeoJSON file, which few people have.
4. **Put the grid's map above its settings on a phone,** so the effect of each change is visible.
   **Built.** The map also stays in view while you scroll the settings. Computers keep the old layout.
5. **Offer demo data as a button.** It needed a terminal command.
   **Built.** An empty workspace shows "Load demo data". It is marked as made up everywhere, reports included, and "Remove demo data" deletes only what it added.
