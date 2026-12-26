// History charts. Two measures on different scales, so two charts (never a
// dual axis). One series each, so no legend box: the title names it. A table
// view is one toggle away.
import { useState } from "react";
import { CartesianGrid, Line, LineChart, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import { fmtDate, fmtNum } from "../lib/format";
import { NO_TREND } from "../lib/trends";
import { Button, Card, CardHeader, EmptyState, Table, Td, Th } from "./ui";

export type TrendPoint = { id: string; createdAt: string; atrp: number | null; solv: number | null; arp?: number | null };

/** Drawn at this size for paper, then scaled to its column by CSS (app.css, `.print-chart`). */
const PRINT_SIZE = { width: 340, height: 190 };

function Chart({ title, note, data, field, domain, unit, label, forPrint }: {
  title: string;
  note: string;
  data: TrendPoint[];
  field: "atrp" | "solv";
  domain: [number, number];
  unit: string;
  label: string;
  forPrint?: boolean;
}) {
  const rows = data.filter((d) => d[field] !== null).map((d) => ({ date: fmtDate(d.createdAt), value: d[field] as number }));
  const last = rows[rows.length - 1];
  // On paper sixty full-size dots would run into one thick band.
  const dot = forPrint && rows.length > 15 ? { r: 2, strokeWidth: 0, fill: "var(--series-1)" } : { r: 4, stroke: "var(--card)", strokeWidth: 2, fill: "var(--series-1)" };
  const chart = (
    <LineChart data={rows} margin={{ top: 8, right: 16, bottom: 0, left: -8 }} {...(forPrint ? PRINT_SIZE : {})}>
      <CartesianGrid stroke="var(--grid-line)" strokeDasharray="3 3" vertical={false} />
      <XAxis dataKey="date" tick={{ fontSize: 11, fill: "var(--muted-foreground)" }} tickLine={false} axisLine={false} />
      <YAxis domain={domain} tick={{ fontSize: 11, fill: "var(--muted-foreground)" }} tickLine={false} axisLine={false} width={36} />
      <Tooltip
        formatter={(v) => [`${fmtNum(Number(v))}${unit}`, label]}
        contentStyle={{ background: "var(--card)", border: "1px solid var(--border)", borderRadius: 8, fontSize: 12 }}
      />
      <Line type="monotone" dataKey="value" stroke="var(--series-1)" strokeWidth={2} dot={dot} activeDot={{ r: 5 }} isAnimationActive={false} />
    </LineChart>
  );
  return (
    <div className="p-4">
      <div className="mb-1 flex items-baseline justify-between">
        <h3 className="text-sm font-semibold">{title}</h3>
        {last && <span className="text-sm tabular-nums">{fmtNum(last.value)}{unit}</span>}
      </div>
      <p className="mb-2 text-xs text-muted-foreground">{note}</p>
      {rows.length === 0 ? <p className="py-8 text-center text-sm text-muted-foreground">{NO_TREND}: no completed scan has this number.</p> : (
        <div className={forPrint ? "print-chart" : "h-48"} role="img" aria-label={`${title} over time: ${rows.map((r) => `${r.date} ${fmtNum(r.value)}`).join(", ")}`}>
          {forPrint ? chart : <ResponsiveContainer width="100%" height="100%">{chart}</ResponsiveContainer>}
        </div>
      )}
      {rows.length === 1 && data.length > 1 && <p className="text-xs text-muted-foreground">{NO_TREND}: only one completed scan has this number.</p>}
    </div>
  );
}

/** `note` says what an empty trend is waiting for (see `trendNote`). */
export function TrendCharts({ history, note }: { history: TrendPoint[]; note: string }) {
  const [table, setTable] = useState(false);
  const data = [...history].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  if (data.length === 0) return <Card><CardHeader title="Trend" /><EmptyState title={NO_TREND}>{note}</EmptyState></Card>;
  return (
    <Card className={table ? undefined : "print-break"}>
      <CardHeader
        title="Trend"
        description={data.length < 2 ? `${NO_TREND}. ${note}` : `${data.length} completed scans`}
        actions={<Button variant="outline" size="sm" className="no-print" onClick={() => setTable((t) => !t)}>{table ? "Show charts" : "Show table"}</Button>}
      />
      {table ? (
        <Table>
          <thead><tr><Th>Date</Th><Th className="text-right">ATRP</Th><Th className="text-right">ARP</Th><Th className="text-right">SoLV</Th></tr></thead>
          <tbody>
            {data.map((d) => (
              <tr key={d.id}><Td>{fmtDate(d.createdAt)}</Td><Td className="text-right tabular-nums">{fmtNum(d.atrp)}</Td><Td className="text-right tabular-nums">{fmtNum(d.arp)}</Td><Td className="text-right tabular-nums">{fmtNum(d.solv)}%</Td></tr>
            ))}
          </tbody>
        </Table>
      ) : (
        // The screen charts take their pixel size from the window, and browsers do not run scripts again once
        // the pages are laid out. So paper gets its own pair, which needs no measuring.
        [false, true].map((forPrint) => (
          <div key={String(forPrint)} className={forPrint ? "hidden grid-cols-2 print:grid" : "grid md:grid-cols-2 print:hidden"}>
            <Chart forPrint={forPrint} title="ATRP" note="Average rank across all points. Lower is better." data={data} field="atrp" domain={[1, 21]} unit="" label="ATRP" />
            <Chart forPrint={forPrint} title="SoLV" note="Share of points ranking in the top 3. Higher is better." data={data} field="solv" domain={[0, 100]} unit="%" label="SoLV" />
          </div>
        ))
      )}
    </Card>
  );
}
