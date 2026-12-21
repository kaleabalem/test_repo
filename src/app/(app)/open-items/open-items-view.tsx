"use client";

import { Clock, Inbox, Lock, MessageSquareText } from "lucide-react";
import { useState } from "react";

import { EmptyState, Section } from "@/components/app/page-header";
import { Callout, Pill, TONE, type Tone } from "@/components/app/pill";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import type { QuestionStatus } from "@/lib/db/types";
import { plural } from "@/lib/format";
import { cn } from "@/lib/utils";

import { History } from "./history";
import { QuestionCard } from "./question-card";
import { Toolbar } from "./toolbar";
import type { ClientSectionView } from "./types";

type TabKey = "client" | "internal";
type Filter = "all" | QuestionStatus;

export function OpenItemsView({
  sections,
  allClients,
  initialTab,
  unansweredThreshold,
}: {
  sections: ClientSectionView[];
  allClients: boolean;
  initialTab: TabKey;
  unansweredThreshold: number;
}) {
  const [tab, setTab] = useState<TabKey>(initialTab);
  const clientCount = sections.reduce((s, x) => s + x.summary.draft + x.summary.open, 0);
  const internalCount = sections.reduce((s, x) => s + x.internal.filter((q) => q.status === "open").length, 0);

  function change(next: string) {
    const key: TabKey = next === "internal" ? "internal" : "client";
    setTab(key);
    // Keep the tab in the address so a refresh or a shared link lands on the same side.
    const url = new URL(window.location.href);
    if (key === "internal") url.searchParams.set("tab", "internal");
    else url.searchParams.delete("tab");
    window.history.replaceState(null, "", url);
  }

  if (sections.length === 0) {
    return (
      <Section>
        <EmptyState icon={<Inbox />} title="No clients yet" description="Add a client to start tracking open items." />
      </Section>
    );
  }

  return (
    <Tabs value={tab} onValueChange={change} className="gap-4">
      <TabsList className="h-9 max-w-full">
        <TabsTrigger value="client" className="px-2 sm:px-3" data-tab="client">
          <MessageSquareText /> Client-Facing
          <span className="num rounded-full bg-foreground/10 px-1.5 text-[11px]">{clientCount}</span>
        </TabsTrigger>
        <TabsTrigger value="internal" className="px-2 sm:px-3" data-tab="internal">
          <Lock /> Internal CPA Notes
          <span className="num rounded-full bg-foreground/10 px-1.5 text-[11px]">{internalCount}</span>
        </TabsTrigger>
      </TabsList>

      <TabsContent value="client" className="space-y-10">
        {sections.map((s) => (
          <ClientSide key={s.client.id} section={s} showClient={allClients} unansweredThreshold={unansweredThreshold} />
        ))}
      </TabsContent>

      <TabsContent value="internal" className="space-y-6">
        <Callout tone="idle" icon={<Lock />} title="Internal only: never exported, never emailed" className="max-w-3xl">
          These are your own judgment calls and notes to self. They are kept apart from the client list, they are left out of every workbook
          and email, and they can only be resolved here with a note.
        </Callout>
        {sections.map((s) => (
          <InternalSide key={s.client.id} section={s} showClient={allClients} />
        ))}
      </TabsContent>
    </Tabs>
  );
}

function ClientHeading({ section, note }: { section: ClientSectionView; note: string }) {
  return (
    <div className="flex flex-wrap items-baseline gap-x-3 gap-y-0.5 border-b border-border pb-2">
      <h2 className="text-base font-semibold tracking-tight">{section.client.name}</h2>
      <span className="num text-xs text-muted-foreground">{section.client.code}</span>
      <span className="text-xs text-muted-foreground">{note}</span>
    </div>
  );
}

// ---------------------------------------------------------------- client side

function Chip({
  label,
  value,
  tone,
  active,
  onClick,
  testId,
}: {
  label: string;
  value: number;
  tone?: Tone;
  active: boolean;
  onClick: () => void;
  testId: string;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-pressed={active}
      data-chip={testId}
      className={cn(
        "flex min-w-[5.5rem] flex-1 flex-col rounded-lg border bg-card px-3 py-2 text-left transition-colors outline-none sm:flex-none",
        "focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50",
        active ? "border-foreground/60 shadow-xs" : "border-border hover:border-input",
      )}
    >
      <span className="flex items-center gap-1.5 text-[11px] font-medium text-muted-foreground">
        {tone ? <span className={cn("size-1.5 rounded-full", TONE[tone].dot)} /> : null}
        {label}
      </span>
      <span className="num mt-0.5 text-lg leading-tight font-semibold">{value}</span>
    </button>
  );
}

