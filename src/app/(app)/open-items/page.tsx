import type { Metadata } from "next";

import { PageHeader } from "@/components/app/page-header";
import { loadWorkspace } from "@/lib/data";
import { db, type Store } from "@/lib/db";
import type { AppSettings, Client, EmailLog, ID, OpenQuestion, QuestionExport } from "@/lib/db/types";
import { emailProviderLabel } from "@/lib/email";
import {
  dateOf,
  describeQuestion,
  draftEmail,
  exportableQuestions,
  exportFileName,
  groupQuestions,
  isAnswerCitation,
  summarize,
  unansweredDays,
  type GroupedQuestion,
} from "@/lib/engine/open-items";
import { formatDate, formatTimestamp, periodLabel, plural, redactSensitive, todayISO } from "@/lib/format";
import { loadClientOpenItems, type ClientOpenItems } from "@/lib/services/open-items";

import { OpenItemsView } from "./open-items-view";
import type { ClientSectionView, HistoryRow, HoldView, QuestionView } from "./types";

export const metadata: Metadata = { title: "Open Items" };

function toQuestionView(
  item: GroupedQuestion,
  data: ClientOpenItems,
  settings: AppSettings,
  today: string,
  byId: Map<ID, OpenQuestion>,
  replaces: Map<ID, number>,
): QuestionView {
  const q = item.question;
  const tz = settings.timezone;
  const day = (ts: string | null) => (ts ? formatDate(dateOf(ts, tz), { year: true }) : null);
  const quiet = unansweredDays(q, today, tz);
  const holds: HoldView[] = item.charges.map((c) => {
    const hold = data.holdsById.get(c.hold_id);
    const citation = hold?.citation ?? null;
    const support =
      citation && (isAnswerCitation(citation, q.question_no) || citation.startsWith(`Internal CPA note #${q.question_no} `))
        ? citation
        : null;
    return {
      id: c.hold_id,
      date: formatDate(c.date, { year: true }),
      description: c.description,
      account: c.account,
      amount_cents: c.amount_cents,
      status: c.status,
      support,
    };
  });
  return {
    id: q.id,
    no: q.question_no,
    audience: q.audience,
    category: q.category,
    status: q.status,
    text: q.question_text,
    internalContext: q.internal_context,
    entity: item.entity,
    entityExcluded: item.entity_excluded,
    period: q.period ? periodLabel(q.period) : null,
    amount_cents: item.amount_cents,
    holds,
    missingHolds: item.missing_holds,
    firstSent: day(q.first_sent_at),
    lastSent: day(q.last_sent_at),
    timesSent: q.times_sent,
    unansweredDays: quiet,
    overdue: quiet !== null && quiet >= settings.unanswered_days,
    answer: q.client_answer,
    answeredOn: day(q.answered_at),
    answerSource: q.answer_source,
    supersededByNo: q.superseded_by ? (byId.get(q.superseded_by)?.question_no ?? null) : null,
    replacesNo: replaces.get(q.id) ?? null,
    createdBy: q.created_by,
    createdOn: formatDate(dateOf(q.created_at, tz), { year: true }),
  };
}

/** Workbooks and emails as one timeline. An emailed workbook is one row, not two. */
function buildHistory(exports: QuestionExport[], emails: EmailLog[], timezone: string): HistoryRow[] {
  const rows: HistoryRow[] = [];
  const used = new Set<ID>();
  for (const ex of exports) {
    const email = ex.sent_at
      ? emails.find((e) => !used.has(e.id) && e.sent_at === ex.sent_at && e.attachment_names.includes(ex.file_name))
      : undefined;
    if (email) used.add(email.id);
    rows.push({
      key: `export:${ex.id}`,
      exportId: ex.id,
      at: formatTimestamp(ex.sent_at ?? ex.created_at, timezone),
      sortKey: ex.sent_at ?? ex.created_at,
      fileName: ex.file_name,
      subject: email?.subject ?? null,
      items: ex.question_ids.length,
      state: !ex.sent_at ? "not_sent" : !email ? "sent_manually" : email.status === "simulated" ? "simulated" : "emailed",
      recipients: email?.to_emails ?? ex.sent_to,
      cc: email?.cc_emails ?? [],
      by: email?.approved_by ?? ex.created_by,
      error: null,
    });
  }
  for (const email of emails) {
    if (used.has(email.id)) continue;
    rows.push({
      key: `email:${email.id}`,
      exportId: null,
      at: formatTimestamp(email.sent_at, timezone),
      sortKey: email.sent_at,
      fileName: email.attachment_names[0] ?? null,
      subject: email.subject,
      items: null,
      state: email.status === "failed" ? "failed" : email.status === "simulated" ? "simulated" : "emailed",
      recipients: email.to_emails,
      cc: email.cc_emails,
      by: email.approved_by,
      error: email.error ? redactSensitive(email.error) : null,
    });
  }
  return rows.sort((a, b) => b.sortKey.localeCompare(a.sortKey));
}

