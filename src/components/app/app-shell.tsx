"use client";

import {
  BadgeDollarSign,
  BookOpenCheck,
  Building2,
  CalendarDays,
  ChevronLeft,
  ChevronRight,
  ChevronsUpDown,
  CircleDollarSign,
  ClipboardList,
  FileStack,
  FolderLock,
  GitCompareArrows,
  Globe2,
  History,
  Inbox,
  Landmark,
  LayoutGrid,
  ListChecks,
  LogOut,
  Menu,
  Moon,
  MousePointerClick,
  Music2,
  PenLine,
  Repeat2,
  Search,
  Settings,
  Sparkles,
  Sun,
  Sunrise,
  type LucideIcon,
} from "lucide-react";
import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { useTheme } from "next-themes";
import { useEffect, useMemo, useState, useTransition } from "react";

import { setScopeAction, signOutAction } from "@/app/(app)/actions";
import { Button } from "@/components/ui/button";
import {
  Command,
  CommandDialog,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
  CommandSeparator,
  CommandShortcut,
} from "@/components/ui/command";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { periodLabel } from "@/lib/format";
import { cn } from "@/lib/utils";

import { Pill, type Tone } from "./pill";

interface NavItem {
  href: string;
  label: string;
  icon: LucideIcon;
  /** Key into the counts map for a badge. */
  count?: string;
  tone?: Tone;
}

interface NavGroup {
  label: string;
  items: NavItem[];
  music?: boolean;
}

const NAV: NavGroup[] = [
  {
    label: "Close",
    items: [
      { href: "/", label: "Today", icon: Sunrise, count: "blockers", tone: "bad" },
      { href: "/close", label: "Close Tracker", icon: LayoutGrid },
      { href: "/calendar", label: "Calendar", icon: CalendarDays },
    ],
  },
  {
    label: "Reconcile",
    items: [
      { href: "/vault", label: "Document Vault", icon: FolderLock },
      { href: "/tieout", label: "Tie-Out", icon: GitCompareArrows },
      { href: "/holds", label: "Hold Queue", icon: Inbox, count: "holds", tone: "warn" },
      { href: "/rules", label: "Standing Rules", icon: Repeat2 },
      { href: "/runner", label: "Chrome Runner", icon: MousePointerClick, count: "batches", tone: "ai" },
    ],
  },
  {
    label: "Client",
    items: [
      { href: "/open-items", label: "Open Items", icon: ClipboardList, count: "questions", tone: "warn" },
      { href: "/packages", label: "Monthly Packages", icon: FileStack },
    ],
  },
  {
    label: "Music and Touring",
    music: true,
    items: [
      { href: "/touring/settlements", label: "Show Settlements", icon: Music2 },
      { href: "/touring/withholding", label: "Withholding Tax", icon: Globe2 },
      { href: "/touring/advances", label: "Label Advances", icon: BadgeDollarSign },
      { href: "/touring/intercompany", label: "Intercompany", icon: Building2 },
      { href: "/touring/loans", label: "Loans and Splits", icon: Landmark },
    ],
  },
  {
    label: "Review",
    items: [
      { href: "/adjustments", label: "Proposed Adjustments", icon: PenLine, count: "adjustments", tone: "idle" },
      { href: "/drafts", label: "Drafts and Changes", icon: BookOpenCheck },
      { href: "/audit", label: "Audit Log", icon: History },
    ],
  },
  {
    label: "Setup",
    items: [
      { href: "/clients", label: "Clients and Entities", icon: CircleDollarSign },
      { href: "/settings", label: "Settings", icon: Settings },
    ],
  },
];

export interface ShellProps {
  user: { name: string; email: string; role: string };
  clients: { id: string; name: string; code: string }[];
  scope: { clientId: string | null; period: string };
  /** Months offered in the period switcher, newest first. */
  periods: string[];
  musicEnabled: boolean;
  counts: Record<string, number>;
  demo: boolean;
  /** Top blockers, offered in the command palette. */
  blockers: { id: string; title: string; href: string; severity: "critical" | "warn" | "info" }[];
  children: React.ReactNode;
}

