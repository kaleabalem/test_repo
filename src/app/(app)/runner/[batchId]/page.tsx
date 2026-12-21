import { ArrowLeft, CircleAlert, FileClock, ShieldCheck } from "lucide-react";
import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";

import { Callout } from "@/components/app/pill";
import { loadWorkspace } from "@/lib/data";
import { db } from "@/lib/db";
import { BATCH_RUNNABLE, batchToJson, buildChromePrompt, payeeRule, signedDecimal } from "@/lib/engine/chrome";
import { formatTimestamp, formatUsd, maskAccount, periodLabel, plural } from "@/lib/format";
import { cn } from "@/lib/utils";

import { CopyButton } from "../copy-button";
import { BatchStatusPill, ItemStatusPill } from "../status";
import { BatchActions, FailBatch, PromptBlock } from "./batch-actions";
import { VerifyPanel, type VerifyLine } from "./verify-panel";

export const metadata: Metadata = { title: "Batch runner" };

const BATCH_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * The runner view of one batch: the page Claude for Chrome reads and the CPA
 * verifies against. Every line row carries its exact match criteria and target
 * as data attributes, and the same values in plain view.
 */
export default async function BatchRunnerPage({ params }: { params: Promise<{ batchId: string }> }) {
  const { batchId } = await params;
  if (!BATCH_ID.test(batchId)) notFound();

  const ws = await loadWorkspace();
  const store = await db();
  const batch = await store.get("qbo_action_batches", batchId);
  if (!batch) notFound();

  // One batch is one account of one entity. A batch that does not line up is not shown at all.
  const entity = ws.registry.entityById.get(batch.entity_id);
  const account = ws.registry.accountById.get(batch.account_id);
  if (!entity || !account || account.entity_id !== entity.id) notFound();

  const [items, doc] = await Promise.all([
    store.list("qbo_action_items", { where: { batch_id: batch.id, entity_id: entity.id }, orderBy: "seq" }),
    batch.verification_document_id ? store.get("documents", batch.verification_document_id) : null,
  ]);

  const tz = ws.settings.timezone;
  const stamp = (ts: string | null) => (ts ? formatTimestamp(ts, tz) : "");
  const json = batchToJson({ batch, items, entity, account });
  const itemBySeq = new Map(items.map((i) => [i.seq, i]));
  const runnable = BATCH_RUNNABLE.includes(batch.status);
  // The prompt and the export exist only for a batch the CPA approved.
  const prompt = runnable ? buildChromePrompt({ batch, items, entity, account }) : null;
  const exportHref = batch.status === "draft" || batch.status === "failed" ? null : `/api/export/batch/${batch.id}`;

  const company = json.qbo_company;
  const accountName = json.account.qbo_account_name;
  const masked = maskAccount(account.account_mask);
  const itemSum = items.reduce((s, i) => s + i.match_amount_cents, 0);
  const intact = items.length === batch.control_count && itemSum === batch.control_sum_cents;
  const done = items.filter((i) => i.status === "done").length;

  const verifyLines: VerifyLine[] = json.lines.map((l) => ({
    id: itemBySeq.get(l.seq)?.id ?? String(l.seq),
    seq: l.seq,
    date: l.match_date_qbo,
    amount: `${l.qbo_column} ${l.qbo_amount}`,
    description: l.description,
    category: l.splits.length > 0 ? `a split of ${plural(l.splits.length, "line")}` : l.target_category,
  }));

  return (
    <>
      <Link
        href="/runner"
        className="mb-3 inline-flex items-center gap-1 text-xs font-medium text-muted-foreground hover:text-foreground focus-visible:underline focus-visible:outline-none"
      >
        <ArrowLeft className="size-3.5" />
        Chrome Runner
      </Link>

      <div className="mb-4 flex flex-col gap-2 sm:flex-row sm:items-end sm:justify-between">
        <div className="min-w-0">
          <div className="mb-1 text-xs font-medium text-muted-foreground">
            {entity.name}, {periodLabel(batch.period, { long: true })}
          </div>
          <h1 className="flex flex-wrap items-center gap-x-3 gap-y-1 text-2xl font-semibold tracking-tight">
            Batch {batch.batch_no}
            <BatchStatusPill status={batch.status} />
          </h1>
          <p className="mt-1 text-sm text-muted-foreground">
            {account.name} <span className="num">{masked}</span>. {plural(batch.control_count, "line")} to categorize in QBO, in the For
            Review tab of this account.
          </p>
        </div>
      </div>

      <dl
        className="card-surface grid grid-cols-2 gap-x-6 gap-y-3 p-4 text-sm lg:grid-cols-5"
        data-batch-header
        data-batch-id={batch.id}
        data-qbo-company={company}
        data-account={accountName}
        data-account-mask={masked}
        data-control-count={batch.control_count}
        data-control-sum={signedDecimal(batch.control_sum_cents)}
      >
        <div>
          <dt className="text-xs text-muted-foreground">QBO company</dt>
          <dd className="mt-0.5 font-semibold">{company}</dd>
        </div>
        <div>
          <dt className="text-xs text-muted-foreground">Account in QBO</dt>
          <dd className="mt-0.5 font-semibold">{accountName}</dd>
          <dd className="text-xs text-muted-foreground">
            {account.name} <span className="num">{masked}</span>
          </dd>
        </div>
        <div>
          <dt className="text-xs text-muted-foreground">Where to work</dt>
          <dd className="mt-0.5 font-medium">{json.where}</dd>
        </div>
        <div>
          <dt className="text-xs text-muted-foreground">Control totals</dt>
          <dd className="mt-0.5 font-semibold">
            <span className="num">{batch.control_count}</span> {batch.control_count === 1 ? "line" : "lines"},{" "}
            <span className="num">{formatUsd(batch.control_sum_cents)}</span>
          </dd>
          <dd className="text-xs text-muted-foreground">
            Signed sum <span className="num">{signedDecimal(batch.control_sum_cents)}</span>
          </dd>
        </div>
        <div className="col-span-2 lg:col-span-1">
          <dt className="text-xs text-muted-foreground">Batch id</dt>
          <dd className="mt-0.5 font-mono text-xs break-all">{batch.id}</dd>
          <dd className="text-xs text-muted-foreground">
            {batch.approved_by ? `Approved by ${batch.approved_by}, ${stamp(batch.approved_at)}` : "Not approved yet"}
          </dd>
        </div>
      </dl>

      <div className="mt-4 space-y-4">
        {!intact ? (
          <Callout tone="bad" icon={<CircleAlert />} title="The control totals do not agree with the lines of this batch">
            The batch says {plural(batch.control_count, "line")} and {formatUsd(batch.control_sum_cents)}. Its lines are{" "}
            {plural(items.length, "line")} and {formatUsd(itemSum)}. Do not run it.{" "}
            {batch.status === "draft" ? "Discard it and create the batch again." : "Mark it failed and create the batch again."}
          </Callout>
        ) : null}

        {batch.status === "draft" ? (
          <Callout tone="ai" icon={<FileClock />} title="Draft, not released">
            Check each line below against your decision. Approving releases the Claude for Chrome prompt and the JSON export. Until then
            nothing can be run.
          </Callout>
        ) : null}
        {batch.status === "verified" ? (
          <Callout tone="ok" icon={<ShieldCheck />} title="Verified in QBO">
            {batch.verified_by ? `By ${batch.verified_by}` : "Verified"}
            {batch.verified_at ? `, ${stamp(batch.verified_at)}` : ""}. {batch.verification_note}
            {doc ? <span className="mt-1 block text-xs">Screenshot on file: <a href={`/api/documents/${doc.id}`} className="underline underline-offset-2">{doc.file_name}</a></span> : null}
          </Callout>
        ) : null}
        {batch.status === "failed" ? (
          <Callout tone="bad" icon={<CircleAlert />} title="Failed">
            {batch.verification_note ?? "This batch was marked failed."}
          </Callout>
        ) : null}

        <BatchActions batchId={batch.id} status={batch.status} prompt={prompt} exportHref={exportHref} />

        <section className="card-surface overflow-hidden">
          <header className="flex flex-wrap items-center justify-between gap-2 border-b border-border px-4 py-3">
            <div>
              <h2 className="text-sm font-semibold">Lines in this batch</h2>
              <p className="mt-0.5 text-xs text-muted-foreground">
                Date and amount are shown as QBO shows them. Do only these lines, in this order.
              </p>
            </div>
            <span className="text-xs text-muted-foreground">
              <span className="num text-foreground">{done}</span> of <span className="num text-foreground">{items.length}</span> done
            </span>
          </header>
          <div className="scroll-thin overflow-x-auto">
            <table
              id="zema-batch-lines"
              className="w-full min-w-[1080px] table-fixed border-collapse text-[13px] text-foreground"
              data-batch-id={batch.id}
              data-batch-no={batch.batch_no}
              data-batch-status={batch.status}
              data-qbo-company={company}
              data-account={accountName}
              data-account-mask={masked}
              data-period={batch.period}
              data-control-count={batch.control_count}
              data-control-sum={signedDecimal(batch.control_sum_cents)}
            >
              <thead>
                <tr className="border-b-2 border-foreground/15 bg-muted/60 text-left text-xs font-semibold">
                  <th scope="col" className="w-10 px-3 py-2.5">
                    #
                  </th>
                  <th scope="col" className="w-[92px] px-3 py-2.5">
                    Date
                  </th>
                  <th scope="col" className="w-[104px] px-3 py-2.5 text-right">
                    Amount
                  </th>
                  <th scope="col" className="w-[196px] px-3 py-2.5">
                    Bank description
                  </th>
                  <th scope="col" className="w-[168px] px-3 py-2.5">
                    Target category
                  </th>
                  <th scope="col" className="px-3 py-2.5">
                    Memo to paste
                  </th>
                  <th scope="col" className="w-[112px] px-3 py-2.5">
                    Vendor/Payee
                  </th>
                  <th scope="col" className="w-[124px] px-3 py-2.5">
                    Status
                  </th>
                </tr>
              </thead>
              <tbody>
                {json.lines.map((line) => {
                  const item = itemBySeq.get(line.seq);
                  const rule = payeeRule({ payee_blank: line.payee_blank, payee: line.payee });
                  return (
                    <tr
                      key={line.seq}
                      className="border-b border-border align-top last:border-b-0"
                      data-seq={line.seq}
                      data-batch-id={batch.id}
                      data-qbo-company={company}
                      data-account={accountName}
                      data-account-mask={masked}
                      data-match-date={line.match_date_qbo}
                      data-match-date-iso={line.match_date}
                      data-match-amount={line.match_amount}
                      data-qbo-column={line.qbo_column}
                      data-qbo-amount={line.qbo_amount}
                      data-match-description={line.description}
                      data-target-category={line.splits.length > 0 ? "Split" : line.target_category}
                      data-memo={line.memo}
                      data-payee-blank={line.payee_blank ? "true" : "false"}
                      data-payee={line.payee ?? ""}
                      data-splits={line.splits.length > 0 ? JSON.stringify(line.splits) : undefined}
                      data-status={line.status}
                    >
                      <td className="num px-3 py-3 font-semibold">{line.seq}</td>
                      <td className="num px-3 py-3 font-medium">{line.match_date_qbo}</td>
                      <td className="px-3 py-3 text-right">
                        <div className="num font-semibold">{line.qbo_amount}</div>
                        <div className={cn("text-xs", line.qbo_column === "Received" ? "text-ok" : "text-muted-foreground")}>
                          {line.qbo_column}
                        </div>
                      </td>
                      <td className="px-3 py-3 font-medium break-words">{line.description}</td>
                      <td className="px-3 py-3">
                        {line.splits.length > 0 ? (
                          <>
                            <div className="font-semibold">Split into {plural(line.splits.length, "line")}</div>
                            <ul className="mt-1 space-y-1 text-xs">
                              {line.splits.map((s, k) => (
                                <li key={k}>
                                  <span className="font-medium">{s.category}</span> <span className="num">{formatUsd(s.amount_cents)}</span>
                                  {s.memo ? <span className="block text-muted-foreground">{s.memo}</span> : null}
                                </li>
                              ))}
                            </ul>
                          </>
                        ) : (
                          <span className="font-semibold">{line.target_category}</span>
                        )}
                      </td>
                      <td className="px-3 py-3">
                        <div className="flex items-start gap-1.5">
                          <code className="min-w-0 flex-1 rounded-md border border-border bg-muted/50 px-2 py-1 font-mono text-xs leading-relaxed break-words">
                            {line.memo}
                          </code>
                          <CopyButton text={line.memo} label={`Copy the memo for line ${line.seq}`} variant="ghost" size="icon-sm" />
                        </div>
                      </td>
                      <td className="px-3 py-3" title={rule}>
                        {line.payee_blank || !line.payee ? (
                          <span className="font-medium">Leave blank</span>
                        ) : (
                          <>
                            <span className="text-xs text-muted-foreground">Select</span>
                            <div className="font-medium">{line.payee}</div>
                          </>
                        )}
                      </td>
                      <td className="px-3 py-3">
                        <ItemStatusPill status={line.status} note={item?.note} />
                        {item?.note ? (
                          <div className={cn("mt-1 text-xs", line.status === "done" ? "text-muted-foreground" : "text-bad")}>{item.note}</div>
                        ) : null}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
              <tfoot>
                <tr className="border-t-2 border-foreground/15 bg-muted/40 text-xs font-semibold">
                  <td className="px-3 py-2.5" colSpan={2}>
                    Control totals
                  </td>
                  <td className="num px-3 py-2.5 text-right">{formatUsd(batch.control_sum_cents)}</td>
                  <td className="px-3 py-2.5 font-medium text-muted-foreground" colSpan={5}>
                    {plural(batch.control_count, "line")}. Spent counts as negative, Received as positive.
                  </td>
                </tr>
              </tfoot>
            </table>
          </div>
        </section>

        {prompt ? <PromptBlock prompt={prompt} /> : null}

        {runnable ? (
          <>
            <VerifyPanel batchId={batch.id} controlCount={batch.control_count} controlSumCents={batch.control_sum_cents} lines={verifyLines} />
            <FailBatch batchId={batch.id} />
          </>
        ) : null}
      </div>
    </>
  );
}
