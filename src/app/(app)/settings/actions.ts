"use server";

import { runAction, type ActionResult } from "@/lib/action";
import { audit } from "@/lib/audit";
import { requirePrincipal } from "@/lib/auth";
import { db, resetDemoStore } from "@/lib/db";
import { isDemoMode } from "@/lib/env";
import { updateSettings, type SettingsInput } from "@/lib/services/registry";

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
