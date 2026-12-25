import { useQuery, useQueryClient } from "@tanstack/react-query";
import { BarChart3, Bell, Building2, KeyRound, LayoutGrid, LogOut, MapPin, PlusCircle } from "lucide-react";
import type { ReactNode } from "react";
import { Link, NavLink, Navigate, Outlet, useLocation } from "react-router-dom";
import { ApiError, get, post, setWorkspaceId } from "../lib/api";
import { cn } from "../lib/cn";
import type { Me } from "../lib/types";
import { Badge, Button, Spinner } from "../components/ui";
import { useAlerts } from "./Alerts";

export function useMe() {
  return useQuery({
    queryKey: ["me"],
    queryFn: () => get<Me>("/me"),
    retry: (count, error) => !(error instanceof ApiError && [401, 403].includes(error.status)) && count < 2,
  });
}

const NAV = [
  { to: "/", label: "Dashboard", short: "Dashboard", icon: LayoutGrid, end: true },
  { to: "/trackers/new", label: "New grid scan", short: "New grid", icon: PlusCircle },
  { to: "/alerts", label: "Alerts", short: "Alerts", icon: Bell, badge: true },
  { to: "/businesses", label: "Businesses", short: "Businesses", icon: Building2 },
  { to: "/usage", label: "Usage & cost", short: "Usage", icon: BarChart3 },
  { to: "/settings", label: "Settings", short: "Settings", icon: KeyRound },
];

export function Shell() {
  const me = useMe();
  const qc = useQueryClient();
  const location = useLocation();
  // Only polls once the account has loaded (a 401 redirects to login first).
  const alerts = useAlerts(Boolean(me.data));
  const unread = alerts.data?.unreadCount ?? 0;

  if (me.isLoading) return <div className="grid h-full place-items-center"><Spinner className="size-6" /></div>;
  if (me.error instanceof ApiError && me.error.status === 401) return <Navigate to="/login" replace state={{ from: location.pathname }} />;
  if (me.error || !me.data) {
    return (
      <div className="grid h-full place-items-center p-6 text-center">
        <div>
          <p className="font-medium">Could not load your account</p>
          <p className="mt-1 text-sm text-muted-foreground">{me.error instanceof Error ? me.error.message : "Unknown error"}</p>
          <Button type="button" variant="outline" className="mt-4" disabled={me.isFetching} onClick={() => me.refetch()}>Try again</Button>
        </div>
      </div>
    );
  }
  const { config, workspace, workspaces, user } = me.data;
  const switcher = workspaces.length > 1 && (
    <select
      className="h-11 w-full min-w-0 rounded-md border border-input bg-card px-2 text-base md:h-auto md:py-1 md:text-xs"
      value={workspace.id}
      aria-label="Workspace"
      onChange={(e) => { setWorkspaceId(e.target.value); qc.invalidateQueries(); }}
    >
      {workspaces.map((w) => <option key={w.id} value={w.id}>{w.name}</option>)}
    </select>
  );
  const signOut = config.authMode === "hosted" && (
    <button
      type="button"
      className="flex min-h-11 shrink-0 items-center gap-1 whitespace-nowrap text-xs text-muted-foreground hover:text-foreground md:min-h-0"
      onClick={async () => { await post("/auth/logout"); qc.clear(); window.location.assign("/login"); }}
    >
      <LogOut className="size-3" /> Sign out
    </button>
  );

  return (
    <div className="flex h-full flex-col md:flex-row">
      <aside className="no-print flex shrink-0 flex-col border-b border-sidebar-border bg-sidebar md:w-60 md:border-r md:border-b-0">
        <div className="flex items-center justify-between gap-3 px-4 md:px-0">
          <Link to="/" className="flex items-center gap-2 py-3 text-base font-semibold md:p-4">
            <MapPin className="size-5 text-primary" /> OpenLocalSEO
          </Link>
          <div className="flex min-w-0 items-center gap-3 md:hidden">{switcher}{signOut}</div>
        </div>
        {/* Phones show all six pages at once; a sideways-scrolling row hid half of them. */}
        <nav className="grid grid-cols-6 gap-0.5 px-1 pb-1 md:flex md:flex-col md:gap-1 md:px-2 md:pb-0">
          {NAV.map(({ to, label, short, icon: Icon, end, badge }) => (
            <NavLink
              key={to}
              to={to}
              end={end}
              className={({ isActive }) => cn("relative flex min-h-12 flex-col items-center justify-center gap-1 whitespace-nowrap rounded-lg text-[11px] hover:bg-foreground/5 md:min-h-0 md:flex-row md:justify-start md:gap-2 md:px-3 md:py-2 md:text-sm", isActive && "bg-foreground/10 font-medium")}
            >
              <Icon className="size-4" /> <span className="md:hidden">{short}</span><span className="hidden md:inline">{label}</span>
              {badge && unread > 0 && <Badge tone="danger" className="absolute right-0.5 top-0.5 bg-destructive px-1.5 text-card md:static md:ml-auto" aria-label={`${unread} unread`}>{unread}</Badge>}
            </NavLink>
          ))}
        </nav>
        <div className="mt-auto hidden space-y-2 border-t border-sidebar-border p-3 text-xs md:block">
          {switcher || <div className="font-medium">{workspace.name}</div>}
          <div className="truncate text-muted-foreground">{user.email} &middot; {workspace.role}</div>
          {signOut}
        </div>
      </aside>
      <main className="min-w-0 flex-1 overflow-auto">
        {config.dataMode === "mock" && (
          <div className="no-print border-b border-warning/40 bg-warning/20 px-4 py-2 text-sm md:px-6">
            <Badge tone="warning" className="mr-2">Mock data</Badge>
            Results are made up and cost nothing.<span className="hidden md:inline"> The README explains how to switch on real scans.</span>
          </div>
        )}
        <div className="mx-auto max-w-7xl space-y-6 p-4 md:p-8"><Outlet context={me.data} /></div>
      </main>
    </div>
  );
}

export function PageHeader({ title, description, actions }: { title: ReactNode; description?: ReactNode; actions?: ReactNode }) {
  return (
    <div className="flex flex-wrap items-start justify-between gap-3">
      <div className="min-w-0 [overflow-wrap:anywhere]">
        <h1 className="text-xl md:text-2xl font-semibold tracking-tight">{title}</h1>
        {description && <p className="mt-1 text-sm text-muted-foreground">{description}</p>}
      </div>
      {actions && <div className="flex max-w-full items-center gap-2">{actions}</div>}
    </div>
  );
}
