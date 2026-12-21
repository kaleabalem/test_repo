import type { HoldStatus, ID, QuestionCategory, QuestionStatus } from "@/lib/db/types";
import type { OpenItemsSummary } from "@/lib/engine/open-items";

/**
 * Plain, serializable shapes the Open Items page hands to its client
 * components. Dates and timestamps are formatted on the server, in the
 * practice's timezone.
 */

export interface HoldView {
  id: ID;
  date: string;
  description: string;
  account: string;
  amount_cents: number;
  status: HoldStatus;
  /** The hold's support line when it carries a client answer or a resolution note. */
  support: string | null;
}

export interface QuestionView {
  id: ID;
  no: number;
  audience: "client" | "internal";
  category: QuestionCategory;
  status: QuestionStatus;
  text: string;
  /** CPA-only. Shown inside the app, never exported or emailed. */
  internalContext: string | null;
  entity: string;
  entityExcluded: boolean;
  period: string | null;
  amount_cents: number | null;
  holds: HoldView[];
  missingHolds: number;
  // already-asked memory
  firstSent: string | null;
  lastSent: string | null;
  timesSent: number;
  /** Days since the last send, for open client questions. */
  unansweredDays: number | null;
  overdue: boolean;
  // answer
  answer: string | null;
  answeredOn: string | null;
  answerSource: "excel_import" | "manual" | "email" | null;
  /** Number of the item that replaced this one. */
  supersededByNo: number | null;
  /** Number of the item this one replaced. */
  replacesNo: number | null;
  createdBy: string;
  createdOn: string;
}

export interface CategoryView {
  category: QuestionCategory;
  label: string;
  questions: QuestionView[];
}

export interface HistoryRow {
  key: string;
  /** Present for a workbook that was built (downloaded or emailed). */
  exportId: ID | null;
  at: string;
  /** ISO timestamp, for ordering. */
  sortKey: string;
  fileName: string | null;
  subject: string | null;
  items: number | null;
  state: "not_sent" | "sent_manually" | "emailed" | "simulated" | "failed";
  recipients: string[];
  cc: string[];
  by: string;
  error: string | null;
}

export interface EmailDraftView {
  to: string;
  /** One-click additions for the CC line (for example the bookkeeper). */
  ccSuggestions: { label: string; email: string }[];
  subject: string;
  body: string;
  attachment: string;
  provider: string;
}

export interface ClientSectionView {
  client: { id: ID; name: string; code: string };
  summary: OpenItemsSummary;
  /** Client-facing questions, by category. */
  categories: CategoryView[];
  /** Internal CPA notes. Never exported, never emailed. */
  internal: QuestionView[];
  /** What the next workbook would carry. */
  outgoing: { count: number; fresh: number; carried: number; excludedEntity: number };
  email: EmailDraftView;
  history: HistoryRow[];
}

export interface SendReceipt {
  status: "sent" | "simulated";
  provider: string;
  sentAt: string;
  to: string[];
  cc: string[];
  count: number;
  fileName: string;
}
