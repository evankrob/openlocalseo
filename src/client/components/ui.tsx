// Small shadcn-style primitives (cva + tokens), enough for Phase 1.
import { Menu } from "@base-ui/react/menu";
import { cva, type VariantProps } from "class-variance-authority";
import { createContext, useContext, useId } from "react";
import type { ButtonHTMLAttributes, ComponentProps, HTMLAttributes, InputHTMLAttributes, ReactNode, SelectHTMLAttributes, TableHTMLAttributes, TdHTMLAttributes, TextareaHTMLAttributes } from "react";
import { Link, type LinkProps } from "react-router-dom";
import { cn } from "../lib/cn";

export const button = cva(
  "inline-flex items-center justify-center gap-2 whitespace-nowrap rounded-lg text-sm font-medium transition-colors disabled:pointer-events-none disabled:opacity-50 focus-visible:outline-2 focus-visible:outline-ring cursor-pointer",
  {
    variants: {
      variant: {
        default: "bg-primary text-primary-foreground hover:bg-primary/90",
        outline: "border border-input bg-card hover:bg-accent",
        ghost: "hover:bg-accent",
        destructive: "bg-destructive text-card hover:bg-destructive/90",
      },
      // Phones get finger-sized controls; from 768px up the compact sizes apply.
      size: { default: "h-11 px-4 md:h-9", sm: "h-11 px-3 text-xs md:h-8", icon: "h-11 w-11 md:h-9 md:w-9" },
    },
    defaultVariants: { variant: "default", size: "default" },
  },
);

export function Button({ className, variant, size, ...props }: ButtonHTMLAttributes<HTMLButtonElement> & VariantProps<typeof button>) {
  return <button className={cn(button({ variant, size }), className)} {...props} />;
}

/** A link that looks like a button. Use it instead of a Button inside a Link, which is two tab stops for one action. */
export function ButtonLink({ className, variant, size, ...props }: LinkProps & VariantProps<typeof button>) {
  return <Link className={cn(button({ variant, size }), className)} {...props} />;
}

export function Card({ className, ...props }: ComponentProps<"div">) {
  return <div className={cn("rounded-xl border border-border bg-card text-card-foreground shadow-sm", className)} {...props} />;
}
export function CardHeader({ title, description, actions }: { title: ReactNode; description?: ReactNode; actions?: ReactNode }) {
  return (
    <div className="card-header flex flex-wrap items-start justify-between gap-x-4 gap-y-3 border-b border-border px-5 py-4 sm:flex-nowrap">
      <div className="min-w-0">
        <h2 className="text-base font-semibold">{title}</h2>
        {description && <p className="mt-0.5 text-sm text-muted-foreground">{description}</p>}
      </div>
      {actions}
    </div>
  );
}

// 16px text on phones: iOS zooms the page when a smaller field gets focus.
// The focus ring is an outline: Safari draws no box-shadow (Tailwind's ring) on a select.
const field = "h-11 w-full rounded-lg border border-input bg-card px-3 text-base md:h-9 md:text-sm focus-visible:outline-2 focus-visible:outline-ring";

/** Ties a Field's caption and hint to the control inside it. A control with its own id or aria-label opts out. */
const FieldContext = createContext<{ controlId: string; hintId?: string } | null>(null);
function useFieldProps(props: { id?: string; "aria-label"?: string }) {
  const ctx = useContext(FieldContext);
  if (!ctx || props.id || props["aria-label"]) return {};
  return { id: ctx.controlId, "aria-describedby": ctx.hintId };
}

export const Input = ({ className, ...props }: InputHTMLAttributes<HTMLInputElement>) => <input className={cn(field, className)} {...useFieldProps(props)} {...props} />;
export const Select = ({ className, ...props }: SelectHTMLAttributes<HTMLSelectElement>) => <select className={cn(field, className)} {...useFieldProps(props)} {...props} />;
export const Textarea = ({ className, ...props }: TextareaHTMLAttributes<HTMLTextAreaElement>) => (
  <textarea className={cn(field, "h-auto min-h-20 py-2 md:h-auto", className)} {...useFieldProps(props)} {...props} />
);

/**
 * Caption + control + hint. The caption is a real label for the first Input, Select or Textarea inside.
 * `htmlFor` points it at another control; `group` is for a set of checkboxes, which carry their own labels.
 */
export function Field({ label, hint, children, className, htmlFor, group }: { label: ReactNode; hint?: ReactNode; children: ReactNode; className?: string; htmlFor?: string; group?: boolean }) {
  const id = useId();
  const hintId = hint ? `${id}-hint` : undefined;
  return (
    <div className={cn("space-y-1.5", className)} {...(group ? { role: "group", "aria-labelledby": `${id}-label` } : {})}>
      {group ? <div id={`${id}-label`} className="text-sm font-medium">{label}</div> : <label htmlFor={htmlFor ?? id} className="block text-sm font-medium">{label}</label>}
      <FieldContext value={group ? null : { controlId: id, hintId }}>{children}</FieldContext>
      {hint && <div id={hintId} className="text-xs text-muted-foreground">{hint}</div>}
    </div>
  );
}

