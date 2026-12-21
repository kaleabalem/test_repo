import "server-only";

import { createHash } from "node:crypto";

import { audit } from "@/lib/audit";
import type { SessionUser } from "@/lib/auth";
import type { Store } from "@/lib/db";
import type {
  Account,
  AccountPeriod,
  DocumentRow,
  Entity,
  HoldItem,
  ID,
  Period,
  QboActionBatch,
  QboActionItem,
  QboTransaction,
  ReconStatus,
} from "@/lib/db/types";
import {
  BATCH_RUNNABLE,
  clampBatchSize,
  parseRunReport,
  planBatches,
  reconDifferenceNote,
  reconReadiness,
  RECON_STATUS_LABEL,
  splitsFoot,
  verifyRunReport,
  type ParsedRunReport,
  type RunVerification,
} from "@/lib/engine/chrome";
import { isStructuredMemo } from "@/lib/engine/rules";
import { fingerprintRegister } from "@/lib/engine/tieout";
import { formatDateUS, formatUsd, maskAccount, noEmDash, periodLabel, plural } from "@/lib/format";

import { refreshCloseStatus } from "./close";
import { buildRegisterSnapshot, REGISTER_SNAPSHOT_MIME, registerSnapshotPath } from "./drift";

/**
 * Claude for Chrome execution bridge: batches of CPA-approved lines and the
 * verification that they reached QBO.
 *
 * The app never calls QBO. A batch is a set of instructions the CPA copies into
 * Claude for Chrome, and every status change here is the CPA's own click:
 * approving the batch, starting it, pasting the run report, marking it verified.
 * Each one is written to the audit log and followed by a close status refresh.
 */

const PERIOD = /^\d{4}-(0[1-9]|1[0-2])$/;

export interface ScreenshotInput {
  name: string;
  mimeType: string;
  bytes: Uint8Array;
}

interface BatchContext {
  batch: QboActionBatch;
  items: QboActionItem[];
  account: Account;
  entity: Entity;
  /** "MV Music Business Card ...2055" */
  label: string;
}

const accountLabel = (entity: Entity, account: Account) => `${entity.short_name} ${account.name} ${maskAccount(account.account_mask)}`;
const cleanNote = (note: string | null | undefined) => noEmDash(note ?? "").replace(/\s+/g, " ").trim();

async function loadBatch(store: Store, batchId: ID): Promise<BatchContext> {
  const batch = await store.get("qbo_action_batches", batchId);
  if (!batch) throw new Error("That batch could not be found.");
  const [account, entity, items] = await Promise.all([
    store.get("accounts", batch.account_id),
    store.get("entities", batch.entity_id),
    store.list("qbo_action_items", { where: { batch_id: batch.id }, orderBy: "seq" }),
  ]);
  if (!account || !entity) throw new Error("The account for that batch could not be found.");
  // One batch belongs to one account of one entity. Anything else is refused outright.
  if (account.entity_id !== entity.id || items.some((i) => i.entity_id !== entity.id)) {
    throw new Error("This batch mixes entities and cannot be used. Mark it failed and create it again.");
  }
  return { batch, items, account, entity, label: accountLabel(entity, account) };
}

const MAX_SCREENSHOT_BYTES = 8 * 1024 * 1024;

