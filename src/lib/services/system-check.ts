import "server-only";

import { randomBytes, randomInt, randomUUID } from "node:crypto";

import { z } from "zod";

import type { SessionUser } from "@/lib/auth";
import type { Store } from "@/lib/db";
import type { ID } from "@/lib/db/types";
import { emailProviderLabel, parseRecipients, sendApprovedEmail } from "@/lib/email";
import { cronSecret, emailFrom, resendConfigured, runMode, supabaseSecretKey } from "@/lib/env";
import { clientSafe, noEmDash, plural, truncate } from "@/lib/format";
import { STAGED_FOLDER, uploadLimit } from "@/lib/ingest/doc-types";
import { callStructured, llmAvailable, toLlmError } from "@/lib/llm/client";

import { digestSettings } from "./digest";

/**
 * System check: one live test of each integration on this deployment, run by an
 * explicit click on the Settings page. It proves the paths that cannot be tested
 * without real keys (Claude, email, storage, the row-level-security session).
 *
 * Nothing here reads or writes client data. A result never contains a secret:
 * provider error text is scrubbed of every configured key before it is returned.
 */

export type SystemCheckStatus = "ok" | "warn" | "fail" | "skipped";

export interface SystemCheckResult {
  key: string;
  label: string;
  status: SystemCheckStatus;
  detail: string;
  /** How long the check took, for the checks that wait on another system. */
  ms?: number;
}

/**
 * How long any one check may take, the two Claude calls included. The checks run
 * at the same time, so the whole run stays well inside the 60 second request cap.
 */
export const CHECK_TIMEOUT_MS = 25_000;

export const CLAUDE_NOT_CONFIGURED =
  "ANTHROPIC_API_KEY is not set. PDF statements are stored unread and suggestions come from the rules engine.";

const ERROR_MAX = 300;

/** Environment values that must never appear in a result, even inside a provider's error text. */
const SECRET_ENV = [
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "RESEND_API_KEY",
  "CRON_SECRET",
  "SUPABASE_SECRET_KEY",
  "SUPABASE_SERVICE_ROLE_KEY",
];

/** Error text from another system, made safe to show: no key material, identifiers masked, no em dashes, about 300 characters. */
function safeError(text: string | null | undefined): string {
  let out = text || "No error message was given.";
  for (const name of SECRET_ENV) {
    const value = process.env[name];
    if (value && value.length >= 6) out = out.split(value).join("[removed]");
  }
  // Anything shaped like a key, in case a provider echoes one that differs from the configured value.
  out = out.replace(/\bsk-ant-[\w-]+/g, "[removed]").replace(/\bre_[A-Za-z0-9_]{8,}/g, "[removed]");
  return truncate(clientSafe(out).replace(/\s+/g, " ").trim(), ERROR_MAX);
}

const messageOf = (err: unknown): string => (err instanceof Error ? err.message : "");
const count = (n: number): string => n.toLocaleString("en-US");

type Outcome = Pick<SystemCheckResult, "status" | "detail">;

interface Check {
  key: string;
  label: string;
  /** Report how long the check took. */
  timed?: boolean;
  run: () => Promise<Outcome>;
}

class TimeoutError extends Error {}

/** Wait for `work` at most `ms`. The work cannot be cancelled from here, so a late result is ignored. */
function withTimeout<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new TimeoutError()), ms);
  });
  // A failure that arrives after the limit has nobody waiting for it.
  work.catch(() => undefined);
  return Promise.race([work, limit]).finally(() => clearTimeout(timer));
}

