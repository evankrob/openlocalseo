import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useRef, useState } from "react";
import { Link, useOutletContext } from "react-router-dom";
import { del, get, post } from "../lib/api";
import type { Me } from "../lib/types";
import { DemoBadge, DemoBanner, LoadDemoButton } from "../components/Demo";
import { Button, ButtonLink, Card, CardHeader, EmptyState, ErrorNote, LoadError, Spinner, Field, Input, Select, Table, Td, Th } from "../components/ui";
import { PageHeader } from "./shell";

type Business = { id: string; name: string; businessType: "storefront" | "service_area"; placeId: string | null; domain: string | null; address: string | null; category: string | null; lat: number; lng: number; isDemo: boolean };
type Geo = { display_name: string; lat: string; lon: string };

export function Businesses() {
  const admin = useOutletContext<Me>().workspace.role !== "member";
  const qc = useQueryClient();
  const list = useQuery({ queryKey: ["businesses"], queryFn: () => get<Business[]>("/businesses") });
  const [form, setForm] = useState({ name: "", placeId: "", domain: "", category: "", address: "", lat: "", lng: "" });
  const [businessType, setBusinessType] = useState<"storefront" | "service_area">("storefront");
  const [geo, setGeo] = useState<Geo[]>([]);
  const [geoBusy, setGeoBusy] = useState(false);
  const [advanced, setAdvanced] = useState(false);
  const [needOne, setNeedOne] = useState(false);
  const [geoNote, setGeoNote] = useState<string | null>(null);
  // Coordinates came from a picked address, so they go stale when the address is edited.
  const [picked, setPicked] = useState(false);
  // The address being looked up. An answer for one that has been edited since is dropped.
  const searching = useRef<string | null>(null);
  const set = (k: keyof typeof form) => (e: React.ChangeEvent<HTMLInputElement>) => {
    const { value } = e.target;
    setForm((f) => ({ ...f, [k]: value, ...(k === "address" && picked ? { lat: "", lng: "" } : {}) }));
    if (k === "address") { searching.current = null; setGeoBusy(false); setGeo([]); setPicked(false); setGeoNote(null); }
    if (k === "address" || k === "placeId") setNeedOne(false);
  };

  const latest = useRef(form);
  latest.current = form;
  const create = useMutation({
    mutationFn: (_sent: typeof form) =>
      post<{ id: string }>("/businesses", {
        name: form.name,
        placeId: form.placeId || null,
        domain: form.domain || null,
        category: form.category || null,
        address: form.address || null,
        // Blank = let the server work it out from the place ID or address.
        lat: form.lat.trim() ? Number(form.lat) : null,
        lng: form.lng.trim() ? Number(form.lng) : null,
        businessType,
      }),
    onSuccess: (_, sent) => {
      // Someone may have started typing the next one while this was being added.
      if (latest.current === sent) {
        setForm({ name: "", placeId: "", domain: "", category: "", address: "", lat: "", lng: "" });
        setGeo([]);
        setPicked(false);
        setGeoNote(null);
      }
      qc.invalidateQueries({ queryKey: ["businesses"] });
    },
  });
  const remove = useMutation({ mutationFn: (id: string) => del(`/businesses/${id}`), onSuccess: () => { qc.invalidateQueries(); } });

  // Address lookup uses OpenStreetMap's Nominatim from the browser (no Google
  // APIs). Its usage policy allows light interactive use only.
  async function search() {
    if (!form.address.trim()) { setGeoNote("Type an address first."); return; }
    const { address } = form;
    searching.current = address;
    const outdated = () => searching.current !== address;
    setGeoBusy(true);
    setGeoNote(null);
    setGeo([]);
    try {
      const res = await fetch(`https://nominatim.openstreetmap.org/search?format=json&limit=5&q=${encodeURIComponent(address)}`, { signal: AbortSignal.timeout(15_000) });
      if (!res.ok) throw new Error(`Address search returned ${res.status}`);
      const found = (await res.json()) as Geo[];
      if (outdated()) return;
      setGeo(found);
      if (found.length === 0) setGeoNote("No match for that address. Check the spelling, or add the city and state.");
    } catch {
      if (outdated()) return;
      setGeoNote("Address search is not answering right now. Try again, or press Add business: the address is looked up then too.");
    } finally {
      if (!outdated()) setGeoBusy(false);
    }
  }

  return (
    <>
      <PageHeader title="Businesses" description="The locations whose rankings you track. Add the Google place ID if you have it for exact matching; otherwise the domain, then the name, is used." />
      <DemoBanner />
      <Card>
        <CardHeader title="Add a business" />
        <form
          className="grid grid-cols-1 gap-4 p-5 md:grid-cols-2"
          onSubmit={(e) => { e.preventDefault(); if (!form.placeId.trim() && !form.address.trim()) { setNeedOne(true); return; } setNeedOne(false); if (!create.isPending) create.mutate(form); }}
        >
          <Field label="Business name"><Input required value={form.name} onChange={set("name")} placeholder="Maple & Ember Coffee Roasters" /></Field>
          <Field label="Website domain" hint="Used to recognise the business in results if no place ID."><Input value={form.domain} onChange={set("domain")} placeholder="example.com" /></Field>
          <Field label="Google place ID" hint="Starts with ChIJ. Fills in the map location for you. Give this or an address."><Input value={form.placeId} onChange={set("placeId")} /></Field>
          <Field label="Category (optional)"><Input value={form.category} onChange={set("category")} placeholder="Coffee shop" /></Field>
          <Field label="Business type" hint="Service-area businesses (plumbers, cleaners) can skip grid points outside the areas they serve. Edit later on the business page.">
            <Select value={businessType} onChange={(e) => setBusinessType(e.target.value as typeof businessType)}>
              <option value="storefront">Storefront</option>
              <option value="service_area">Service-area business</option>
            </Select>
          </Field>
          <Field className="md:col-span-2" label="Address" hint="Needed only if you have no place ID. The map location is found automatically when you add the business.">
            <div className="flex gap-2">
              <Input value={form.address} onChange={set("address")} placeholder="101 Main St, Raleigh, NC" onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); search(); } }} />
              <Button type="button" variant="outline" onClick={search} disabled={geoBusy}>{geoBusy ? "Searching" : "Find"}</Button>
            </div>
            <p role="status" className="text-sm text-destructive empty:hidden">{geoNote}</p>
            {geo.length > 0 && (
              <ul className="mt-2 divide-y divide-border rounded-lg border border-border text-sm">
                {geo.map((g) => (
                  <li key={g.display_name}>
                    <button type="button" className="min-h-11 w-full px-3 py-2 text-left hover:bg-accent" onClick={() => { setForm((f) => ({ ...f, address: g.display_name, lat: Number(g.lat).toFixed(6), lng: Number(g.lon).toFixed(6) })); setGeo([]); setPicked(true); }}>
                      {g.display_name}
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </Field>
          <div className="md:col-span-2">
            <button type="button" aria-expanded={advanced} className="min-h-11 text-sm md:min-h-0 text-muted-foreground underline" onClick={() => setAdvanced((a) => !a)}>{advanced ? "Hide advanced" : "Advanced: set exact coordinates"}</button>
          </div>
          {advanced && (
            <>
              <Field label="Latitude (optional)"><Input type="number" step="any" value={form.lat} onChange={set("lat")} /></Field>
              <Field label="Longitude (optional)"><Input type="number" step="any" value={form.lng} onChange={set("lng")} /></Field>
            </>
          )}
          <div className="md:col-span-2 space-y-2">
            {needOne && <p role="alert" className="text-sm text-destructive">Add a Google place ID or an address so we can find the business on the map.</p>}
            <ErrorNote error={create.error} />
            <Button type="submit" disabled={create.isPending}>{create.isPending ? "Finding location..." : "Add business"}</Button>
            {create.data && (
              <p role="status" className="rounded-lg border border-success/40 bg-success/10 px-4 py-3 text-sm">
                <strong>{create.variables.name} added.</strong> Next: <Link className="font-medium underline" to={`/trackers/new?business=${create.data.id}`}>set up a grid scan</Link>.
              </p>
            )}
          </div>
        </form>
      </Card>
      <Card>
        {remove.error && <div className="p-4"><ErrorNote error={remove.error} /></div>}
        {list.isLoading ? <div className="p-5"><Spinner /></div> : !list.data ? (
          <div className="p-4"><LoadError what="your businesses" error={list.error} onRetry={() => list.refetch()} /></div>
        ) : list.data.length === 0 ? (
          <EmptyState title="No businesses yet">Add your first one above. You need its name and either an address or a Google place ID.<LoadDemoButton /></EmptyState>
        ) : (
          <Table stack>
            <thead><tr><Th>Name</Th><Th>Type</Th><Th>Match on</Th><Th>Location</Th><Th /></tr></thead>
            <tbody>
              {list.data.map((b) => (
                <tr key={b.id}>
                  <Td><Link to={`/businesses/${b.id}`} className="font-medium hover:underline">{b.name}</Link>{b.isDemo && <DemoBadge className="ml-2" />}<div className="text-xs text-muted-foreground">{b.address}</div></Td>
                  <Td label="Type" className="text-xs">{b.businessType === "service_area" ? "Service area" : "Storefront"}</Td>
                  <Td label="Match on" className="text-xs">{b.placeId ? "Place ID" : b.domain ? `Domain: ${b.domain}` : "Name"}</Td>
                  <Td label="Location" className="text-xs tabular-nums">{b.lat.toFixed(4)}, {b.lng.toFixed(4)}</Td>
                  <Td><div className="flex flex-wrap gap-2 md:justify-end">
                    <ButtonLink to={`/businesses/${b.id}`} size="sm" variant="outline">{b.isDemo ? "View" : <>Profile &amp; reviews</>}</ButtonLink>
                    {!b.isDemo && <><ButtonLink to={`/trackers/new?business=${b.id}`} size="sm" variant="outline">New grid</ButtonLink>
                    {admin && <Button size="sm" variant="ghost" disabled={remove.isPending} onClick={() => { if (confirm(`Remove ${b.name} and its trackers? Scan history is kept but hidden.`)) remove.mutate(b.id); }}>Remove</Button>}</>}</div>
                  </Td>
                </tr>
              ))}
            </tbody>
          </Table>
        )}
      </Card>
    </>
  );
}
