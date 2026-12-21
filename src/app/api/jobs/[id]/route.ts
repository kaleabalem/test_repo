import { revalidatePath } from "next/cache";
import { unstable_rethrow } from "next/navigation";

import { requireUser, type SessionUser } from "@/lib/auth";
import { db, type Store } from "@/lib/db";
import type { Job } from "@/lib/db/types";
import { publicJob, retryParseJob, stepParseJob } from "@/lib/ingest/pipeline";
import { retryJob, stepClassifyJob } from "@/lib/services/classify";

/**
 * Background jobs (PDF statement extraction, categorization).
 *
 *   GET  /api/jobs/<id>          the job's status and progress
 *   POST /api/jobs/<id>          do one time-budgeted step and return the job
 *   POST /api/jobs/<id>?retry=1  put a failed job back in the queue (it resumes
 *                                from the last finished page window or batch)
 *
 * The browser calls POST until the job is "done" or "failed". Nothing runs
 * between calls, so a closed tab pauses the job and it resumes where it stopped.
 * The job's cursor (which holds staged statement lines) is never returned.
 */

export const maxDuration = 60;

/** One step fits well inside the request limit, leaving room for a Claude call that is already in flight. */
const STEP_BUDGET_MS = 25_000;

/** Jobs this server process is stepping right now, so two tabs do not read the same pages twice. */
const stepping = new Set<string>();

const headers = { "Cache-Control": "no-store" };

function fail(status: number, error: string): Response {
  return Response.json({ ok: false, error }, { status, headers });
}

async function payload(store: Store, job: Job, busy = false) {
  const doc = job.document_id ? await store.get("documents", job.document_id) : null;
  return {
    ok: true,
    busy,
    job: publicJob(job),
    document: doc
      ? { id: doc.id, file_name: doc.file_name, parse_status: doc.parse_status, parse_summary: doc.parse_summary, parse_error: doc.parse_error }
      : null,
  };
}

async function wantsRetry(request: Request): Promise<boolean> {
  const query = new URL(request.url).searchParams.get("retry");
  if (query && query !== "0" && query !== "false") return true;
  if (!(request.headers.get("content-type") ?? "").includes("application/json")) return false;
  try {
    const body = (await request.json()) as { retry?: unknown } | null;
    return body?.retry === true;
  } catch {
    return false;
  }
}

async function advance(store: Store, user: SessionUser, job: Job, retry: boolean): Promise<Job> {
  if (job.kind === "parse_document") {
    return retry ? retryParseJob(store, user, job.id) : stepParseJob(store, user, job.id, STEP_BUDGET_MS);
  }
  return retry ? retryJob(store, job.id) : stepClassifyJob(store, job.id, STEP_BUDGET_MS);
}

export async function GET(_request: Request, { params }: { params: Promise<{ id: string }> }) {
  await requireUser();
  const { id } = await params;
  const store = await db();
  const job = await store.get("jobs", id);
  if (!job) return fail(404, "That job could not be found.");
  return Response.json(await payload(store, job, stepping.has(job.id)), { headers });
}

export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const user = await requireUser();
  const { id } = await params;
  const store = await db();
  const job = await store.get("jobs", id);
  if (!job) return fail(404, "That job could not be found.");

  const retry = await wantsRetry(request);
  if (stepping.has(job.id)) return Response.json(await payload(store, job, true), { status: 202, headers });

  stepping.add(job.id);
  try {
    const next = await advance(store, user, job, retry);
    if (next.status !== job.status || next.done !== job.done) revalidatePath("/", "layout");
    return Response.json(await payload(store, next), { headers });
  } catch (err) {
    unstable_rethrow(err);
    console.error("[jobs]", err instanceof Error ? `${err.name}: ${err.message}` : "unknown error");
    return fail(500, err instanceof Error ? err.message : "The job could not be advanced. Try again.");
  } finally {
    stepping.delete(job.id);
  }
}
