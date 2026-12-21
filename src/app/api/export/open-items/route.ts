import { requireUser } from "@/lib/auth";
import { db } from "@/lib/db";
import { XLSX_MIME } from "@/lib/excel";
import { exportOpenItems, OpenItemsError } from "@/lib/services/open-items";

/**
 * Download the client open items workbook: /api/export/open-items?client=<id>
 *
 * One client per file, never several. The export is recorded (question_exports
 * and the audit log) but nothing is marked as sent: that needs the email
 * approval or the "mark as sent" confirmation on the Open Items page.
 */
async function handle(request: Request): Promise<Response> {
  const user = await requireUser();
  const clientId = new URL(request.url).searchParams.get("client")?.trim();
  if (!clientId) {
    return Response.json({ error: "Choose a client first. An open items workbook is always for one client." }, { status: 400 });
  }

  const store = await db();
  const client = await store.get("clients", clientId);
  if (!client) return Response.json({ error: "That client could not be found." }, { status: 404 });

  try {
    const out = await exportOpenItems(store, user, client.id);
    return new Response(out.bytes as BodyInit, {
      status: 200,
      headers: {
        "Content-Type": XLSX_MIME,
        "Content-Disposition": `attachment; filename="${out.fileName}"`,
        "Content-Length": String(out.bytes.byteLength),
        "Cache-Control": "no-store",
        "X-Export-Id": out.exportRow.id,
        "X-Export-Items": String(out.questions.length),
      },
    });
  } catch (err) {
    if (err instanceof OpenItemsError) return Response.json({ error: err.message }, { status: 409 });
    console.error("[export/open-items]", err);
    return Response.json({ error: "The workbook could not be built. Try again." }, { status: 500 });
  }
}

export async function GET(request: Request) {
  return handle(request);
}

export async function POST(request: Request) {
  return handle(request);
}