const badge = cva("inline-flex items-center rounded-full px-2 py-0.5 text-xs font-medium", {
  variants: {
    tone: {
      neutral: "bg-secondary text-secondary-foreground border border-border",
      info: "bg-primary/10 text-primary",
      success: "bg-success/15 text-success",
      warning: "bg-warning/25 text-foreground",
      danger: "bg-destructive/15 text-destructive",
    },
  },
  defaultVariants: { tone: "neutral" },
});
export const Badge = ({ tone, className, ...props }: HTMLAttributes<HTMLSpanElement> & VariantProps<typeof badge>) => (
  <span className={cn(badge({ tone }), className)} {...props} />
);

/** `stack` turns each row into a block on phones, so no column or action is cut off; name the cells with Td's `label`. */
export const Table = ({ className, stack, ...props }: TableHTMLAttributes<HTMLTableElement> & { stack?: boolean }) => (
  <div className="table-scroll overflow-x-auto">
    <table className={cn("w-full text-left text-sm", stack && "stack-table", className)} {...props} />
  </div>
);
export const Th = ({ className, ...props }: HTMLAttributes<HTMLTableCellElement>) => (
  <th className={cn("border-b border-border px-3 py-2 text-xs font-medium uppercase tracking-wide text-muted-foreground", className)} {...props} />
);
export const Td = ({ className, label, ...props }: TdHTMLAttributes<HTMLTableCellElement> & { label?: string }) => (
  <td data-label={label} className={cn("border-b border-border/60 px-3 py-2 align-middle", className)} {...props} />
);

export function Spinner({ className }: { className?: string }) {
  return <span className={cn("inline-block size-4 animate-spin rounded-full border-2 border-current border-t-transparent", className)} role="status" aria-label="Loading" />;
}

export function EmptyState({ title, children }: { title: string; children?: ReactNode }) {
  return (
    <div className="px-6 py-12 text-center">
      <p className="font-medium">{title}</p>
      {children && <div className="mt-1 text-sm text-muted-foreground">{children}</div>}
    </div>
  );
}

export function ErrorNote({ error }: { error: unknown }) {
  if (!error) return null;
  return (
    <p role="alert" className="rounded-lg border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive">
      {error instanceof Error ? error.message : "Something went wrong"}
    </p>
  );
}

/** A failed load: says what is missing, why, and offers another try. */
export function LoadError({ what, error, onRetry }: { what: string; error: unknown; onRetry: () => void }) {
  return (
    <div role="alert" className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-destructive/40 bg-destructive/10 px-4 py-3 text-sm">
      <div>
        <p className="font-medium">Could not load {what}</p>
        {error instanceof Error && <p className="text-destructive">{error.message}</p>}
      </div>
      <Button type="button" variant="outline" size="sm" onClick={onRetry}>Try again</Button>
    </div>
  );
}

export function Stat({ label, value, hint }: { label: string; value: ReactNode; hint?: ReactNode }) {
  return (
    <Card className="px-5 py-4">
      <div className="text-xs font-medium uppercase tracking-wide text-muted-foreground">{label}</div>
      <div className="mt-1 text-2xl font-semibold tabular-nums">{value}</div>
      {hint && <div className="mt-1 text-xs text-muted-foreground">{hint}</div>}
    </Card>
  );
}

// Dropdown menus (Base UI Menu: roving focus, arrow keys, Escape, typeahead). Use with
// <Menu.Root><Menu.Trigger className={button({ variant: "outline" })}>…</Menu.Trigger><MenuContent>…</MenuContent></Menu.Root>.
export const menuItem =
  "flex w-full cursor-default select-none items-center gap-2 rounded-md px-2.5 py-1.5 text-left text-sm outline-none data-highlighted:bg-accent data-disabled:pointer-events-none data-disabled:opacity-50";

export function MenuContent({ children, align = "end" }: { children: ReactNode; align?: "start" | "center" | "end" }) {
  return (
    <Menu.Portal>
      <Menu.Positioner sideOffset={4} align={align} className="z-50 outline-none">
        <Menu.Popup className="min-w-48 rounded-lg border border-border bg-card p-1 text-card-foreground shadow-md outline-none">{children}</Menu.Popup>
      </Menu.Positioner>
    </Menu.Portal>
  );
}
export const MenuSeparator = () => <Menu.Separator className="mx-1 my-1 h-px bg-border" />;
