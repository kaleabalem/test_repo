import { createHash, timingSafeEqual } from "node:crypto";

import { serviceDb } from "@/lib/db";
import { shouldSendDigest } from "@/lib/engine/digest";
import { cronSecret } from "@/lib/env";
import { todayISO } from "@/lib/format";
import { digestSettings, SCHEDULED_DIGEST, scheduledDigestSentOn, sendDigest } from "@/lib/services/digest";

// Runs on a schedule with no user session. Never cached, never prerendered.
export const dynamic = "force-dynamic";

const NO_STORE = { "Cache-Control": "no-store" };

function json(body: Record<string, unknown>, status = 200): Response {
  return Response.json(body, { status, headers: NO_STORE });
}

/** Constant-time comparison of the Authorization header with the expected bearer token. */
function bearerMatches(header: string | null, secret: string): boolean {
  if (!header) return false;
  const digest = (s: string) => createHash("sha256").update(s).digest();
  return timingSafeEqual(digest(header.trim()), digest(`Bearer ${secret}`));
}

/**
 * Scheduled digest, called daily by Vercel Cron (see vercel.json).
 *
 * This is the one route without a signed-in user, so it carries its own lock:
 * the request must present `Authorization: Bearer <CRON_SECRET>`. Without a
 * configured secret the route refuses every request, so it can never be
 * triggered anonymously.
 *
 * The digest goes only to the practice's own address from Settings, and only
 * when the CPA has turned it on there (daily, or weekly on Mondays). The
 * response reports what happened with counts only: no client names, amounts or
 * addresses.
 */
export async function GET(request: Request): Promise<Response> {
  const secret = cronSecret();
  if (!secret) return json({ ok: false, error: "The digest schedule is not configured." }, 503);
  if (!bearerMatches(request.headers.get("authorization"), secret)) return json({ ok: false, error: "Unauthorized" }, 401);

  try {
    const store = await serviceDb();
    const settings = await digestSettings(store);
    if (!settings) return json({ ok: true, action: "skipped", reason: "no_settings" });

    const date = todayISO(settings.timezone);
    const frequency = settings.digest_frequency;
    if (!shouldSendDigest(frequency, date)) {
      return json({
        ok: true,
        action: "skipped",
        reason: frequency === "off" ? "digest_off" : "not_scheduled_today",
        frequency,
        date,
      });
    }
    if (await scheduledDigestSentOn(store, date, settings.timezone)) {
      return json({ ok: true, action: "skipped", reason: "already_sent_today", frequency, date });
    }

    const result = await sendDigest(store, SCHEDULED_DIGEST);
    switch (result.outcome) {
      case "no_address":
        return json({ ok: true, action: "skipped", reason: "no_digest_address", frequency, date });
      case "nothing_to_report":
        return json({ ok: true, action: "skipped", reason: "nothing_to_report", frequency, date });
      case "failed":
        return json({ ok: false, action: "failed", reason: "email_provider_error", frequency, date, counts: result.counts }, 502);
      default:
        return json({ ok: true, action: result.outcome, frequency, date, counts: result.counts });
    }
  } catch (err) {
    // The detail stays in the server log. The response never carries addresses or client data.
    console.error("[cron/digest]", err);
    return json({ ok: false, action: "failed", reason: "error" }, 500);
  }
}