async function runOne(check: Check): Promise<SystemCheckResult> {
  const started = Date.now();
  let outcome: Outcome;
  try {
    outcome = await withTimeout(check.run(), CHECK_TIMEOUT_MS);
  } catch (err) {
    outcome =
      err instanceof TimeoutError
        ? {
            status: "fail",
            detail: `No answer within ${CHECK_TIMEOUT_MS / 1000} seconds, so the check stopped waiting. Run the checks again. If it keeps happening, the service behind this check is not responding.`,
          }
        : { status: "fail", detail: safeError(messageOf(err)) };
  }
  return {
    key: check.key,
    label: check.label,
    status: outcome.status,
    detail: noEmDash(outcome.detail),
    ...(check.timed && outcome.status !== "skipped" ? { ms: Date.now() - started } : {}),
  };
}

/**
 * Run every check and return the results in a fixed order. The checks run at the
 * same time and each one is caught on its own: one that fails cannot stop the
 * others, and one that hangs is given up on at the time limit.
 */
export async function runSystemCheck(store: Store, user: SessionUser): Promise<SystemCheckResult[]> {
  const checks: Check[] = [
    { key: "mode", label: "Run mode and session", run: async () => checkMode(user) },
    { key: "database", label: "Database", timed: true, run: () => checkDatabase(store) },
    { key: "storage", label: "File storage", timed: true, run: () => checkStorage(store, user) },
    { key: "claude_fast", label: "Claude, fast model", timed: true, run: () => checkClaude(store, "fast") },
    { key: "claude_deep", label: "Claude, deep model", timed: true, run: () => checkClaude(store, "deep") },
    { key: "email", label: "Email provider", run: async () => checkEmail() },
    { key: "digest", label: "Scheduled digest", run: () => checkDigest(store) },
    { key: "upload", label: "Upload limit", run: async () => checkUpload() },
  ];
  return Promise.all(checks.map(runOne));
}

// ---------------------------------------------------------------- the checks

function checkMode(user: SessionUser): Outcome {
  const who = `${user.name} (${user.email}), role ${user.role}`;
  const mode = runMode();
  if (mode === "supabase") {
    return {
      status: "ok",
      detail: `Supabase mode: sign-in is required and row-level security applies to every table. Signed in as ${who}.`,
    };
  }
  if (mode === "demo") {
    return {
      status: "warn",
      detail: `Demo mode: this is seeded sample data with no sign-in. Everyone who opens this deployment is ${who}. Not for real client books.`,
    };
  }
  return { status: "fail", detail: "Not configured: neither Supabase nor demo mode is set up." };
}

async function checkDatabase(store: Store): Promise<Outcome> {
  const [settings, clients] = await Promise.all([store.list("app_settings", { limit: 1 }), store.list("clients")]);
  const how =
    store.kind === "supabase"
      ? "through the signed-in session, so row-level security let this user in"
      : "from the in-memory demo store";
  if (!settings[0]) {
    return {
      status: "warn",
      detail: `The query ran ${how}, but no practice settings row came back (${plural(clients.length, "client")} found). On a new database, save the Practice section once. If it is still missing, check the row-level security policies.`,
    };
  }
  return { status: "ok", detail: `Read the practice settings and ${plural(clients.length, "client")} ${how}.` };
}

async function checkStorage(store: Store, user: SessionUser): Promise<Outcome> {
  // In sign-in mode the test file takes the path every upload takes: the user's own incoming folder.
  const path =
    store.kind === "supabase"
      ? `${STAGED_FOLDER}/${user.id}/${randomUUID()}/system-check.txt`
      : `system-check/${randomBytes(8).toString("hex")}.txt`;
  const bytes = new TextEncoder().encode(randomBytes(16).toString("hex"));
  await store.putFile(path, bytes, "text/plain");
  const back = await store.getFile(path);
  const same = back !== null && back.length === bytes.length && back.every((b, i) => b === bytes[i]);

  // Clean up whatever the read showed. A failed delete is reported, never thrown.
  let notDeleted: string | null = null;
  try {
    await store.removeFile(path);
    // Storage reports no error when a policy blocks a delete, so look again.
    if ((await store.getFile(path)) !== null) notDeleted = "it is still there after the delete";
  } catch (err) {
    notDeleted = safeError(messageOf(err));
  }

  if (!same) {
    return {
      status: "fail",
      detail:
        back === null
          ? "Wrote a test file, but it could not be read back."
          : "Wrote a test file, but different bytes came back.",
    };
  }
  if (notDeleted) {
    return {
      status: "warn",
      detail:
        store.kind === "supabase"
          ? `Wrote ${bytes.length} bytes and read the same bytes back, but the test file could not be deleted (${notDeleted}). Uploads still work, but their staged copies will not be cleaned up. Run "npx supabase db push" to apply the staged uploads migration, then run the checks again. The test file holds no data.`
          : `Wrote ${bytes.length} bytes and read the same bytes back, but the test file ${path} could not be deleted (${notDeleted}). The file holds no data and can stay.`,
    };
  }
  return {
    status: "ok",
    detail: `Wrote ${bytes.length} random bytes, read the same bytes back and deleted the test file.`,
  };
}