function isActive(pathname: string, href: string) {
  return href === "/" ? pathname === "/" : pathname === href || pathname.startsWith(`${href}/`);
}

function NavList({
  pathname,
  musicEnabled,
  counts,
  onNavigate,
}: {
  pathname: string;
  musicEnabled: boolean;
  counts: Record<string, number>;
  onNavigate?: () => void;
}) {
  return (
    <nav className="scroll-thin flex-1 space-y-5 overflow-y-auto px-3 py-4">
      {NAV.filter((g) => !g.music || musicEnabled).map((group) => (
        <div key={group.label}>
          <div className="mb-1 px-2 text-[10px] font-semibold tracking-wider text-muted-foreground uppercase">
            {group.label}
          </div>
          <ul className="space-y-0.5">
            {group.items.map((item) => {
              const active = isActive(pathname, item.href);
              const n = item.count ? (counts[item.count] ?? 0) : 0;
              return (
                <li key={item.href}>
                  <Link
                    href={item.href}
                    onClick={onNavigate}
                    aria-current={active ? "page" : undefined}
                    className={cn(
                      "flex h-8 items-center gap-2.5 rounded-lg px-2 text-[13px] font-medium transition-colors",
                      active
                        ? "bg-primary text-primary-foreground"
                        : "text-foreground/75 hover:bg-accent hover:text-foreground",
                    )}
                  >
                    <item.icon className="size-4 shrink-0" strokeWidth={1.75} />
                    <span className="min-w-0 flex-1 truncate">{item.label}</span>
                    {n > 0 ? (
                      active ? (
                        <span className="num text-[11px] opacity-80">{n}</span>
                      ) : (
                        <Pill tone={item.tone ?? "idle"} className="num h-4.5 px-1.5 text-[10px]">
                          {n}
                        </Pill>
                      )
                    ) : null}
                  </Link>
                </li>
              );
            })}
          </ul>
        </div>
      ))}
    </nav>
  );
}

function Brand() {
  return (
    <Link href="/" className="flex h-14 shrink-0 items-center gap-2.5 border-b border-sidebar-border px-5">
      <span className="flex size-7 items-center justify-center rounded-lg bg-primary text-[13px] font-bold text-primary-foreground">
        Z
      </span>
      <span className="text-[15px] font-semibold tracking-tight">
        ZEMA <span className="font-normal text-muted-foreground">Close</span>
      </span>
    </Link>
  );
}