function ClientSide({
  section,
  showClient,
  unansweredThreshold,
}: {
  section: ClientSectionView;
  showClient: boolean;
  unansweredThreshold: number;
}) {
  const [filter, setFilter] = useState<Filter>("all");
  const { summary } = section;
  const oldest = summary.oldest_open_days;
  const late = oldest !== null && oldest >= unansweredThreshold;

  const categories = section.categories
    .map((c) => ({ ...c, questions: filter === "all" ? c.questions : c.questions.filter((q) => q.status === filter) }))
    .filter((c) => c.questions.length > 0);

  const chips: { key: Filter; label: string; value: number; tone?: Tone }[] = [
    { key: "all", label: "All", value: summary.total },
    { key: "draft", label: "Draft", value: summary.draft, tone: "idle" },
    { key: "open", label: "Open", value: summary.open, tone: "warn" },
    { key: "answered", label: "Answered", value: summary.answered, tone: "ok" },
    { key: "superseded", label: "Superseded", value: summary.superseded, tone: "idle" },
  ];
  if (summary.closed > 0) chips.push({ key: "closed", label: "Closed", value: summary.closed, tone: "idle" });

  // A client with nothing on file takes one line in the all-clients view, not a page of empty cards.
  if (showClient && summary.total === 0 && section.history.length === 0) {
    return (
      <div className="space-y-3" data-client-section={section.client.code}>
        <ClientHeading section={section} note="Its own workbook and its own email." />
        <p className="card-surface px-4 py-3 text-sm text-muted-foreground" data-empty-client>
          Nothing to ask {section.client.name}. No open items and no workbook on file.
        </p>
      </div>
    );
  }

  return (
    <div className="space-y-4" data-client-section={section.client.code}>
      {showClient ? <ClientHeading section={section} note="Its own workbook and its own email." /> : null}

      <div className="flex flex-wrap items-stretch gap-2" data-summary>
        {chips.map((c) => (
          <Chip
            key={c.key}
            label={c.label}
            value={c.value}
            tone={c.tone}
            active={filter === c.key}
            onClick={() => setFilter(c.key)}
            testId={c.key}
          />
        ))}
        <div
          data-chip="oldest"
          className={cn(
            "flex min-w-[9rem] flex-1 flex-col rounded-lg border px-3 py-2 sm:flex-none",
            late ? "border-warn-line bg-warn-soft" : "border-border bg-card",
          )}
        >
          <span className={cn("flex items-center gap-1.5 text-[11px] font-medium", late ? "text-warn" : "text-muted-foreground")}>
            <Clock className="size-3" /> Oldest open
          </span>
          <span className={cn("mt-0.5 text-lg leading-tight font-semibold", late && "text-warn")}>
            {oldest === null ? (
              <span className="text-muted-foreground">None</span>
            ) : (
              <>
                <span className="num">{oldest}</span> <span className="text-xs font-medium">{oldest === 1 ? "day" : "days"}</span>
              </>
            )}
          </span>
        </div>
      </div>

      <Toolbar section={section} />

      {summary.total === 0 ? (
        <Section>
          <EmptyState
            icon={<Inbox />}
            title={`Nothing to ask ${section.client.name}`}
            description="Questions drafted from the Hold Queue and from tie-outs land here, grouped by category."
          />
        </Section>
      ) : categories.length === 0 ? (
        <Section>
          <EmptyState icon={<Inbox />} title="No items with this status" description="Pick another chip above to see the rest of the list." />
        </Section>
      ) : (
        categories.map((c) => (
          <Section
            key={c.category}
            title={c.label}
            actions={<Pill tone="idle">{plural(c.questions.length, "item")}</Pill>}
            className="scroll-mt-20"
          >
            <ul className="divide-y divide-border" data-category={c.category}>
              {c.questions.map((q) => (
                <QuestionCard key={q.id} q={q} />
              ))}
            </ul>
          </Section>
        ))
      )}

      <Section title="Exports and emails" description="Every workbook built for this client and every send, newest first.">
        <History rows={section.history} defaultTo={section.email.to} />
      </Section>
    </div>
  );
}

// ---------------------------------------------------------------- internal side

function InternalSide({ section, showClient }: { section: ClientSectionView; showClient: boolean }) {
  const open = section.internal.filter((q) => q.status === "open").length;
  return (
    <div className="space-y-3" data-internal-section={section.client.code}>
      {showClient ? <ClientHeading section={section} note="Internal notes for this client only." /> : null}
      {section.internal.length === 0 && showClient ? (
        <p className="card-surface px-4 py-3 text-sm text-muted-foreground">No internal notes for {section.client.name}.</p>
      ) : section.internal.length === 0 ? (
        <Section>
          <EmptyState icon={<Lock />} title="No internal notes" description="Judgment calls you park from the Hold Queue show up here." />
        </Section>
      ) : (
        <Section
          title="Internal CPA notes"
          description="Visible to the practice only."
          actions={<Pill tone={open > 0 ? "warn" : "idle"}>{open > 0 ? `${open} open` : "All resolved"}</Pill>}
        >
          <ul className="divide-y divide-border">
            {section.internal.map((q) => (
              <QuestionCard key={q.id} q={q} />
            ))}
          </ul>
        </Section>
      )}
    </div>
  );
}