const ProbeSchema = z.object({
  sum_cents: z.number().int().describe("Amount A plus amount B, in whole cents."),
  echo: z.string().describe("The token, copied exactly."),
});

/**
 * One small real call on the given tier, made the way the app makes every Claude
 * call. The question has a checkable answer, so a reply that parses but is wrong
 * is reported as a failure.
 */
async function checkClaude(store: Store, tier: "fast" | "deep"): Promise<Outcome> {
  if (!llmAvailable()) return { status: "skipped", detail: CLAUDE_NOT_CONFIGURED };

  const a = randomInt(1_000, 100_000);
  const b = randomInt(1_000, 100_000);
  const expected = a + b;
  const token = `zema-${randomBytes(4).toString("hex")}`;

  let res;
  try {
    res = await callStructured(store, {
      // Logged under its own task, with no client, so a test never counts as real work.
      task: "system_check",
      tier,
      effort: "low",
      system: [{ text: "This is a connectivity check for ZEMA Close, an accounting tool. Do exactly what is asked and nothing more." }],
      content: [
        {
          type: "text",
          text: `Amount A: ${a} cents\nAmount B: ${b} cents\nToken: ${token}\n\nAdd amount A and amount B and return the total, in whole cents, as sum_cents. Return the token, copied exactly, as echo.`,
        },
      ],
      schema: ProbeSchema,
      maxTokens: 2000,
      scope: { client_id: null, entity_id: null, period: null, job_id: null },
    });
  } catch (err) {
    const failure = toLlmError(err);
    return { status: "fail", detail: `Claude call failed (${failure.kind}): ${safeError(failure.message)}` };
  }

  const served = `Served by ${res.model}. Tokens: ${count(res.usage.input_tokens)} input, ${count(res.usage.output_tokens)} output.`;
  const { sum_cents, echo } = res.data;
  if (sum_cents !== expected || echo.trim() !== token) {
    return {
      status: "fail",
      detail: `The model replied, but the answer was wrong: expected ${count(expected)} cents and the token ${token}, got ${truncate(String(sum_cents), 20)} cents and "${truncate(clientSafe(echo), 40)}". ${served}`,
    };
  }
  return {
    status: "ok",
    detail: `Answered correctly: ${count(a)} + ${count(b)} = ${count(expected)} cents, and the token came back unchanged. ${served}`,
  };
}

function checkEmail(): Outcome {
  if (resendConfigured()) {
    return {
      status: "ok",
      detail: `Provider: ${emailProviderLabel()}, sending from ${emailFrom()}. Being configured is not proof of delivery: send the test email below.`,
    };
  }
  const missing = ["RESEND_API_KEY", "EMAIL_FROM"].filter((name) => !process.env[name]);
  return {
    status: "skipped",
    detail: `Provider: ${emailProviderLabel()}. Not set: ${missing.join(" and ")}. Every approved email is recorded as simulated and nothing is delivered.`,
  };
}