export function AppShell(props: ShellProps) {
  const { user, clients, scope, periods, musicEnabled, counts, demo, blockers, children } = props;
  const pathname = usePathname();
  const router = useRouter();
  const { resolvedTheme, setTheme } = useTheme();
  const [mobileOpen, setMobileOpen] = useState(false);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [switching, startSwitch] = useTransition();

  const client = clients.find((c) => c.id === scope.clientId) ?? null;
  const periodIndex = periods.indexOf(scope.period);

  const changeScope = (next: { clientId?: string | null; period?: string }) => {
    startSwitch(async () => {
      await setScopeAction({
        clientId: next.clientId === undefined ? scope.clientId : next.clientId,
        period: next.period ?? scope.period,
      });
      router.refresh();
    });
  };

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setPaletteOpen((o) => !o);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const go = (href: string) => {
    setPaletteOpen(false);
    router.push(href);
  };

  const pages = useMemo(
    () => NAV.filter((g) => !g.music || musicEnabled).flatMap((g) => g.items.map((i) => ({ ...i, group: g.label }))),
    [musicEnabled],
  );

  return (
    <div className="flex min-h-dvh">
      <aside className="no-print sticky top-0 hidden h-dvh w-60 shrink-0 flex-col border-r border-sidebar-border bg-sidebar lg:flex">
        <Brand />
        <NavList pathname={pathname} musicEnabled={musicEnabled} counts={counts} />
        <div className="border-t border-sidebar-border p-3">
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <button className="flex w-full items-center gap-2.5 rounded-lg p-1.5 text-left hover:bg-accent">
                <span className="flex size-7 items-center justify-center rounded-full bg-ai-soft text-[11px] font-semibold text-ai">
                  {user.name
                    .split(" ")
                    .map((p) => p[0])
                    .slice(0, 2)
                    .join("")}
                </span>
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-[13px] font-medium">{user.name}</span>
                  <span className="block truncate text-[11px] text-muted-foreground capitalize">{user.role}</span>
                </span>
                <ChevronsUpDown className="size-3.5 text-muted-foreground" />
              </button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="start" className="w-52">
              <DropdownMenuLabel className="truncate text-xs font-normal text-muted-foreground">{user.email}</DropdownMenuLabel>
              <DropdownMenuSeparator />
              <DropdownMenuItem onSelect={() => router.push("/settings")}>
                <Settings /> Settings
              </DropdownMenuItem>
              {demo ? null : (
                <DropdownMenuItem onSelect={() => signOutAction()}>
                  <LogOut /> Sign out
                </DropdownMenuItem>
              )}
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      </aside>

      <Sheet open={mobileOpen} onOpenChange={setMobileOpen}>
        <SheetContent side="left" className="w-72 gap-0 p-0">
          <SheetHeader className="sr-only">
            <SheetTitle>Navigation</SheetTitle>
            <SheetDescription>Move between the sections of ZEMA Close.</SheetDescription>
          </SheetHeader>
          <Brand />
          <NavList pathname={pathname} musicEnabled={musicEnabled} counts={counts} onNavigate={() => setMobileOpen(false)} />
        </SheetContent>
      </Sheet>

      <div className="flex min-w-0 flex-1 flex-col">
        <header className="no-print sticky top-0 z-30 flex h-14 shrink-0 items-center gap-1 border-b border-border bg-background/85 px-2 backdrop-blur-md sm:gap-2 sm:px-3 lg:px-6">
          <Button variant="ghost" size="icon" className="lg:hidden" onClick={() => setMobileOpen(true)} aria-label="Open navigation">
            <Menu />
          </Button>

          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button variant="outline" className="h-8 min-w-0 max-w-[34vw] shrink justify-between gap-1.5 bg-card px-2 sm:max-w-64 sm:gap-2 sm:px-2.5" disabled={switching}>
                <span className="truncate">{client ? client.name : "All clients"}</span>
                <ChevronsUpDown className="size-3.5 shrink-0 text-muted-foreground" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="start" className="w-64">
              <DropdownMenuLabel className="text-xs text-muted-foreground">Client</DropdownMenuLabel>
              <DropdownMenuRadioGroup
                value={scope.clientId ?? "all"}
                onValueChange={(v) => changeScope({ clientId: v === "all" ? null : v })}
              >
                <DropdownMenuRadioItem value="all">All clients</DropdownMenuRadioItem>
                <DropdownMenuSeparator />
                {clients.map((c) => (
                  <DropdownMenuRadioItem key={c.id} value={c.id}>
                    <span className="truncate">{c.name}</span>
                    <span className="num ml-auto text-[10px] text-muted-foreground">{c.code}</span>
                  </DropdownMenuRadioItem>
                ))}
              </DropdownMenuRadioGroup>
            </DropdownMenuContent>
          </DropdownMenu>

          <div className="flex shrink-0 items-center rounded-lg border border-border bg-card">
            <Button
              variant="ghost"
              size="icon"
              className="hidden rounded-r-none sm:inline-flex"
              aria-label="Previous month"
              disabled={switching || periodIndex === periods.length - 1}
              onClick={() => changeScope({ period: periods[periodIndex + 1] })}
            >
              <ChevronLeft />
            </Button>
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <button className="num h-8 min-w-21 px-2 text-[13px] font-medium sm:px-1" disabled={switching}>
                  {periodLabel(scope.period)}
                </button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="center" className="max-h-80 w-40">
                <DropdownMenuLabel className="text-xs text-muted-foreground">Close month</DropdownMenuLabel>
                <DropdownMenuRadioGroup value={scope.period} onValueChange={(p) => changeScope({ period: p })}>
                  {periods.map((p) => (
                    <DropdownMenuRadioItem key={p} value={p} className="num">
                      {periodLabel(p)}
                    </DropdownMenuRadioItem>
                  ))}
                </DropdownMenuRadioGroup>
              </DropdownMenuContent>
            </DropdownMenu>
            <Button
              variant="ghost"
              size="icon"
              className="hidden rounded-l-none sm:inline-flex"
              aria-label="Next month"
              disabled={switching || periodIndex <= 0}
              onClick={() => changeScope({ period: periods[periodIndex - 1] })}
            >
              <ChevronRight />
            </Button>
          </div>

          <div className="flex-1" />

          {demo ? (
            <Pill tone="ai" className="hidden sm:inline-flex" title="Seeded, anonymized sample data. Nothing here is a real client.">
              <Sparkles className="size-3" /> Demo data
            </Pill>
          ) : null}

          <Button
            variant="outline"
            className="h-8 w-8 shrink-0 gap-2 bg-card px-0 text-muted-foreground sm:w-52 sm:justify-start sm:px-2.5"
            onClick={() => setPaletteOpen(true)}
            aria-label="Search and jump"
          >
            <Search className="size-3.5" />
            <span className="hidden sm:inline">Jump to...</span>
            <span className="kbd ml-auto hidden sm:inline-flex">⌘K</span>
          </Button>

          <Button
            variant="ghost"
            size="icon"
            className="shrink-0"
            aria-label="Toggle dark mode"
            onClick={() => setTheme(resolvedTheme === "dark" ? "light" : "dark")}
          >
            <Sun className="dark:hidden" />
            <Moon className="hidden dark:block" />
          </Button>
        </header>

        <main className="flex-1 px-3 py-5 sm:px-5 lg:px-8 lg:py-7">
          <div className="mx-auto w-full max-w-[1440px]">{children}</div>
        </main>
      </div>

      <CommandDialog open={paletteOpen} onOpenChange={setPaletteOpen} title="Jump to" description="Search pages, clients and blockers.">
        {/* The dialog is only a frame: cmdk's input, list and items need the Command root around them. */}
        <Command>
          <CommandInput placeholder="Search pages, clients, blockers..." />
          <CommandList>
            <CommandEmpty>Nothing matches.</CommandEmpty>
            {blockers.length > 0 ? (
              <CommandGroup heading="Needs you next">
                {blockers.map((b) => (
                  <CommandItem key={b.id} value={`blocker ${b.title}`} onSelect={() => go(b.href)}>
                    <span
                      className={cn(
                        "size-1.5 shrink-0 rounded-full",
                        b.severity === "critical" ? "bg-bad" : b.severity === "warn" ? "bg-warn" : "bg-idle",
                      )}
                    />
                    <span className="truncate">{b.title}</span>
                  </CommandItem>
                ))}
              </CommandGroup>
            ) : null}
            <CommandSeparator />
            <CommandGroup heading="Pages">
              {pages.map((p) => (
                <CommandItem key={p.href} value={`${p.label} ${p.group}`} onSelect={() => go(p.href)}>
                  <p.icon />
                  {p.label}
                  <CommandShortcut>{p.group}</CommandShortcut>
                </CommandItem>
              ))}
            </CommandGroup>
            <CommandSeparator />
            <CommandGroup heading="Switch client">
              <CommandItem
                value="client all clients"
                onSelect={() => {
                  setPaletteOpen(false);
                  changeScope({ clientId: null });
                }}
              >
                <ListChecks /> All clients
              </CommandItem>
              {clients.map((c) => (
                <CommandItem
                  key={c.id}
                  value={`client ${c.name} ${c.code}`}
                  onSelect={() => {
                    setPaletteOpen(false);
                    changeScope({ clientId: c.id });
                  }}
                >
                  <Building2 /> {c.name}
                  <CommandShortcut>{c.code}</CommandShortcut>
                </CommandItem>
              ))}
            </CommandGroup>
          </CommandList>
        </Command>
      </CommandDialog>
    </div>
  );
}
