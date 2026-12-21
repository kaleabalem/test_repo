import "server-only";

import { Resend } from "resend";

import type { Store } from "@/lib/db";
import type { EmailLog, ID } from "@/lib/db/types";
import { emailFrom, resendConfigured } from "@/lib/env";
import { clientSafe } from "@/lib/format";

export interface OutgoingAttachment {
  filename: string;
  content: Uint8Array;
  contentType?: string;
}

export interface OutgoingEmail {
  kind: EmailLog["kind"];
  client_id: ID | null;
  to: string[];
  cc?: string[];
  subject: string;
  body: string;
  attachments?: OutgoingAttachment[];
}

const EMAIL = /^[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]+$/;

/** Split "a@x.com, b@y.com" into clean, de-duplicated addresses. */
export function parseRecipients(input: string | string[] | null | undefined): string[] {
  const raw = Array.isArray(input) ? input : (input ?? "").split(/[,;\s]+/);
  return [...new Set(raw.map((s) => s.trim().toLowerCase()).filter(Boolean))];
}

export function invalidRecipients(list: string[]): string[] {
  return list.filter((e) => !EMAIL.test(e));
}

/** The only email provider name shown in the UI. */
export function emailProviderLabel(): string {
  return resendConfigured() ? "Resend" : "Simulated (no email provider configured)";
}

/**
 * Send an email that a CPA has just approved, and log it.
 *
 * This is the only function in the app that sends email. `approvedBy` is the name
 * of the person who clicked the approval button (or "Scheduled digest" for the
 * internal digest, which only ever goes to the practice's own address). Text is
 * passed through `clientSafe`, so identifiers are masked to their last four
 * digits and no em dash leaves the building.
 *
 * Without RESEND_API_KEY the email is recorded as "simulated" and nothing is
 * sent, which is how the demo and local development behave.
 */
export async function sendApprovedEmail(store: Store, approvedBy: string, email: OutgoingEmail): Promise<EmailLog> {
  if (!approvedBy.trim()) throw new Error("An email cannot be sent without an approver.");
  const to = parseRecipients(email.to);
  const cc = parseRecipients(email.cc).filter((e) => !to.includes(e));
  if (to.length === 0) throw new Error("Add at least one recipient.");
  const bad = invalidRecipients([...to, ...cc]);
  if (bad.length > 0) throw new Error(`These addresses do not look right: ${bad.join(", ")}`);

  const subject = clientSafe(email.subject).trim();
  const body = clientSafe(email.body).trim();
  if (!subject) throw new Error("The email needs a subject.");
  if (!body) throw new Error("The email needs a body.");
  const attachments = email.attachments ?? [];

  const base = {
    client_id: email.client_id,
    kind: email.kind,
    to_emails: to,
    cc_emails: cc,
    subject,
    body,
    attachment_names: attachments.map((a) => a.filename),
    approved_by: approvedBy,
    sent_at: new Date().toISOString(),
  };

  if (!resendConfigured()) {
    const [log] = await store.insert("email_logs", [
      { ...base, provider: "simulated", provider_message_id: null, status: "simulated", error: null },
    ]);
    return log;
  }

  const resend = new Resend(process.env.RESEND_API_KEY);
  let messageId: string | null = null;
  let error: string | null = null;
  try {
    const res = await resend.emails.send({
      from: emailFrom(),
      to,
      cc: cc.length ? cc : undefined,
      subject,
      text: body,
      attachments: attachments.map((a) => ({
        filename: a.filename,
        content: Buffer.from(a.content),
        contentType: a.contentType,
      })),
    });
    if (res.error) error = res.error.message;
    else messageId = res.data?.id ?? null;
  } catch (err) {
    error = err instanceof Error ? err.message : "The email provider did not respond.";
  }

  const [log] = await store.insert("email_logs", [
    {
      ...base,
      provider: "resend",
      provider_message_id: messageId,
      status: error ? "failed" : "sent",
      error,
    },
  ]);
  return log;
}