async function checkDigest(store: Store): Promise<Outcome> {
  const settings = await digestSettings(store);
  const frequency = settings?.digest_frequency ?? "off";
  const [to] = parseRecipients(settings?.digest_email);
  const secret = Boolean(cronSecret());
  const facts = `Frequency: ${frequency === "weekly" ? "weekly, on Mondays" : frequency}. Digest address: ${to ?? "not set"}. CRON_SECRET: ${secret ? "set" : "not set"}.`;

  if (frequency === "off") {
    return { status: "skipped", detail: `${facts} The digest is turned off in Settings, so nothing is sent on a schedule.` };
  }
  const problems: string[] = [];
  if (!to) problems.push("no digest address is saved");
  if (!secret) problems.push("without CRON_SECRET the scheduled route refuses every call");
  if (runMode() === "supabase" && !supabaseSecretKey()) {
    problems.push("SUPABASE_SECRET_KEY is not set, and the scheduled run needs it because it has no signed-in user");
  }
  if (problems.length > 0) {
    return { status: "warn", detail: `${facts} The scheduled digest will not go out: ${problems.join(", and ")}.` };
  }
  return {
    status: "ok",
    detail: `${facts} The schedule calls the app once a day. This check cannot trigger it: the Cron Jobs tab of the Vercel project shows each run.`,
  };
}

function checkUpload(): Outcome {
  if (runMode() === "supabase") {
    return {
      status: "ok",
      detail: `Files up to ${uploadLimit(true).label} each. The browser sends a file straight to private storage and the app files it from there, so the host's request size limit does not apply. A file that cannot take that path goes through the app, up to ${uploadLimit(false).label}.`,
    };
  }
  return { status: "ok", detail: `Files up to ${uploadLimit(false).label} each, sent through the app.` };
}

// ---------------------------------------------------------------- test email

export interface TestEmailResult {
  outcome: "sent" | "simulated" | "failed";
  to: string;
  detail: string;
  emailLogId: ID;
}

export const TEST_EMAIL_SUBJECT = "ZEMA Close test email";

/**
 * Send one short test email to the practice's own digest address, and nowhere
 * else. The click is the principal's approval, and the email goes through the
 * one email gate. It carries no client data. Refused when no digest address is
 * set, when more than one is set, or when the address belongs to a client contact.
 */
export async function sendTestEmail(store: Store, user: SessionUser): Promise<TestEmailResult> {
  if (user.role !== "principal") throw new Error("Only the principal can send the test email.");
  const settings = await digestSettings(store);
  const [to, ...extra] = parseRecipients(settings?.digest_email);
  if (!to) {
    throw new Error("No digest address is set. Add one under Practice and save, then send the test email.");
  }
  if (extra.length > 0) {
    throw new Error("The test email goes to one address only. Set a single digest address under Practice.");
  }
  const clients = await store.list("clients");
  const contacts = clients.flatMap((c) => [c.primary_contact_email, c.manager_email, c.bookkeeper_email]);
  if (parseRecipients(contacts.filter((e): e is string => Boolean(e))).includes(to)) {
    throw new Error(
      "The digest address belongs to a client contact. The test email only goes to the practice's own address. Change it under Practice.",
    );
  }

  const log = await sendApprovedEmail(store, user.name, {
    // Logged under its own kind, so a test never reads as a digest that went out.
    kind: "test",
    client_id: null,
    to: [to],
    subject: TEST_EMAIL_SUBJECT,
    body: "This is a test email from ZEMA Close, sent from the system check on the Settings page. If it arrived, email delivery is working.",
  });

  const detail =
    log.status === "failed"
      ? `The email provider did not accept the test email: ${safeError(log.error)}`
      : log.status === "simulated"
        ? `Recorded as simulated for ${to}. No email provider is configured, so nothing was sent.`
        : `The email provider accepted the test email for ${to}. Look in that inbox, and its spam folder, to confirm it arrived.`;
  return { outcome: log.status, to, detail: noEmDash(detail), emailLogId: log.id };
}
