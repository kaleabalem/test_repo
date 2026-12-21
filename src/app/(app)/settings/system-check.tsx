"use client";

import { Mail, Play } from "lucide-react";
import { useState } from "react";

import { Pill, type Tone } from "@/components/app/pill";
import { useAction } from "@/components/app/use-action";
import { Button } from "@/components/ui/button";
import type { SystemCheckResult, SystemCheckStatus, TestEmailResult } from "@/lib/services/system-check";

import { runSystemCheckAction, sendTestEmailAction } from "./actions";

const STATUS: Record<SystemCheckStatus, { tone: Tone; label: string }> = {
  ok: { tone: "ok", label: "Working" },
  warn: { tone: "warn", label: "Warning" },
  fail: { tone: "bad", label: "Failed" },
  skipped: { tone: "idle", label: "Skipped" },
};

const EMAIL_OUTCOME: Record<TestEmailResult["outcome"], { tone: Tone; label: string }> = {
  sent: { tone: "ok", label: "Sent" },
  simulated: { tone: "idle", label: "Simulated" },
  failed: { tone: "bad", label: "Not sent" },
};

interface EmailNote {
  tone: Tone;
  label: string;
  detail: string;
}

/**
 * Run the live integration checks and send a test email, each on an explicit
 * click. Results are held in this component only: nothing is stored for display.
 */
export function SystemCheck({ digestEmail, canRun }: { digestEmail: string | null; canRun: boolean }) {
  const checks = useAction();
  const email = useAction();
  const [results, setResults] = useState<SystemCheckResult[] | null>(null);
  const [emailNote, setEmailNote] = useState<EmailNote | null>(null);

  const runChecks = () => checks.run(() => runSystemCheckAction(), { onDone: (data) => setResults(data ?? []) });
  const sendEmail = () =>
    email.run(() => sendTestEmailAction(), {
      onDone: (data) => setEmailNote(data ? { ...EMAIL_OUTCOME[data.outcome], detail: data.detail } : null),
      onError: (error) => setEmailNote({ ...EMAIL_OUTCOME.failed, detail: error }),
    });

  return (
    <div className="divide-y divide-border">
      <div className="flex flex-col gap-3 px-4 py-4 sm:flex-row sm:items-center sm:justify-between">
        <p className="max-w-2xl text-[13px] text-muted-foreground">
          {canRun
            ? "Tests the database, file storage, both Claude models, email and the digest schedule. The two Claude tests are real calls, counted under Claude usage, and the run can take up to 30 seconds."
            : "Only the principal can run the system check."}
        </p>
        <Button className="self-start sm:self-auto" disabled={!canRun || checks.pending} onClick={runChecks}>
          <Play /> {checks.pending ? "Running checks..." : "Run checks"}
        </Button>
      </div>

      {results ? (
        <ul className="divide-y divide-border">
          {results.map((r) => (
            <li key={r.key} className="px-4 py-3">
              <div className="flex items-center justify-between gap-3">
                <span className="min-w-0 text-sm font-medium">{r.label}</span>
                <span className="flex shrink-0 items-center gap-2">
                  {r.ms !== undefined ? (
                    <span className="num text-xs text-muted-foreground">{r.ms.toLocaleString("en-US")} ms</span>
                  ) : null}
                  <Pill tone={STATUS[r.status].tone} dot>
                    {STATUS[r.status].label}
                  </Pill>
                </span>
              </div>
              <p className="mt-1 text-[13px] break-words text-muted-foreground">{r.detail}</p>
            </li>
          ))}
        </ul>
      ) : null}

      <div className="flex flex-col gap-3 px-4 py-4 sm:flex-row sm:items-center sm:justify-between">
        <div className="min-w-0 text-[13px] text-muted-foreground">
          {digestEmail ? (
            <p>
              Sends one short message, with no client data in it, to the practice&apos;s digest address:{" "}
              <span className="font-medium break-all text-foreground">{digestEmail}</span>
            </p>
          ) : (
            <p>No digest address is set. Add one under Practice to send a test email.</p>
          )}
          {emailNote ? (
            <p className="mt-2 break-words">
              <Pill tone={emailNote.tone} className="mr-2 align-middle">
                {emailNote.label}
              </Pill>
              {emailNote.detail}
            </p>
          ) : null}
        </div>
        <Button
          variant="outline"
          className="max-w-full self-start bg-card sm:max-w-xs sm:self-auto"
          disabled={!canRun || !digestEmail || email.pending}
          title={digestEmail ? `Send test email to ${digestEmail}` : undefined}
          onClick={sendEmail}
        >
          <Mail />
          <span className="min-w-0 truncate">
            {email.pending ? "Sending..." : digestEmail ? `Send test email to ${digestEmail}` : "Send test email"}
          </span>
        </Button>
      </div>
    </div>
  );
}
