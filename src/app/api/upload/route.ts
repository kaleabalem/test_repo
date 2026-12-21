import { revalidatePath } from "next/cache";
import { unstable_rethrow } from "next/navigation";

import { requireUser } from "@/lib/auth";
import { db } from "@/lib/db";
import type { Store } from "@/lib/db/store";
import { DOC_TYPES, type DocType, type DocumentRow } from "@/lib/db/types";
import { runMode } from "@/lib/env";
import { DIRECT_UPLOAD_BYTES, DIRECT_UPLOAD_LABEL, isOwnStagedPath, MAX_UPLOAD_BYTES, MAX_UPLOAD_LABEL } from "@/lib/ingest/doc-types";
import { IngestError } from "@/lib/ingest/errors";
import { ingestUpload } from "@/lib/ingest/pipeline";
import type { CardAmounts } from "@/lib/ingest/statement-csv";

/**
 * Upload one file to the Document Vault: POST /api/upload (multipart form data).
 *
 * Fields: file, client_id, entity_id, doc_type, and where the type needs them
 * account_id and period. Optional: replace (the CPA confirmed that this statement
 * replaces the one on file), feed_cutoff_date, card_amounts, mark_missing_inactive.
 *
 * In sign-in mode the browser sends the file straight to private storage first
 * (incoming/<user id>/<random id>/<name>) and posts staged_path, file_name and
 * mime_type in place of file. The request then stays small whatever the file's
 * size, so the host's request body limit does not apply. The staged copy is
 * removed once the file has been filed or refused.
 *
 * The pipeline checks that the entity belongs to the client and the account to
 * the entity, refuses duplicates and wrong months, stores the bytes in private
 * storage and reads the file. The file's contents are never logged.
 */

export const maxDuration = 60;

/** Room for the form fields and multipart boundaries around a file of the largest size. */
const FORM_OVERHEAD_BYTES = 64 * 1024;

/** How far below the limit a body cut off by the proxy buffer can end (it stops on a chunk boundary). */
const PROXY_CUT_MARGIN_BYTES = 512 * 1024;

const CARD_AMOUNTS: readonly CardAmounts[] = ["auto", "purchases_positive", "purchases_negative"];

function refuse(status: number, error: string, code: string, detail: Record<string, unknown> | null = null): Response {
  return Response.json({ ok: false, error, code, detail }, { status, headers: { "Cache-Control": "no-store" } });
}

const text = (form: FormData, key: string): string => {
  const value = form.get(key);
  return typeof value === "string" ? value.trim() : "";
};

const flag = (form: FormData, key: string): boolean => ["1", "true", "on", "yes"].includes(text(form, key).toLowerCase());

/** What the browser needs to show the result. The storage path and hash stay on the server. */
function publicDocument(doc: DocumentRow) {
  const { id, client_id, entity_id, account_id, period, doc_type, file_name, mime_type, size_bytes, parse_status, parse_summary, parse_error, uploaded_by, uploaded_at } = doc;
  return { id, client_id, entity_id, account_id, period, doc_type, file_name, mime_type, size_bytes, parse_status, parse_summary, parse_error, uploaded_by, uploaded_at };
}

