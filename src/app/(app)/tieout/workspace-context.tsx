"use client";

import { createContext, useCallback, useContext, useMemo, useState } from "react";

import { cn } from "@/lib/utils";

import type { GridFilter } from "./model";

/**
 * Shared state of the tie-out workspace: which rows the side-by-side view shows,
 * and which row a citation has just pointed at. It lets the proof strip, the
 * waterfall and the alerts jump to the rows behind a number.
 */
interface TieoutWorkspace {
  filter: GridFilter;
  setFilter: (filter: GridFilter) => void;
  /** Row to bring into view: a grid row key, "line:<id>" or "txn:<id>". */
  focus: { key: string; at: number } | null;
  /** Filter the side-by-side view and scroll to it. */
  show: (filter: GridFilter) => void;
  /** Show every row and bring one into view. */
  focusRow: (key: string) => void;
}

const Ctx = createContext<TieoutWorkspace | null>(null);

export const LINES_ANCHOR = "lines";

export function scrollToId(id: string) {
  if (typeof document === "undefined") return;
  document.getElementById(id)?.scrollIntoView({ behavior: "smooth", block: "start" });
}

export function TieoutWorkspaceProvider({ children }: { children: React.ReactNode }) {
  const [filter, setFilter] = useState<GridFilter>("all");
  const [focus, setFocus] = useState<{ key: string; at: number } | null>(null);

  const show = useCallback((next: GridFilter) => {
    setFilter(next);
    setFocus(null);
    scrollToId(LINES_ANCHOR);
  }, []);

  const focusRow = useCallback((key: string) => {
    setFilter("all");
    setFocus({ key, at: Date.now() });
  }, []);

  const value = useMemo(() => ({ filter, setFilter, focus, show, focusRow }), [filter, focus, show, focusRow]);
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export function useTieoutWorkspace(): TieoutWorkspace {
  const ctx = useContext(Ctx);
  if (!ctx) throw new Error("useTieoutWorkspace must be used inside TieoutWorkspaceProvider");
  return ctx;
}

/** Null outside the tie-out workspace (for example the alert list on the overview). */
export function useOptionalTieoutWorkspace(): TieoutWorkspace | null {
  return useContext(Ctx);
}

/**
 * A source citation: "Statement line 14", "QBO row TD-2051". Inside the
 * workspace it jumps to the cited row. Elsewhere it is plain text.
 */
export function CiteChip({ label, rowKey, className }: { label: string; rowKey?: string | null; className?: string }) {
  const ws = useOptionalTieoutWorkspace();
  const base = "num inline-flex items-center rounded border border-border bg-muted/60 px-1.5 py-0.5 text-[11px] leading-none text-muted-foreground";
  if (!ws || !rowKey) return <span className={cn(base, className)}>{label}</span>;
  return (
    <button
      type="button"
      onClick={() => ws.focusRow(rowKey)}
      title="Show this row in the side-by-side view"
      className={cn(
        base,
        "cursor-pointer transition-colors hover:border-input hover:bg-muted hover:text-foreground focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none",
        className,
      )}
    >
      {label}
    </button>
  );
}

/** Scrolls to a section of the page. Used by server-rendered links that need no state. */
export function JumpLink({ to, className, children }: { to: string; className?: string; children: React.ReactNode }) {
  return (
    <button
      type="button"
      onClick={() => scrollToId(to)}
      className={cn("cursor-pointer underline decoration-dotted underline-offset-2 hover:decoration-solid focus-visible:outline-none focus-visible:ring-3 focus-visible:ring-ring/50", className)}
    >
      {children}
    </button>
  );
}
