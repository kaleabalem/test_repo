"use server";

import { runAction, type ActionResult } from "@/lib/action";
import { audit } from "@/lib/audit";
import { requirePrincipal } from "@/lib/auth";
import { db, resetDemoStore } from "@/lib/db";
import { isDemoMode } from "@/lib/env";
import { plural } from "@/lib/format";
import { updateSettings, type SettingsInput } from "@/lib/services/registry";
import {
  runSystemCheck,
  sendTestEmail,
  type SystemCheckResult,
  type SystemCheckStatus,
  type TestEmailResult,
} from "@/lib/services/system-check";

/** Practice settings. Principal only, validated in the registry service, audited. */
export async function updateSettingsAction(input: SettingsInput): Promise<ActionResult> {
  return runAction(async ({ store, user }) => {
    const { message } = await updateSettings(store, user, input);
    return { message };
  });
}

/**
 * Throw away every local demo edit and reseed. Demo mode only, principal only.
 * This never exists against real data: `resetDemoStore` refuses outside demo mode.
 */
export async function resetDemoDataAction(): Promise<ActionResult> {
  return runAction(async () => {
    const principal = await requirePrincipal();
    if (!isDemoMode()) throw new Error("Reset is only available in demo mode.");
    await resetDemoStore();
    // The reseed replaced the audit log too, so the reset is the first entry in the fresh one.
    const fresh = await db();
    await audit(fresh, principal, {
      action: "demo.reset",
      subject_type: "demo_data",
      summary: "Reset the demo data to the original seed. Every local demo edit was discarded.",
    });
    return { message: "Demo data reset to the original seed." };
  });
}

/**
 * Run one live test of each integration on this deployment. Principal only: the
 * two Claude tests are real, billed calls. The run is written to the audit log,
 * and if that write fails the results still come back, with the failure listed.
 */
export async function runSystemCheckAction(): Promise<ActionResult<SystemCheckResult[]>> {
  return runAction<SystemCheckResult[]>(async ({ store, user }) => {
    await requirePrincipal();
    const results = await runSystemCheck(store, user);

    const tally = (status: SystemCheckStatus) => results.filter((r) => r.status === status).length;
    const summarize = () =>
      [`${tally("ok")} ok`, plural(tally("warn"), "warning"), `${tally("fail")} failed`, `${tally("skipped")} skipped`].join(", ");
    try {
      await audit(store, user, {
        action: "system.check",
        subject_type: "system",
        summary: `Ran the system check: ${summarize()}`,
        detail: { statuses: Object.fromEntries(results.map((r) => [r.key, r.status])) },
      });
    } catch (err) {
      // A system check that cannot be recorded is itself a finding. Show it with the others.
      console.error("[system-check] audit", err);
      results.push({
        key: "audit",
        label: "Audit log",
        status: "fail",
        detail: "The checks ran, but this run could not be written to the audit log. See the server log for the database error.",
      });
    }
    return { message: `System check finished: ${summarize()}.`, data: results };
  });
}

/**
 * Send one test email to the practice's own digest address. Principal only. The
 * click is the approval, the service refuses any other recipient, and the send
 * is audited whether the provider accepted it or not.
 */
export async function sendTestEmailAction(): Promise<ActionResult<TestEmailResult>> {
  return runAction<TestEmailResult>(async ({ store, user }) => {
    await requirePrincipal();
    const result = await sendTestEmail(store, user);
    await audit(store, user, {
      action: "system.test_email",
      subject_type: "email_log",
      subject_id: result.emailLogId,
      summary:
        result.outcome === "failed"
          ? `Test email to ${result.to} failed at the email provider`
          : result.outcome === "simulated"
            ? `Test email recorded as simulated for ${result.to}. No email provider is configured, so nothing was sent`
            : `Sent a test email to ${result.to}`,
      detail: { status: result.outcome, to: result.to, error: result.outcome === "failed" ? result.detail : null },
    });
    if (result.outcome === "failed") throw new Error(result.detail);
    return { message: result.detail, data: result };
  });
}