async function loadSection(store: Store, client: Client, settings: AppSettings, today: string): Promise<ClientSectionView> {
  const [data, exports, emails] = await Promise.all([
    loadClientOpenItems(store, client.id),
    store.list("question_exports", { where: { client_id: client.id } }),
    store.list("email_logs", { where: { client_id: client.id, kind: "open_items" } }),
  ]);
  const lookups = { entities: data.entityById, accounts: data.accountById };
  const byId = new Map(data.questions.map((q) => [q.id, q]));
  const replaces = new Map<ID, number>();
  for (const q of data.questions) if (q.superseded_by) replaces.set(q.superseded_by, q.question_no);
  const view = (item: GroupedQuestion) => toQuestionView(item, data, settings, today, byId, replaces);

  // The two audiences are split here and never rejoined.
  const clientQuestions = data.questions.filter((q) => q.audience === "client");
  const internalQuestions = data.questions.filter((q) => q.audience === "internal");

  const outgoing = exportableQuestions(clientQuestions, data.entityById);
  const fresh = outgoing.filter((q) => !q.first_sent_at).length;
  const draft = draftEmail(client, outgoing, settings.practice_name);
  const to = [client.primary_contact_email, client.manager_email].filter((e): e is string => Boolean(e));
  const ccSuggestions =
    client.bookkeeper_email && !to.includes(client.bookkeeper_email)
      ? [{ label: client.bookkeeper_name ? `${client.bookkeeper_name} (bookkeeper)` : "Bookkeeper", email: client.bookkeeper_email }]
      : [];

  return {
    client: { id: client.id, name: client.name, code: client.code },
    summary: summarize(clientQuestions, today, settings.unanswered_days, settings.timezone),
    categories: groupQuestions(clientQuestions, data.holdsById, lookups).map((g) => ({
      category: g.category,
      label: g.label,
      questions: g.questions.map(view),
    })),
    internal: internalQuestions
      .map((q) => describeQuestion(q, data.holdsById, lookups))
      .sort((a, b) => Number(a.question.status !== "open") - Number(b.question.status !== "open") || a.no - b.no)
      .map(view),
    outgoing: {
      count: outgoing.length,
      fresh,
      carried: outgoing.length - fresh,
      excludedEntity: clientQuestions.filter(
        (q) => (q.status === "draft" || q.status === "open") && data.entityById.get(q.entity_id)?.is_excluded,
      ).length,
    },
    email: {
      to: to.join(", "),
      ccSuggestions,
      subject: draft.subject,
      body: draft.body,
      attachment: exportFileName(client, today),
      provider: emailProviderLabel(),
    },
    history: buildHistory(exports, emails, settings.timezone),
  };
}

export default async function OpenItemsPage({ searchParams }: { searchParams: Promise<{ tab?: string }> }) {
  const [ws, params] = await Promise.all([loadWorkspace(), searchParams]);
  const store = await db();
  const today = todayISO(ws.settings.timezone);
  // One section per client. Clients are never mixed in a list, an export or an email.
  const sections = await Promise.all(ws.clients.map((c) => loadSection(store, c, ws.settings, today)));

  const open = sections.reduce((s, x) => s + x.summary.open + x.summary.draft, 0);
  const overdue = sections.reduce((s, x) => s + x.summary.overdue, 0);
  const description = ws.client
    ? open === 0
      ? `Nothing is waiting on ${ws.client.name}.`
      : `${plural(open, "item")} waiting on ${ws.client.name}${overdue > 0 ? `, ${overdue} unanswered for ${ws.settings.unanswered_days} days or more` : ""}.`
    : `All clients, one section each. A workbook or an email always covers a single client.`;

  return (
    <>
      <PageHeader eyebrow="Client" title="Open Items" description={description} />
      <OpenItemsView
        sections={sections}
        allClients={ws.client === null}
        initialTab={params.tab === "internal" ? "internal" : "client"}
        unansweredThreshold={ws.settings.unanswered_days}
      />
    </>
  );
}
