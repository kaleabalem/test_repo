"use server";

import { runAction } from "@/lib/action";
import type { CloseStatus } from "@/lib/db/types";
import {
  getOrCreatePackage,
  PackageError,
  regenerateCommentary,
  sendPackage,
  updatePackage,
  type PackagePatch,
} from "@/lib/services/packages";

const isId = (v: unknown): v is string => typeof v === "string" && v.length > 0 && v.length <= 100;

/** Open the package for a client, an entity (null for the Combined View) and a month, creating the draft on first use. */
export async function createPackageAction(clientId: string, entityId: string | null, period: string) {
  return runAction(async ({ store, user }) => {
    if (!isId(clientId) || (entityId !== null && !isId(entityId)) || typeof period !== "string") {
      throw new PackageError("Choose a client, an entity and a month first.");
    }
    const { pkg, created } = await getOrCreatePackage(store, user, clientId, entityId, period);
    return { message: created ? "Package draft started." : undefined, data: { id: pkg.id } };
  });
}

/** Save edits to a draft: sections, commentary, recipients, subject, body. Sends nothing. */
export async function savePackageAction(id: string, patch: PackagePatch) {
  return runAction(async ({ store, user }) => {
    if (!isId(id) || !patch || typeof patch !== "object") throw new PackageError("That package was not found.");
    const clean: PackagePatch = {};
    if (patch.sections && typeof patch.sections === "object") clean.sections = patch.sections;
    if (Array.isArray(patch.commentary)) clean.commentary = patch.commentary.map((b) => String(b));
    if (typeof patch.to === "string") clean.to = patch.to;
    if (typeof patch.cc === "string") clean.cc = patch.cc;
    if (typeof patch.subject === "string") clean.subject = patch.subject;
    if (typeof patch.body === "string") clean.body = patch.body;
    const pkg = await updatePackage(store, user, id, clean);
    return {
      data: {
        commentary: pkg.commentary,
        commentary_source: pkg.commentary_source,
        to: pkg.to_emails,
        cc: pkg.cc_emails,
        subject: pkg.subject,
        body: pkg.body,
        updated_at: pkg.updated_at,
      },
    };
  });
}

/** Redraft the commentary from the package figures: Claude when configured, the rules engine otherwise. Sends nothing. */
export async function regenerateCommentaryAction(id: string) {
  return runAction(async ({ store, user }) => {
    if (!isId(id)) throw new PackageError("That package was not found.");
    const res = await regenerateCommentary(store, user, id);
    return {
      message: res.source === "claude" ? "Commentary redrafted by Claude." : "Commentary redrafted by the rules engine.",
      data: { bullets: res.bullets, source: res.source, note: res.note },
    };
  });
}

export interface SendPackageData {
  sent_at: string;
  status: "sent" | "simulated";
  to: string[];
  cc: string[];
  fileName: string;
  preliminary: boolean;
  close: { short_name: string; status: CloseStatus }[];
}

/**
 * The explicit approval click. Emails the package PDF to the recipients on the draft.
 *
 * `preliminary` false is the final send: every included account must be
 * reconciled, the package is then locked and the close is marked complete.
 * `preliminary` true is the "Send as preliminary" tick: it informs the client
 * while an account is still not reconciled, and leaves the package a draft and
 * the close open.
 */
export async function sendPackageAction(id: string, preliminary: boolean) {
  return runAction<SendPackageData>(async ({ store, user }) => {
    if (!isId(id)) throw new PackageError("That package was not found.");
    const res = await sendPackage(store, user, id, { preliminary: preliminary === true });
    const simulated = res.log.status === "simulated";
    const message = res.preliminary
      ? simulated
        ? "Preliminary package recorded (simulated, no email provider configured). The close stays open."
        : "Preliminary package sent. The package is still a draft and the close stays open."
      : simulated
        ? "Package recorded as sent (simulated, no email provider configured)."
        : "Package sent.";
    return {
      message,
      data: {
        sent_at: res.log.sent_at,
        status: res.log.status === "simulated" ? "simulated" : "sent",
        to: res.log.to_emails,
        cc: res.log.cc_emails,
        fileName: res.fileName,
        preliminary: res.preliminary,
        close: res.close.map((c) => ({ short_name: c.short_name, status: c.status })),
      },
    };
  });
}
