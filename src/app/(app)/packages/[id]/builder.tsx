"use client";

import { CircleAlert, CircleCheck, Download, Lock, Mail, Paperclip, Plus, Send, Sparkles, X } from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";

import { Section } from "@/components/app/page-header";
import { Callout, Pill, TONE } from "@/components/app/pill";
import { StatusPill } from "@/components/app/status-pill";
import { useAction } from "@/components/app/use-action";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import type { PackageSections } from "@/lib/db/types";
import { STATUS_LABEL } from "@/lib/engine/close";
import { checkBullet } from "@/lib/engine/commentary";
import { composePackageBody, PACKAGE_SECTIONS, sendBlockers } from "@/lib/engine/reports";
import { clientSafe, formatTimestamp, formatUsd, hasEmDash, noEmDash, periodLabel, plural, redactSensitive } from "@/lib/format";
import type { PackageData, PackagePatch } from "@/lib/services/packages";
import { cn } from "@/lib/utils";

import { regenerateCommentaryAction, savePackageAction, sendPackageAction } from "../actions";
import { PackagePreview } from "./preview";
import { TrendChart } from "./trend-chart";

const MAX_BULLETS = 5;
const MAX_BULLET_CHARS = 600;
const EMAIL = /^[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]+$/;

/** The same cleaning the server applies, so the preview shows what will be stored. */
const cleanBullet = (b: string) => noEmDash(b).replace(/\s+/g, " ").trim();
const cleanBullets = (bs: string[]) => bs.map(cleanBullet).filter(Boolean);
const recipients = (text: string) => [...new Set(text.split(/[,;\s]+/).map((s) => s.trim().toLowerCase()).filter(Boolean))];
const cleanSubject = (s: string) => noEmDash(s).replace(/\s+/g, " ").trim();
const cleanBody = (s: string) => noEmDash(s).replace(/\r\n/g, "\n").trim();
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

interface Draft {
  sections: PackageSections;
  bullets: string[];
  to: string;
  cc: string;
  subject: string;
  body: string;
}

const SOURCE_LABEL = { claude: "Claude", rules: "Rules engine", manual: "Edited by hand" } as const;