export async function POST(request: Request) {
  const user = await requireUser();

  const tooLarge = `Files up to ${MAX_UPLOAD_LABEL} are accepted. Split the file or export a shorter date range.`;
  const declared = Number(request.headers.get("content-length") ?? "");
  if (Number.isFinite(declared) && declared > MAX_UPLOAD_BYTES + FORM_OVERHEAD_BYTES) {
    return refuse(413, `That upload is too large. ${tooLarge}`, "too_large");
  }

  let form: FormData;
  try {
    form = await request.formData();
  } catch {
    // Next buffers at most 10 MB of a request body ahead of the proxy and hands the handler the
    // cut-off remainder with a matching Content-Length. A body that stops at that size and cannot
    // be parsed was cut off, which means the upload was too large.
    if (Number.isFinite(declared) && declared >= MAX_UPLOAD_BYTES - PROXY_CUT_MARGIN_BYTES) {
      return refuse(413, `That upload is too large. ${tooLarge}`, "too_large");
    }
    return refuse(400, `The upload could not be read. ${tooLarge}`, "invalid");
  }

  const stagedPath = text(form, "staged_path");
  const file = form.get("file");
  if (stagedPath) {
    if (runMode() !== "supabase") return refuse(400, "Files are sent straight to storage only in sign-in mode.", "invalid");
    if (!isOwnStagedPath(stagedPath, user.id)) return refuse(400, "That upload does not belong to your session. Upload the file again.", "invalid");
    if (!text(form, "file_name")) return refuse(400, "The upload has no file name.", "invalid");
  } else {
    if (!(file instanceof File)) return refuse(400, "Choose a file to upload.", "invalid");
    if (file.size > MAX_UPLOAD_BYTES) return refuse(413, `"${file.name}" is larger than ${MAX_UPLOAD_LABEL}. ${tooLarge}`, "too_large");
  }

  const clientId = text(form, "client_id");
  const entityId = text(form, "entity_id");
  const docType = text(form, "doc_type");
  if (!clientId) return refuse(400, "Pick the client this file belongs to.", "invalid");
  if (!entityId) return refuse(400, "Pick the entity this file belongs to. Every file belongs to exactly one entity.", "invalid");
  if (!(DOC_TYPES as readonly string[]).includes(docType)) return refuse(400, "Pick a document type.", "invalid");
  const cardAmounts = text(form, "card_amounts");

  let store: Store | null = null;
  try {
    store = await db();
    let fileName: string;
    let mimeType: string;
    let bytes: Uint8Array;
    if (stagedPath) {
      const staged = await store.getFile(stagedPath);
      if (!staged) return refuse(400, "The file did not arrive in storage. Upload it again.", "invalid");
      fileName = text(form, "file_name");
      if (staged.byteLength > DIRECT_UPLOAD_BYTES) {
        return refuse(413, `"${fileName}" is larger than ${DIRECT_UPLOAD_LABEL}. Files up to ${DIRECT_UPLOAD_LABEL} are accepted. Split the file or export a shorter date range.`, "too_large");
      }
      mimeType = text(form, "mime_type");
      bytes = staged;
    } else {
      const upload = file as File;
      fileName = upload.name;
      mimeType = upload.type;
      bytes = new Uint8Array(await upload.arrayBuffer());
    }
    const result = await ingestUpload(store, user, {
      clientId,
      entityId,
      accountId: text(form, "account_id") || null,
      period: text(form, "period") || null,
      docType: docType as DocType,
      fileName,
      mimeType,
      bytes,
      maxBytes: stagedPath ? DIRECT_UPLOAD_BYTES : undefined,
      replace: flag(form, "replace"),
      feedCutoffDate: text(form, "feed_cutoff_date") || null,
      cardAmounts: (CARD_AMOUNTS as readonly string[]).includes(cardAmounts) ? (cardAmounts as CardAmounts) : undefined,
      markMissingInactive: flag(form, "mark_missing_inactive"),
    });
    revalidatePath("/", "layout");
    return Response.json(
      {
        ok: true,
        document: publicDocument(result.document),
        job: result.job,
        job_id: result.job?.id ?? null,
        outcome: result.outcome,
        message: result.message,
        notes: result.notes,
        balances_by_hand: result.balancesByHand === true,
      },
      { status: 201, headers: { "Cache-Control": "no-store" } },
    );
  } catch (err) {
    unstable_rethrow(err);
    if (err instanceof IngestError) return refuse(err.status, err.message, err.code, err.detail);
    // Only the error's own text is logged, never the file.
    console.error("[upload]", err instanceof Error ? `${err.name}: ${err.message}` : "unknown error");
    return refuse(500, "The upload could not be completed. Check the document list before trying again, in case the file was already stored.", "failed");
  } finally {
    // The staged copy is not a source record: the vault keeps its own copy of every accepted file.
    if (stagedPath && store) {
      await store.removeFile(stagedPath).catch((err: unknown) => {
        console.error("[upload] staged copy not removed:", err instanceof Error ? err.message : "unknown error");
      });
    }
  }
}