function screenshotKind(bytes: Uint8Array): { ext: string; mime: string } | null {
  const head = Buffer.from(bytes.subarray(0, 12));
  if (head.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return { ext: "png", mime: "image/png" };
  if (head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) return { ext: "jpg", mime: "image/jpeg" };
  if (head.subarray(0, 4).toString("latin1") === "RIFF" && head.subarray(8, 12).toString("latin1") === "WEBP") return { ext: "webp", mime: "image/webp" };
  if (head.subarray(0, 4).toString("latin1") === "GIF8") return { ext: "gif", mime: "image/gif" };
  if (head.subarray(0, 5).toString("latin1") === "%PDF-") return { ext: "pdf", mime: "application/pdf" };
  return null;
}

/**
 * File a confirmation screenshot: the bytes go to private storage and a
 * `screenshot` document row records them. The same image filed twice for an
 * entity is stored once.
 */
async function storeScreenshot(
  store: Store,
  user: SessionUser,
  ctx: { entity: Entity; account: Account; period: Period },
  file: ScreenshotInput,
): Promise<DocumentRow> {
  if (file.bytes.length === 0) throw new Error("That screenshot file is empty.");
  if (file.bytes.length > MAX_SCREENSHOT_BYTES) throw new Error("That screenshot is larger than 8 MB.");
  const kind = screenshotKind(file.bytes);
  if (!kind) throw new Error("Attach the screenshot as a PNG, JPEG, WebP, GIF or PDF file.");

  const sha256 = createHash("sha256").update(file.bytes).digest("hex");
  const existing = await store.find("documents", { entity_id: ctx.entity.id, sha256 });
  if (existing) return existing;

  const fileName = file.name.replace(/[^\w.\- ()]+/g, "_").slice(0, 160) || `screenshot.${kind.ext}`;
  const storagePath = `${ctx.entity.client_id}/${ctx.entity.id}/${ctx.period}/screenshot-${sha256.slice(0, 12)}.${kind.ext}`;
  await store.putFile(storagePath, file.bytes, kind.mime);
  const [doc] = await store.insert("documents", [
    {
      client_id: ctx.entity.client_id,
      entity_id: ctx.entity.id,
      account_id: ctx.account.id,
      period: ctx.period,
      doc_type: "screenshot",
      file_name: fileName,
      mime_type: kind.mime,
      size_bytes: file.bytes.length,
      sha256,
      storage_path: storagePath,
      parse_status: "not_applicable",
      uploaded_by: user.name,
    },
  ]);
  await audit(store, user, {
    action: "document.upload",
    subject_type: "document",
    subject_id: doc.id,
    client_id: ctx.entity.client_id,
    entity_id: ctx.entity.id,
    summary: `Filed confirmation screenshot ${fileName} for ${accountLabel(ctx.entity, ctx.account)}, ${periodLabel(ctx.period)}`,
    detail: { doc_type: "screenshot", size_bytes: file.bytes.length, sha256 },
  });
  return doc;
}

// ---------------------------------------------------------------- create

const lineRef = (h: Pick<HoldItem, "txn_date" | "amount_cents" | "bank_description">) =>
  `${formatDateUS(h.txn_date)} ${formatUsd(h.amount_cents)} ${h.bank_description}`;

/**
 * Group an account's approved holds for a month into draft batches.
 *
 * Holds are taken in date order and cut into batches of the entity's batch size
 * (kept between 5 and 10 lines). Each batch carries its control totals, and each
 * line carries exactly what the CPA decided: category, memo, payee rule, splits.
 * The holds move to `batched`. A batch is one account of one entity, always.
 *
 * Nothing is released by this: every new batch is a draft until the CPA approves it.
 */
export async function createBatches(store: Store, user: SessionUser, accountId: ID, period: Period): Promise<QboActionBatch[]> {
  if (!PERIOD.test(period)) throw new Error("That is not a valid month.");
  const account = await store.get("accounts", accountId);
  const entity = account ? await store.get("entities", account.entity_id) : null;
  if (!account || !entity) throw new Error("That account could not be found.");
  if (account.is_excluded || entity.is_excluded) {
    throw new Error("This account is excluded. Its lines are never batched for QBO.");
  }

  const [approved, existing, settings] = await Promise.all([
    store.list("hold_items", { where: { account_id: account.id, entity_id: entity.id, period, status: "approved" } }),
    store.list("qbo_action_batches", { where: { account_id: account.id, period } }),
    store.list("app_settings", { limit: 1 }),
  ]);
  if (approved.length === 0) throw new Error("No approved lines are waiting to be batched for this account and month.");

  // A line reaches QBO exactly as decided, so an incomplete decision stops the batch here.
  const problems: string[] = [];
  for (const h of approved) {
    if (!h.decided_category?.trim() || !h.decided_by) problems.push(`${lineRef(h)}: no approved category.`);
    else if (!h.decided_memo?.trim()) problems.push(`${lineRef(h)}: no memo.`);
    else if (entity.posting_rules.structured_memo && !isStructuredMemo(h.decided_memo)) {
      problems.push(`${lineRef(h)}: the memo is not in the EVENT | BUCKET | PAYEE | DETAIL || bank text format.`);
    } else if (!splitsFoot(h.amount_cents, h.decided_splits)) {
      problems.push(`${lineRef(h)}: the split lines do not add up to ${formatUsd(h.amount_cents)}.`);
    }
  }
  if (problems.length > 0) {
    const more = problems.length > 3 ? ` And ${problems.length - 3} more.` : "";
    throw new Error(`Fix these in the Hold Queue before batching. ${problems.slice(0, 3).join(" ")}${more}`);
  }

  const blank = entity.posting_rules.blank_vendor_on_feed;
  const size = clampBatchSize(entity.posting_rules.batch_size, settings[0]?.default_batch_size ?? 8);
  const plans = planBatches(approved, size);
  let batchNo = existing.reduce((max, b) => Math.max(max, b.batch_no), 0);

  const created: QboActionBatch[] = [];
  for (const plan of plans) {
    batchNo += 1;
    const [batch] = await store.insert("qbo_action_batches", [
      {
        entity_id: entity.id,
        account_id: account.id,
        period,
        batch_no: batchNo,
        status: "draft",
        control_count: plan.control_count,
        control_sum_cents: plan.control_sum_cents,
      },
    ]);
    try {
      await store.insert(
        "qbo_action_items",
        plan.holds.map((h, k) => ({
          batch_id: batch.id,
          entity_id: entity.id,
          hold_item_id: h.id,
          statement_line_id: h.statement_line_id,
          seq: k + 1,
          match_date: h.txn_date,
          match_amount_cents: h.amount_cents,
          match_description: h.bank_description,
          target_category: h.decided_category!,
          memo: h.decided_memo ?? "",
          payee_blank: blank,
          payee: blank ? null : h.decided_payee?.trim() || null,
          splits: h.decided_splits && h.decided_splits.length > 0 ? h.decided_splits : null,
        })),
      );
    } catch (err) {
      // A draft without its lines is useless: remove it so the holds can be batched again.
      await store.remove("qbo_action_items", { batch_id: batch.id });
      await store.remove("qbo_action_batches", { id: batch.id });
      throw err;
    }
    for (const h of plan.holds) await store.update("hold_items", h.id, { status: "batched" });
    created.push(batch);
  }

  const lines = created.reduce((s, b) => s + b.control_count, 0);
  await audit(store, user, {
    action: "batch.create",
    subject_type: "qbo_action_batch",
    subject_id: created[0]?.id ?? null,
    client_id: entity.client_id,
    entity_id: entity.id,
    summary: `Created ${plural(created.length, "draft batch", "draft batches")} (${plural(lines, "line")}) for ${accountLabel(entity, account)}, ${periodLabel(period)}`,
    detail: {
      account_id: account.id,
      period,
      batch_size: size,
      batches: created.map((b) => ({ id: b.id, batch_no: b.batch_no, control_count: b.control_count, control_sum_cents: b.control_sum_cents })),
    },
  });
  await refreshCloseStatus(store, entity.id, period);
  return created;
}

// ---------------------------------------------------------------- approve, start

/** The CPA's explicit approval. Only an approved batch (shown as "Ready") releases its prompt. */
export async function approveBatch(store: Store, user: SessionUser, batchId: ID): Promise<QboActionBatch> {
  const { batch, items, entity, label } = await loadBatch(store, batchId);
  if (batch.status !== "draft") throw new Error("Only a draft batch can be approved.");
  if (items.length === 0) throw new Error("This batch has no lines. Discard it and create it again.");
  const sum = items.reduce((s, i) => s + i.match_amount_cents, 0);
  if (items.length !== batch.control_count || sum !== batch.control_sum_cents) {
    throw new Error("The control totals do not agree with the lines of this batch. Discard it and create it again.");
  }

  const updated = await store.update("qbo_action_batches", batch.id, {
    status: "approved",
    approved_by: user.name,
    approved_at: new Date().toISOString(),
  });
  await audit(store, user, {
    action: "batch.approve",
    subject_type: "qbo_action_batch",
    subject_id: batch.id,
    client_id: entity.client_id,
    entity_id: entity.id,
    summary: `Approved batch ${batch.batch_no} for Claude for Chrome: ${label}, ${plural(batch.control_count, "line")}, control total ${formatUsd(batch.control_sum_cents)}`,
    detail: { control_count: batch.control_count, control_sum_cents: batch.control_sum_cents },
  });
  await refreshCloseStatus(store, entity.id, batch.period);
  return updated;
}

/** The CPA has handed the batch to Claude for Chrome. */
export async function startBatch(store: Store, user: SessionUser, batchId: ID): Promise<QboActionBatch> {
  const { batch, entity, label } = await loadBatch(store, batchId);
  if (batch.status === "draft") throw new Error("Approve the batch before running it.");
  if (batch.status !== "approved") throw new Error("Only a batch that is Ready can be moved to In Progress.");

  const updated = await store.update("qbo_action_batches", batch.id, {
    status: "in_progress",
    started_at: new Date().toISOString(),
  });
  await audit(store, user, {
    action: "batch.start",
    subject_type: "qbo_action_batch",
    subject_id: batch.id,
    client_id: entity.client_id,
    entity_id: entity.id,
    summary: `Batch ${batch.batch_no} marked In Progress: ${label}`,
  });
  await refreshCloseStatus(store, entity.id, batch.period);
  return updated;
}

// ---------------------------------------------------------------- run report

export interface RunReportResult {
  parsed: ParsedRunReport;
  verification: RunVerification;
  /** False when the report was unreadable or for another batch, so nothing was written. */
  stored: boolean;
}

/**
 * Take the run report the CPA pasted back from Claude for Chrome, check it
 * against the control totals and record what it says about each line.
 *
 * A report that cannot be read, or that names another batch, changes nothing.
 * Recording a report never verifies the batch: that is a separate click, and it
 * is only possible when the report agrees with the control totals exactly.
 */
export async function applyRunReport(store: Store, user: SessionUser, batchId: ID, text: string): Promise<RunReportResult> {
  const { batch, items, entity, label } = await loadBatch(store, batchId);
  if (batch.status === "draft") throw new Error("Approve the batch first. A draft has not been released to Claude for Chrome.");
  if (!BATCH_RUNNABLE.includes(batch.status)) throw new Error("This batch is closed. A run report can no longer be recorded for it.");

  const parsed = parseRunReport(text);
  const verification = verifyRunReport(batch, items, parsed);
  if (!parsed.ok || !verification.batchIdMatches) return { parsed, verification, stored: false };

  for (const line of verification.lines) {
    if (line.reportStatus === "missing") continue;
    await store.update("qbo_action_items", line.itemId, { status: line.status, note: line.note });
  }
  // A report means the run happened, so a batch that was still Ready is now in progress.
  if (batch.status === "approved") {
    await store.update("qbo_action_batches", batch.id, { status: "in_progress", started_at: batch.started_at ?? new Date().toISOString() });
  }

  await audit(store, user, {
    action: "batch.report",
    subject_type: "qbo_action_batch",
    subject_id: batch.id,
    client_id: entity.client_id,
    entity_id: entity.id,
    summary: `Run report recorded for batch ${batch.batch_no}, ${label}: ${verification.doneCount} of ${batch.control_count} lines done, reported sum ${formatUsd(parsed.sumDoneCents)} against control total ${formatUsd(batch.control_sum_cents)}. ${verification.canVerify ? "Agrees." : "Does not agree."}`,
    detail: {
      lines_done: parsed.linesDone,
      sum_done_cents: parsed.sumDoneCents,
      control_count: batch.control_count,
      control_sum_cents: batch.control_sum_cents,
      can_verify: verification.canVerify,
      problems: verification.problems,
      lines: verification.lines.map((l) => ({ seq: l.seq, report_status: l.reportStatus, note: l.note })),
    },
  });
  await refreshCloseStatus(store, entity.id, batch.period);
  return { parsed, verification, stored: true };
}

// ---------------------------------------------------------------- verify

export type VerifyBatchInput = (
  | {
      /** Verified from the pasted run report. The report is checked again here. */
      method: "report";
      reportText: string;
    }
  | {
      /** The CPA checked every line in QBO by hand. */
      method: "manual";
      /** Ids of the lines the CPA ticked. Every line of the batch must be in it. */
      confirmedItemIds: ID[];
      /** The CPA's explicit confirmation that the lines were checked in QBO. */
      confirmed: boolean;
    }
) & {
  note?: string | null;
  screenshot?: ScreenshotInput | null;
};

/**
 * Mark a batch Verified in QBO. Allowed in two cases only:
 *   - the pasted run report passes `verifyRunReport` (every line done, right
 *     batch, count and sum equal to the control totals), or
 *   - the CPA ticked every line by hand, confirmed it, and left a note or a
 *     screenshot as the record.
 * The batch's holds become `posted`.
 */
export async function verifyBatch(store: Store, user: SessionUser, batchId: ID, input: VerifyBatchInput): Promise<QboActionBatch> {
  const { batch, items, account, entity, label } = await loadBatch(store, batchId);
  if (batch.status === "draft") throw new Error("Approve the batch first. A draft cannot be verified.");
  if (batch.status === "verified") throw new Error("This batch is already verified.");
  if (!BATCH_RUNNABLE.includes(batch.status)) throw new Error("This batch was marked failed and cannot be verified.");
  if (!batch.approved_by || !batch.approved_at) throw new Error("This batch has no approval on record.");

  const note = cleanNote(input.note);
  const n = batch.control_count;
  let basis: string;
  /** What to store on each line once the batch is verified. */
  const finalNote = new Map<ID, string | null>();

  if (input.method === "report") {
    const verification = verifyRunReport(batch, items, parseRunReport(input.reportText));
    if (!verification.canVerify) {
      throw new Error(`The run report does not agree with this batch, so it cannot be verified. ${verification.problems[0] ?? ""}`.trim());
    }
    for (const line of verification.lines) finalNote.set(line.itemId, line.note);
    basis = `Run report pasted back: ${n} of ${n} lines categorized, control total ${formatUsd(batch.control_sum_cents)} matched. No stops.`;
  } else {
    const ticked = new Set(input.confirmedItemIds);
    const missing = items.filter((i) => !ticked.has(i.id));
    if (missing.length > 0) {
      throw new Error(`Tick every line before verifying by hand. Not ticked: ${missing.map((i) => `line ${i.seq}`).join(", ")}.`);
    }
    if (!input.confirmed) throw new Error("Confirm that you checked each line in QBO yourself.");
    if (!note && !input.screenshot) throw new Error("Add a note or a screenshot. It is the only record of a manual verification.");
    for (const item of items) finalNote.set(item.id, "Checked by hand in QBO.");
    basis = `Manual verification: ${n} of ${n} lines checked in QBO by ${user.name}. No run report.`;
  }

  const doc = input.screenshot ? await storeScreenshot(store, user, { entity, account, period: batch.period }, input.screenshot) : null;
  const now = new Date().toISOString();

  for (const item of items) {
    const itemNote = finalNote.get(item.id) ?? null;
    if (item.status !== "done" || item.note !== itemNote) {
      await store.update("qbo_action_items", item.id, { status: "done", note: itemNote });
    }
  }
  const updated = await store.update("qbo_action_batches", batch.id, {
    status: "verified",
    started_at: batch.started_at ?? now,
    verified_at: now,
    verified_by: user.name,
    verification_note: note ? `${basis} ${note}` : basis,
    verification_document_id: doc?.id ?? batch.verification_document_id,
  });

  const holdIds = items.map((i) => i.hold_item_id).filter((id): id is ID => Boolean(id));
  for (const id of holdIds) await store.update("hold_items", id, { status: "posted" });

  await audit(store, user, {
    action: "batch.verify",
    subject_type: "qbo_action_batch",
    subject_id: batch.id,
    client_id: entity.client_id,
    entity_id: entity.id,
    summary:
      input.method === "report"
        ? `Verified batch ${batch.batch_no} in QBO from pasted run report: ${n} of ${n} lines, control total matched. ${label}`
        : `Verified batch ${batch.batch_no} in QBO by manual check: ${n} of ${n} lines ticked by the CPA. ${label}`,
    detail: {
      method: input.method,
      control_count: n,
      control_sum_cents: batch.control_sum_cents,
      note: note || null,
      screenshot_document_id: doc?.id ?? null,
      holds_posted: holdIds.length,
    },
  });
  await refreshCloseStatus(store, entity.id, batch.period);
  return updated;
}

// ---------------------------------------------------------------- fail, discard

/**
 * Close a batch that did not go through. Lines the run report (or the CPA)
 * marked done stay posted. Every other line's hold goes back to `approved`, so
 * it can be put in a new batch once the cause is sorted out.
 */
export async function failBatch(store: Store, user: SessionUser, batchId: ID, note: string): Promise<QboActionBatch> {
  const { batch, items, entity, label } = await loadBatch(store, batchId);
  if (batch.status === "draft") throw new Error("A draft has not been run. Discard it instead.");
  if (!BATCH_RUNNABLE.includes(batch.status)) throw new Error("This batch is already closed.");
  const reason = cleanNote(note);
  if (!reason) throw new Error("Say what went wrong, so the next batch does not repeat it.");

  let posted = 0;
  let returned = 0;
  for (const item of items) {
    if (!item.hold_item_id) continue;
    if (item.status === "done") {
      await store.update("hold_items", item.hold_item_id, { status: "posted" });
      posted += 1;
    } else {
      await store.update("hold_items", item.hold_item_id, { status: "approved" });
      returned += 1;
    }
  }
  const outcome = `${plural(posted, "line")} recorded as posted, ${plural(returned, "line")} returned to Approved for a new batch.`;
  const updated = await store.update("qbo_action_batches", batch.id, {
    status: "failed",
    verification_note: `Failed: ${reason} ${outcome}`,
  });

  await audit(store, user, {
    action: "batch.fail",
    subject_type: "qbo_action_batch",
    subject_id: batch.id,
    client_id: entity.client_id,
    entity_id: entity.id,
    summary: `Batch ${batch.batch_no} marked Failed, ${label}: ${reason} ${outcome}`,
    detail: { note: reason, lines_posted: posted, lines_returned: returned },
  });
  await refreshCloseStatus(store, entity.id, batch.period);
  return updated;
}

/**
 * Throw away a draft. A draft and its lines are derived from the approved holds
 * and were never released, so they are removed and the holds go back to
 * `approved`. The decisions on the holds are untouched.
 */
export async function discardDraftBatch(store: Store, user: SessionUser, batchId: ID): Promise<void> {
  const { batch, items, entity, label } = await loadBatch(store, batchId);
  if (batch.status !== "draft") throw new Error("Only a draft can be discarded. Mark a released batch failed instead.");

  for (const item of items) {
    if (item.hold_item_id) await store.update("hold_items", item.hold_item_id, { status: "approved" });
  }
  await store.remove("qbo_action_items", { batch_id: batch.id });
  await store.remove("qbo_action_batches", { id: batch.id });

  await audit(store, user, {
    action: "batch.discard",
    subject_type: "qbo_action_batch",
    subject_id: batch.id,
    client_id: entity.client_id,
    entity_id: entity.id,
    summary: `Discarded draft batch ${batch.batch_no}, ${label}: ${plural(items.length, "line")} returned to Approved`,
    detail: { control_count: batch.control_count, control_sum_cents: batch.control_sum_cents },
  });
  await refreshCloseStatus(store, entity.id, batch.period);
}

// ---------------------------------------------------------------- reconciliation

export interface ReconStatusInput {
  /** The Difference the QBO Reconcile screen showed, as the CPA typed it. Required to verify. */
  difference_cents?: number | null;
  note?: string | null;
  screenshot?: ScreenshotInput | null;
  /** The CPA's confirmation that QBO finished with no adjustment entry. Required to verify at $0.00. */
  no_adjustment?: boolean;
}

/**
 * Move an account's reconciliation along: Ready, In Progress, Verified in QBO.
 *
 * Ready is only offered when the tie-out has run with nothing unexplained, no
 * hold is pending and every approved line has been posted and verified.
 * Verifying needs the Difference the CPA read off the QBO screen: only exactly
 * $0.00 verifies. Any other figure is recorded in the note and the
 * reconciliation stays in progress. Nothing here can force a zero.
 */
export async function setReconStatus(
  store: Store,
  user: SessionUser,
  accountPeriodId: ID,
  status: ReconStatus,
  input: ReconStatusInput = {},
): Promise<AccountPeriod> {
  const ap = await store.get("account_periods", accountPeriodId);
  if (!ap) throw new Error("That account and month could not be found.");
  const account = await store.get("accounts", ap.account_id);
  const entity = account ? await store.get("entities", account.entity_id) : null;
  if (!account || !entity) throw new Error("That account could not be found.");
  if (account.is_excluded || entity.is_excluded) throw new Error("This account is excluded and is not reconciled here.");
  if (ap.recon_status === "verified") throw new Error("This reconciliation is already verified in QBO.");

  const label = `${accountLabel(entity, account)}, ${periodLabel(ap.period)}`;
  const now = new Date().toISOString();
  const note = cleanNote(input.note);
  const common = { client_id: entity.client_id, entity_id: entity.id, subject_type: "account_period", subject_id: ap.id };

  if (status === "not_ready") {
    const updated = await store.update("account_periods", ap.id, { recon_status: "not_ready", updated_at: now });
    await audit(store, user, { ...common, action: "recon.status", summary: `Reconciliation set back to ${RECON_STATUS_LABEL.not_ready}: ${label}` });
    await refreshCloseStatus(store, entity.id, ap.period);
    return updated;
  }

  const [holds, batches] = await Promise.all([
    store.list("hold_items", { where: { account_id: account.id, period: ap.period } }),
    store.list("qbo_action_batches", { where: { account_id: account.id, period: ap.period } }),
  ]);
  const readiness = reconReadiness(ap, holds, batches);
  if (!readiness.ready) {
    throw new Error(`This account is not ready to reconcile. ${readiness.reasons.join(" ")}`);
  }

  if (status === "ready" || status === "in_progress") {
    if (status === "in_progress" && ap.recon_status === "not_ready") {
      throw new Error("Mark the reconciliation Ready first.");
    }
    const updated = await store.update("account_periods", ap.id, {
      recon_status: status,
      ...(note ? { recon_note: note } : {}),
      updated_at: now,
    });
    await audit(store, user, {
      ...common,
      action: "recon.status",
      summary: `Reconciliation marked ${RECON_STATUS_LABEL[status]}: ${label}`,
      detail: note ? { note } : null,
    });
    await refreshCloseStatus(store, entity.id, ap.period);
    return updated;
  }

  // ---- verified
  if (ap.recon_status === "not_ready") throw new Error("Mark the reconciliation Ready first.");
  const difference = input.difference_cents;
  if (difference === null || difference === undefined || !Number.isInteger(difference)) {
    throw new Error("Type the Difference exactly as QBO shows it, for example 0.00.");
  }
  if (difference === 0 && !input.no_adjustment) {
    throw new Error("Confirm that QBO finished with no adjustment entry. A reconciliation closed with an adjustment is never verified here.");
  }
  const doc = input.screenshot ? await storeScreenshot(store, user, { entity, account, period: ap.period }, input.screenshot) : null;

  if (difference !== 0) {
    // Not $0.00: the figure is recorded, the reconciliation is not verified. Nothing is plugged.
    const updated = await store.update("account_periods", ap.id, {
      recon_status: "in_progress",
      recon_note: reconDifferenceNote(difference, note),
      recon_document_id: doc?.id ?? ap.recon_document_id,
      updated_at: now,
    });
    await audit(store, user, {
      ...common,
      action: "recon.status",
      summary: `Reconciliation not verified, QBO showed a Difference of ${formatUsd(difference)}: ${label}. Stays In Progress.`,
      detail: { difference_cents: difference, note: note || null, screenshot_document_id: doc?.id ?? null },
    });
    await refreshCloseStatus(store, entity.id, ap.period);
    return updated;
  }

  // The database refuses a verified reconciliation with anything unexplained. So does this.
  if (ap.unexplained_cents !== 0) throw new Error("The tie-out is not fully explained, so this reconciliation cannot be verified.");

  const register = await store.list("qbo_transactions", { where: { account_id: account.id, period: ap.period } });
  const basis = `QBO Reconcile showed a Difference of $0.00 with no adjustment. Typed by ${user.name}.`;
  const updated = await store.update("account_periods", ap.id, {
    recon_status: "verified",
    recon_verified_at: now,
    recon_verified_by: user.name,
    recon_note: note ? `${basis} ${note}` : basis,
    recon_document_id: doc?.id ?? ap.recon_document_id,
    // Fingerprint of the register as reconciled, for the closed-period drift detector.
    qbo_fingerprint: fingerprintRegister(register),
    updated_at: now,
  });
  // The same rows, kept as a file so a later drift alert can name the rows that changed.
  const snapshotStored = await storeRegisterSnapshot(store, entity.id, ap.id, now, register);
  await audit(store, user, {
    ...common,
    action: "recon.status",
    summary: `Reconciliation verified in QBO at $0.00 difference, no adjustments: ${label}`,
    detail: {
      difference_cents: 0,
      note: note || null,
      screenshot_document_id: doc?.id ?? null,
      register_rows: register.length,
      register_snapshot_stored: snapshotStored,
    },
  });
  await refreshCloseStatus(store, entity.id, ap.period);
  return updated;
}

/**
 * Store the register as reconciled next to its fingerprint. The fingerprint alone
 * still detects a change to the closed month, so a failure here never blocks the
 * verification: it is recorded in the audit entry and the month stays verified.
 */
async function storeRegisterSnapshot(store: Store, entityId: ID, accountPeriodId: ID, verifiedAt: string, register: QboTransaction[]): Promise<boolean> {
  try {
    const snapshot = buildRegisterSnapshot(accountPeriodId, verifiedAt, register);
    await store.putFile(registerSnapshotPath(entityId, accountPeriodId), new TextEncoder().encode(JSON.stringify(snapshot)), REGISTER_SNAPSHOT_MIME);
    return true;
  } catch {
    return false;
  }
}