export function PackageBuilder({ data }: { data: PackageData }) {
  const { pkg } = data;
  const locked = pkg.status === "sent";
  const month = periodLabel(data.period, { long: true });

  const initial: Draft = {
    sections: pkg.sections,
    bullets: pkg.commentary,
    to: pkg.to_emails.join(", "),
    cc: pkg.cc_emails.join(", "),
    subject: pkg.subject,
    body: pkg.body,
  };
  const [draft, setDraft] = useState<Draft>(initial);
  /** What the server holds. A field differs from it only until the next save. */
  const [saved, setSaved] = useState<Draft>(initial);
  const [source, setSource] = useState(pkg.commentary_source);
  const [note, setNote] = useState<string | null>(null);
  const [failedPatch, setFailedPatch] = useState<string | null>(null);
  /** Which send the open dialog is for. The two are different acts and are never mixed in one click. */
  const [confirming, setConfirming] = useState<"final" | "preliminary" | null>(null);
  const [asPreliminary, setAsPreliminary] = useState(false);

  const { pending: saving, run: runSave } = useAction();
  const { pending: working, run } = useAction();

  const set = <K extends keyof Draft>(key: K, value: Draft[K]) => setDraft((d) => ({ ...d, [key]: value }));

  // ---------------------------------------------------------------- what can be saved

  const bullets = useMemo(() => cleanBullets(draft.bullets), [draft.bullets]);
  const toList = useMemo(() => recipients(draft.to), [draft.to]);
  const ccList = useMemo(() => recipients(draft.cc).filter((e) => !toList.includes(e)), [draft.cc, toList]);
  const badAddresses = useMemo(() => [...toList, ...recipients(draft.cc)].filter((e) => !EMAIL.test(e)), [toList, draft.cc]);
  const bulletProblem =
    bullets.length === 0
      ? pkg.commentary.length === 0 && draft.bullets.every((b) => !b.trim())
        ? null // Nothing written yet. Not an error until the CPA tries to send.
        : "Keep at least one commentary bullet."
      : bullets.length > MAX_BULLETS
        ? `The commentary holds at most ${MAX_BULLETS} bullets.`
        : bullets.some((b) => b.length > MAX_BULLET_CHARS)
          ? `Keep each bullet under ${MAX_BULLET_CHARS} characters.`
          : null;

  /** The fields that differ from the server and are valid enough to save. */
  const pending = useMemo(() => {
    const patch: PackagePatch = {};
    const next: Draft = { ...saved };
    if (!same(draft.sections, saved.sections)) {
      patch.sections = draft.sections;
      next.sections = draft.sections;
    }
    if (bullets.length > 0 && !bulletProblem && !same(bullets, cleanBullets(saved.bullets))) {
      patch.commentary = bullets;
      next.bullets = draft.bullets;
    }
    if (badAddresses.length === 0) {
      if (!same(toList, recipients(saved.to))) {
        patch.to = toList.join(", ");
        next.to = draft.to;
      }
      if (!same(recipients(draft.cc), recipients(saved.cc))) {
        patch.cc = recipients(draft.cc).join(", ");
        next.cc = draft.cc;
      }
    }
    if (cleanSubject(draft.subject) !== cleanSubject(saved.subject)) {
      patch.subject = draft.subject;
      next.subject = draft.subject;
    }
    if (cleanBody(draft.body) !== cleanBody(saved.body)) {
      patch.body = draft.body;
      next.body = draft.body;
    }
    return Object.keys(patch).length > 0 ? { patch, next, key: JSON.stringify(patch) } : null;
  }, [draft, saved, bullets, bulletProblem, badAddresses, toList]);

  /** Edits that cannot be saved as they stand. The package on the server does not have them, so sending waits. */
  const held = [bulletProblem, badAddresses.length > 0 ? `These addresses do not look right: ${badAddresses.join(", ")}` : null].filter(
    (x): x is string => Boolean(x),
  );

  const saveNow = useCallback(
    (): Promise<boolean> =>
      new Promise((resolve) => {
        if (locked || !pending) return resolve(true);
        const { patch, next, key } = pending;
        runSave(() => savePackageAction(pkg.id, patch), {
          silent: true,
          onDone: (res) => {
            setSaved(next);
            setFailedPatch(null);
            if (res) setSource(res.commentary_source);
            resolve(true);
          },
          onError: () => {
            setFailedPatch(key);
            resolve(false);
          },
        });
      }),
    [locked, pending, pkg.id, runSave],
  );

  // Save a moment after the last edit. A save that failed is not retried until the edit changes.
  useEffect(() => {
    if (locked || saving || working || !pending || pending.key === failedPatch) return;
    const timer = setTimeout(() => void saveNow(), 900);
    return () => clearTimeout(timer);
  }, [locked, saving, working, pending, failedPatch, saveNow]);

  // ---------------------------------------------------------------- commentary

  const editBullet = (i: number, value: string) => {
    set(
      "bullets",
      draft.bullets.map((b, j) => (j === i ? value : b)),
    );
    setNote(null);
  };
  const removeBullet = (i: number) => {
    set(
      "bullets",
      draft.bullets.filter((_, j) => j !== i),
    );
    setNote(null);
  };
  const addBullet = () => set("bullets", [...draft.bullets, ""]);

  /** The stored source, or "manual" as soon as the bullets differ from what is stored: saving them makes it so. */
  const shownSource = locked || same(bullets, cleanBullets(saved.bullets)) ? source : "manual";
  const checks = draft.bullets.map((b) => checkBullet(cleanBullet(b), data.figures));
  const flagged = checks.filter((c, i) => draft.bullets[i].trim() && !c.ok).length;

  const regenerate = () => {
    void (async () => {
      if (!(await saveNow())) return;
      run(() => regenerateCommentaryAction(pkg.id), {
        onDone: (res) => {
          if (!res) return;
          setDraft((d) => ({ ...d, bullets: res.bullets }));
          setSaved((s) => ({ ...s, bullets: res.bullets }));
          setSource(res.source);
          setNote(res.note);
        },
      });
    })();
  };

  // ---------------------------------------------------------------- send

  const unreconciled = data.readiness.unreconciled;
  const needsPreliminary = !locked && unreconciled.length > 0;
  const blockers = locked
    ? []
    : [
        ...held,
        ...sendBlockers({
          period: data.period,
          to: toList,
          subject: draft.subject,
          body: draft.body,
          commentary: bullets,
          sections: draft.sections,
          sectionHasData: data.sectionHasData,
        }),
      ];
  const bodyAsSent = locked ? (data.emailLog?.body ?? pkg.body) : clientSafe(composePackageBody(cleanBody(draft.body), unreconciled.length));
  const outOfBalance =
    draft.sections.balance_sheet &&
    (data.combinedView
      ? data.combinedView.balance_sheet.has_data && !data.combinedView.balance_sheet.balanced
      : data.balanceSheet.has_data && !data.balanceSheet.balanced);
  const balanceDifference = data.combinedView ? data.combinedView.balance_sheet.difference.combined_cents : data.balanceSheet.difference_cents;

  const openDialog = (kind: "final" | "preliminary") => {
    // The tick is asked for again on every preliminary send.
    setAsPreliminary(false);
    setConfirming(kind);
  };
  const closeDialog = () => {
    setConfirming(null);
    setAsPreliminary(false);
  };
  const send = () => {
    const preliminarySend = confirming === "preliminary";
    void (async () => {
      if (!(await saveNow())) return;
      run(() => sendPackageAction(pkg.id, preliminarySend), { onDone: closeDialog });
    })();
  };

  const pdfHref = `/api/packages/${pkg.id}/pdf?download=1`;
  const download = (e: React.MouseEvent<HTMLAnchorElement>) => {
    if (locked || !pending) return;
    // The PDF is rendered from the saved package, so unsaved edits are saved first.
    e.preventDefault();
    void saveNow().then((ok) => {
      if (!ok) return;
      // A file download, not a page: follow the same link the button carries.
      const link = document.createElement("a");
      link.href = pdfHref;
      link.click();
    });
  };

  const allSent = data.close.length > 0 && data.close.every((c) => c.status === "package_sent");
  const simulated = data.emailLog?.status === "simulated";
  const saveState = locked ? null : saving ? "Saving..." : held.length > 0 ? "Some edits are not saved yet" : pending ? "Unsaved changes" : "All changes saved";

  return (
    <div className="grid items-start gap-6 xl:grid-cols-[minmax(0,460px)_minmax(0,1fr)]" data-package-status={pkg.status}>
      {/* ------------------------------------------------------------ left: controls */}
      <div className="grid gap-4">
        {locked ? (
          <Callout tone="ok" icon={<Lock />} title="Final package sent. This package is locked.">
            <dl className="mt-1 grid gap-1 text-[13px]" data-sent-summary>
              <div>
                <dt className="inline text-muted-foreground">Sent: </dt>
                <dd className="num inline">{formatTimestamp(pkg.sent_at, data.timezone)}</dd>
              </div>
              <div>
                <dt className="inline text-muted-foreground">To: </dt>
                <dd className="font-mono inline break-all">{pkg.to_emails.join(", ")}</dd>
              </div>
              {pkg.cc_emails.length > 0 ? (
                <div>
                  <dt className="inline text-muted-foreground">CC: </dt>
                  <dd className="font-mono inline break-all">{pkg.cc_emails.join(", ")}</dd>
                </div>
              ) : null}
              <div>
                <dt className="inline text-muted-foreground">Approved by: </dt>
                <dd className="inline">{pkg.approved_by}</dd>
              </div>
              <div>
                <dt className="inline text-muted-foreground">Attachment: </dt>
                <dd className="font-mono inline break-all">{data.fileName}</dd>
              </div>
            </dl>
            {simulated ? (
              <p className="mt-2 text-[13px]">
                Recorded as a simulated send: no email provider is configured, so no email left the app. The record, the lock and the close status
                are the same as for a real send.
              </p>
            ) : null}
            <div className="mt-2 flex flex-wrap items-center gap-2 text-[13px]" data-close-after-send>
              {data.close.map((c) => (
                <span key={c.entity_id} className="inline-flex items-center gap-1.5">
                  {data.close.length > 1 ? <span className="text-muted-foreground">{c.short_name}</span> : null}
                  <StatusPill status={c.status} />
                </span>
              ))}
              <span>
                {allSent
                  ? `The ${month} close is marked complete.`
                  : `The package is on record as sent. The close shows ${STATUS_LABEL.package_sent} once every included account is reconciled to $0.00.`}
              </span>
            </div>
          </Callout>
        ) : null}

        <Section title="Sections" description="What the PDF carries, in print order.">
          <ul className="divide-y divide-border">
            {PACKAGE_SECTIONS.map(({ key, label, hint }) => {
              const on = draft.sections[key];
              const empty = !data.sectionHasData[key];
              return (
                <li key={key} className="flex items-start justify-between gap-3 px-4 py-2.5">
                  <label htmlFor={`section-${key}`} className="min-w-0 cursor-pointer">
                    <span className="block text-[13px] font-medium">{label}</span>
                    <span className="block text-xs text-muted-foreground">{hint}</span>
                    {empty ? (
                      <span className={cn("mt-1 block text-xs", on ? "text-bad" : "text-muted-foreground")}>
                        {on ? `No data for ${month}. Upload the report or switch this off.` : `No data for ${month}.`}
                      </span>
                    ) : null}
                  </label>
                  <Switch
                    id={`section-${key}`}
                    checked={on}
                    disabled={locked}
                    onCheckedChange={(v) => set("sections", { ...draft.sections, [key]: v })}
                    className="mt-0.5"
                  />
                </li>
              );
            })}
          </ul>
        </Section>

        <Section
          title="Executive commentary"
          description="3 to 5 bullets. Dollar figures are checked as you type."
          actions={
            // Nothing written yet has no author to name.
            <Pill
              tone={shownSource === "claude" ? "ai" : "idle"}
              className={draft.bullets.length === 0 ? "hidden" : undefined}
              data-commentary-source={shownSource}
            >
              {shownSource === "claude" ? <Sparkles className="size-3" aria-hidden /> : null}
              {SOURCE_LABEL[shownSource]}
            </Pill>
          }
        >
          <div className="grid gap-3 px-4 py-3">
            {draft.bullets.length === 0 ? (
              <p className="text-[13px] text-muted-foreground">
                {data.pnl.has_data
                  ? "No commentary yet. Add a bullet or regenerate."
                  : `No Profit and Loss is on file for ${month}, so no commentary was drafted. You can still write bullets by hand.`}
              </p>
            ) : null}
            {draft.bullets.map((b, i) => {
              const check = checks[i];
              const masked = redactSensitive(b) !== b;
              return (
                <div key={i} data-bullet={i}>
                  <div className="flex items-start gap-2">
                    <span className="num mt-2 w-4 shrink-0 text-right text-xs text-muted-foreground">{i + 1}</span>
                    <Textarea
                      value={b}
                      disabled={locked}
                      aria-label={`Commentary bullet ${i + 1}`}
                      aria-invalid={b.trim() !== "" && !check.ok}
                      onChange={(e) => editBullet(i, e.target.value)}
                      onBlur={() => {
                        if (hasEmDash(b)) editBullet(i, noEmDash(b));
                      }}
                      className="min-h-14 text-[13px] leading-relaxed md:text-[13px]"
                    />
                    {locked ? null : (
                      <Button
                        variant="ghost"
                        size="icon-sm"
                        aria-label={`Remove bullet ${i + 1}`}
                        disabled={bullets.length <= 1 && b.trim() !== ""}
                        onClick={() => removeBullet(i)}
                      >
                        <X />
                      </Button>
                    )}
                  </div>
                  {b.trim() !== "" && !check.ok ? (
                    <p className="mt-1 ml-6 flex items-start gap-1.5 text-xs text-bad" data-bullet-flag>
                      <CircleAlert className="mt-0.5 size-3 shrink-0" aria-hidden />
                      <span>
                        Not a figure in this package: <span className="num font-semibold">{check.unverified.join(", ")}</span>
                      </span>
                    </p>
                  ) : null}
                  {masked ? (
                    <p className="mt-1 ml-6 text-xs text-muted-foreground">Long identifiers are masked to their last four digits in the PDF.</p>
                  ) : null}
                </div>
              );
            })}

            {bullets.length > 0 ? (
              <p className={cn("flex items-start gap-1.5 text-xs", flagged > 0 ? "text-bad" : "text-ok")} data-commentary-check={flagged > 0 ? "flagged" : "ok"}>
                {flagged > 0 ? <CircleAlert className="mt-0.5 size-3 shrink-0" aria-hidden /> : <CircleCheck className="mt-0.5 size-3 shrink-0" aria-hidden />}
                {flagged > 0
                  ? `${plural(flagged, "bullet")} ${flagged === 1 ? "cites" : "cite"} an amount or a percentage that is not in the package.`
                  : "Every dollar figure in the commentary matches a figure in the package."}
              </p>
            ) : null}
            {bullets.length > 0 && bullets.length < 3 && !locked ? (
              <p className="text-xs text-muted-foreground">A package usually carries 3 to 5 bullets. This one has {bullets.length}.</p>
            ) : null}
            {bulletProblem ? <p className="text-xs text-bad">{bulletProblem}</p> : null}

            {note ? (
              <p className="rounded-md border border-ai-line bg-ai-soft px-3 py-2 text-xs text-foreground/80" data-commentary-note>
                {note}
              </p>
            ) : null}

            {locked ? null : (
              <div className="flex flex-wrap items-center gap-2">
                <Button variant="outline" size="sm" onClick={addBullet} disabled={draft.bullets.length >= MAX_BULLETS} data-action="add-bullet">
                  <Plus />
                  Add bullet
                </Button>
                <Button
                  size="sm"
                  onClick={regenerate}
                  disabled={working || saving || !data.pnl.has_data}
                  className={cn(TONE.ai.solid, "hover:bg-ai/90")}
                  data-action="regenerate"
                >
                  <Sparkles />
                  {working ? "Working..." : "Regenerate with Claude"}
                </Button>
                {!data.claudeConfigured ? (
                  <span className="text-xs text-muted-foreground">Claude is not configured here, so regenerating uses the rules engine.</span>
                ) : null}
              </div>
            )}
          </div>
        </Section>

        <Section title="Email" description={locked ? "As it was sent." : "Nothing is sent until you approve it below."}>
          <div className="grid gap-3 px-4 py-3">
            <div className="grid gap-1.5">
              <Label htmlFor="pkg-to">To</Label>
              <Input
                id="pkg-to"
                value={locked ? pkg.to_emails.join(", ") : draft.to}
                disabled={locked}
                onChange={(e) => set("to", e.target.value)}
                placeholder="name@example.com, name@example.com"
                className="num text-[13px] md:text-[13px]"
              />
            </div>
            <div className="grid gap-1.5">
              <Label htmlFor="pkg-cc">CC</Label>
              <Input
                id="pkg-cc"
                value={locked ? pkg.cc_emails.join(", ") : draft.cc}
                disabled={locked}
                onChange={(e) => set("cc", e.target.value)}
                placeholder="Optional"
                className="num text-[13px] md:text-[13px]"
              />
            </div>
            {badAddresses.length > 0 && !locked ? (
              <p className="text-xs text-bad">These addresses do not look right: {badAddresses.join(", ")}</p>
            ) : null}
            <div className="grid gap-1.5">
              <Label htmlFor="pkg-subject">Subject</Label>
              <Input
                id="pkg-subject"
                value={locked ? (data.emailLog?.subject ?? pkg.subject) : draft.subject}
                disabled={locked}
                onChange={(e) => set("subject", e.target.value)}
                className="text-[13px] md:text-[13px]"
              />
            </div>
            <div className="grid gap-1.5">
              <Label htmlFor="pkg-body">Body</Label>
              <Textarea
                id="pkg-body"
                value={locked ? bodyAsSent : draft.body}
                disabled={locked}
                onChange={(e) => set("body", e.target.value)}
                className="min-h-40 text-[13px] leading-relaxed md:text-[13px]"
              />
            </div>
            {needsPreliminary ? (
              <details className="rounded-lg border border-warn-line bg-warn-soft px-3 py-2 text-xs" data-preliminary-notice>
                <summary className="cursor-pointer font-semibold text-warn select-none">
                  {plural(unreconciled.length, "account")} not reconciled: a preliminary email will say the figures are preliminary
                </summary>
                <p className="mt-2 leading-relaxed whitespace-pre-wrap text-foreground/80">{bodyAsSent}</p>
              </details>
            ) : null}
            <dl className="grid gap-1.5 rounded-lg border border-border bg-muted/40 px-3 py-2 text-xs">
              <div className="flex items-start gap-2">
                <Paperclip className="mt-0.5 size-3.5 shrink-0 text-muted-foreground" aria-hidden />
                <dt className="sr-only">Attachment</dt>
                <dd className="font-mono min-w-0 break-all" data-attachment>
                  {data.fileName}
                </dd>
              </div>
              <div className="flex items-start gap-2">
                <Mail className="mt-0.5 size-3.5 shrink-0 text-muted-foreground" aria-hidden />
                <dt className="sr-only">Email provider</dt>
                <dd className="min-w-0" data-provider>
                  {locked
                    ? simulated
                      ? "Simulated (no email provider configured)"
                      : data.emailLog?.provider === "resend"
                        ? "Resend"
                        : data.providerLabel
                    : `Sends through: ${data.providerLabel}`}
                </dd>
              </div>
            </dl>
          </div>
        </Section>

        {data.preliminarySends.length > 0 ? (
          <Section
            title="Preliminary sends"
            description={
              locked
                ? "Copies that went to the client before the final package. Each one informed the client only."
                : "Each one informed the client only. The package is still a draft and the close is still open."
            }
          >
            <ul className="divide-y divide-border" data-preliminary-receipts>
              {data.preliminarySends.map((s, i) => (
                <li key={s.email_log_id ?? `${s.sent_at}:${i}`} className="grid gap-1 px-4 py-2.5 text-[13px]" data-preliminary-receipt>
                  <p>
                    <span className="font-medium">Preliminary sent </span>
                    <span className="font-mono text-xs font-medium">{formatTimestamp(s.sent_at, data.timezone)}</span>
                    <span> to </span>
                    <span className="font-mono text-xs [overflow-wrap:anywhere]">{s.to.join(", ")}</span>
                    {s.cc.length > 0 ? (
                      <>
                        <span>, cc </span>
                        <span className="font-mono text-xs [overflow-wrap:anywhere]">{s.cc.join(", ")}</span>
                      </>
                    ) : null}
                  </p>
                  <p className="text-xs text-muted-foreground">
                    Approved by {s.approved_by}. {plural(s.unreconciled_accounts, "account")} {s.unreconciled_accounts === 1 ? "was" : "were"} not
                    reconciled at the time.
                    {s.status === "simulated" ? " Simulated: no email provider is configured, so no email left the app." : ""}
                  </p>
                  {s.attachment ? (
                    <p className="flex flex-wrap items-center gap-x-2 text-xs text-muted-foreground">
                      <Paperclip className="size-3 shrink-0" aria-hidden />
                      {s.stored_copy && s.email_log_id ? (
                        <a
                          href={`/api/packages/${pkg.id}/pdf?preliminary=${encodeURIComponent(s.email_log_id)}&download=1`}
                          className="font-mono [overflow-wrap:anywhere] underline underline-offset-2 hover:text-foreground"
                          data-action="download-preliminary"
                        >
                          {s.attachment}
                        </a>
                      ) : (
                        <span className="font-mono [overflow-wrap:anywhere]">{s.attachment}</span>
                      )}
                    </p>
                  ) : null}
                </li>
              ))}
            </ul>
          </Section>
        ) : null}

        {locked ? null : (
          <Section
            title="Approve and send"
            description={
              needsPreliminary
                ? "The final send waits until every included account is reconciled. A preliminary copy can go out now."
                : "One explicit approval. The final send emails the PDF, locks the package and marks the close complete."
            }
          >
            <div className="grid gap-3 px-4 py-3">
              {blockers.length > 0 ? (
                <Callout tone="bad" icon={<CircleAlert />} title="Not ready to send">
                  <ul className="mt-1 grid list-disc gap-1 pl-4 text-[13px]" data-send-blockers>
                    {blockers.map((b) => (
                      <li key={b}>{b}</li>
                    ))}
                  </ul>
                </Callout>
              ) : null}
              {needsPreliminary ? (
                <Callout tone="warn" icon={<CircleAlert />} title={`${plural(unreconciled.length, "account")} not reconciled to $0.00`}>
                  <span className="text-[13px]" data-final-blocked>
                    {unreconciled.join(", ")}. The final package cannot go out until {unreconciled.length === 1 ? "it is" : "they are"} reconciled.
                    A preliminary package can go out now: it informs the client, is marked preliminary on the PDF cover and in the email, and
                    leaves this package a draft and the {month} close open.
                  </span>
                </Callout>
              ) : null}
              <div className="flex flex-wrap items-center justify-between gap-3">
                <span className="text-xs text-muted-foreground" data-save-state>
                  {saveState}
                </span>
                <div className="flex flex-wrap items-center justify-end gap-2">
                  {needsPreliminary ? (
                    <Button
                      variant="outline"
                      onClick={() => openDialog("preliminary")}
                      disabled={blockers.length > 0 || saving || working}
                      data-action="send-preliminary"
                    >
                      <Send />
                      Send Preliminary Package
                    </Button>
                  ) : null}
                  <Button
                    onClick={() => openDialog("final")}
                    disabled={needsPreliminary || blockers.length > 0 || saving || working}
                    title={needsPreliminary ? "Available once every included account is reconciled to $0.00" : undefined}
                    data-action="approve-send"
                  >
                    <Send />
                    Approve and Send Package
                  </Button>
                </div>
              </div>
            </div>
          </Section>
        )}
      </div>

      {/* ------------------------------------------------------------ right: preview */}
      <div className="grid min-w-0 gap-4">
        <section className="card-surface overflow-hidden">
          {data.trend.length >= 2 ? (
            <TrendChart points={data.trend} />
          ) : (
            <p className="px-4 py-3 text-[13px] text-muted-foreground" data-chart="none">
              {data.trend.length === 1
                ? `Only ${periodLabel(data.trend[0].period, { long: true })} has a Profit and Loss on file, so there is no month to month history to chart yet.`
                : `No Profit and Loss is on file for any month through ${month}, so there is no income and cost history to chart.`}
            </p>
          )}
        </section>

        <section className="card-surface overflow-hidden">
          <header className="flex flex-wrap items-center justify-between gap-2 border-b border-border px-4 py-3">
            <div className="min-w-0">
              <h2 className="text-sm font-semibold">Preview</h2>
              <p className="mt-0.5 text-xs text-muted-foreground">
                {locked
                  ? "Built from the reports on file now. Download PDF returns the file that was sent."
                  : "The same figures and wording as the PDF. Updates as you edit."}
              </p>
            </div>
            <Button asChild variant="outline" size="sm" data-action="download-pdf">
              <a href={pdfHref} onClick={download}>
                <Download />
                Download PDF
              </a>
            </Button>
          </header>
          <PackagePreview data={data} sections={locked ? pkg.sections : draft.sections} bullets={locked ? pkg.commentary : bullets.map(clientSafe)} />
        </section>
      </div>

      {/* ------------------------------------------------------------ confirmation */}
      {confirming ? (
        <Dialog open onOpenChange={(o) => (o || working ? null : closeDialog())}>
          <DialogContent className="max-h-[92dvh] overflow-y-auto sm:max-w-xl" data-dialog="send-package" data-send-kind={confirming}>
            <DialogHeader>
              <DialogTitle>{confirming === "preliminary" ? "Send a preliminary package?" : "Approve and send the final package?"}</DialogTitle>
              <DialogDescription>
                {confirming === "preliminary"
                  ? `${data.title}, ${month}. This emails the PDF, marked preliminary, to the client. It informs the client and nothing more: the package stays a draft you can keep editing, and the ${month} close stays open. The final package goes out later, once every account is reconciled.`
                  : `${data.title}, ${month}. This is the final send. It emails the PDF to the client, locks the package and marks the ${month} close complete. It cannot be unsent.`}
              </DialogDescription>
            </DialogHeader>

            <dl className="grid gap-2 rounded-lg border border-border px-3 py-2.5 text-[13px]">
              <div className="grid grid-cols-[84px_minmax(0,1fr)] gap-2">
                <dt className="text-muted-foreground">To</dt>
                <dd className="font-mono break-all" data-confirm-to>
                  {toList.join(", ")}
                </dd>
              </div>
              {ccList.length > 0 ? (
                <div className="grid grid-cols-[84px_minmax(0,1fr)] gap-2">
                  <dt className="text-muted-foreground">CC</dt>
                  <dd className="font-mono break-all">{ccList.join(", ")}</dd>
                </div>
              ) : null}
              <div className="grid grid-cols-[84px_minmax(0,1fr)] gap-2">
                <dt className="text-muted-foreground">Subject</dt>
                <dd>{clientSafe(cleanSubject(draft.subject))}</dd>
              </div>
              <div className="grid grid-cols-[84px_minmax(0,1fr)] gap-2">
                <dt className="text-muted-foreground">Attachment</dt>
                <dd className="font-mono break-all" data-confirm-attachment>
                  {data.fileName}
                </dd>
              </div>
              <div className="grid grid-cols-[84px_minmax(0,1fr)] gap-2">
                <dt className="text-muted-foreground">Provider</dt>
                <dd>{data.providerLabel}</dd>
              </div>
            </dl>

            <details className="rounded-lg border border-border px-3 py-2 text-[13px]">
              <summary className="cursor-pointer text-muted-foreground select-none hover:text-foreground">Email body as it will be sent</summary>
              <p className="mt-2 leading-relaxed whitespace-pre-wrap" data-confirm-body>
                {bodyAsSent}
              </p>
            </details>

            <div className="grid gap-2">
              {confirming === "preliminary" ? (
                <Callout tone="warn" icon={<CircleAlert />} title={`${plural(unreconciled.length, "account")} not reconciled to $0.00`}>
                  <p className="text-[13px]">{unreconciled.join(", ")}</p>
                  <label className="mt-2 flex cursor-pointer items-start gap-2 text-[13px] font-medium text-foreground">
                    <Checkbox
                      checked={asPreliminary}
                      onCheckedChange={(v) => setAsPreliminary(v === true)}
                      className="mt-0.5"
                      data-action="send-as-preliminary"
                    />
                    <span>
                      Send as preliminary. The PDF cover and the email body say the figures are preliminary. This informs the client and leaves the
                      close open. It does not mark the package sent or the close complete.
                    </span>
                  </label>
                </Callout>
              ) : (
                <Callout tone="ok" icon={<CircleCheck />} title="Every included account is reconciled to $0.00">
                  <span className="text-[13px]" data-final-effect>
                    Sending marks this package sent, locks it and marks the {month} close complete
                    {data.close.length > 1 ? ` for ${data.close.map((c) => c.short_name).join(", ")}` : ""}.
                    {data.preliminarySends.length > 0
                      ? ` ${plural(data.preliminarySends.length, "preliminary copy", "preliminary copies")} already went to the client. This is the final package.`
                      : ""}
                  </span>
                </Callout>
              )}
              {outOfBalance ? (
                <Callout tone="bad" icon={<CircleAlert />} title="The balance sheet is out of balance">
                  <span className="text-[13px]">
                    Assets less liabilities and equity is <span className="num font-semibold">{formatUsd(balanceDifference)}</span>. The PDF prints
                    that difference as it is.
                  </span>
                </Callout>
              ) : null}
              {flagged > 0 ? (
                <Callout tone="bad" icon={<CircleAlert />} title="The commentary cites a figure that is not in the package">
                  <span className="text-[13px]">
                    {plural(flagged, "bullet")} {flagged === 1 ? "has" : "have"} an amount or a percentage the package does not contain. Check{" "}
                    {flagged === 1 ? "it" : "them"} before sending.
                  </span>
                </Callout>
              ) : null}
              {data.readiness.unclassified_cents !== 0 ? (
                <p className="text-xs text-muted-foreground">
                  <span className="num">{formatUsd(data.readiness.unclassified_cents)}</span> is still unclassified in{" "}
                  {plural(data.readiness.unclassified_count, "held item")}.
                </p>
              ) : null}
              {data.providerLabel.startsWith("Simulated") ? (
                <p className="text-xs text-muted-foreground">
                  No email provider is configured, so this is recorded as a simulated send and no email leaves the app.
                </p>
              ) : null}
            </div>

            <DialogFooter>
              <Button variant="outline" onClick={closeDialog} disabled={working}>
                Cancel
              </Button>
              <Button
                onClick={send}
                disabled={
                  working ||
                  saving ||
                  // Each dialog sends only what it describes. If the books changed while it was open, close it and start again.
                  (confirming === "preliminary" ? !needsPreliminary || !asPreliminary : needsPreliminary)
                }
                data-action="confirm-send"
              >
                <Send />
                {working ? "Sending..." : confirming === "preliminary" ? "Send Preliminary Package" : "Approve and Send Package"}
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      ) : null}
    </div>
  );
}
