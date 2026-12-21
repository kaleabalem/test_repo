import { requireUser } from "@/lib/auth";
import { db } from "@/lib/db";
import { safeFileName } from "@/lib/ingest/doc-types";

/**
 * Download a stored document: GET /api/documents/<id>
 *
 * Files live in private storage and are only ever served here, to a signed-in
 * ZEMA user, as an attachment. Documents that came with the demo seed are listed
 * without their files, so they answer 404 with a message the page can show.
 */

function notFound(error: string): Response {
  return Response.json({ ok: false, error }, { status: 404, headers: { "Cache-Control": "no-store" } });
}

export async function GET(_request: Request, { params }: { params: Promise<{ id: string }> }) {
  await requireUser();
  const { id } = await params;

  const store = await db();
  const doc = await store.get("documents", id);
  if (!doc) return notFound("That document could not be found.");

  const bytes = doc.storage_path ? await store.getFile(doc.storage_path) : null;
  if (!bytes) {
    return notFound(
      `The file for "${doc.file_name}" is not in storage. Documents that came with the demo data are listed without their files. Upload the file to keep a copy here.`,
    );
  }

  const name = safeFileName(doc.file_name);
  return new Response(bytes as BodyInit, {
    status: 200,
    headers: {
      "Content-Type": doc.mime_type || "application/octet-stream",
      "Content-Disposition": `attachment; filename="${name}"; filename*=UTF-8''${encodeURIComponent(name)}`,
      "Content-Length": String(bytes.byteLength),
      "Cache-Control": "private, no-store",
      "X-Content-Type-Options": "nosniff",
    },
  });
}
