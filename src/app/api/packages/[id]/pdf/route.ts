import { requireUser } from "@/lib/auth";
import { db } from "@/lib/db";
import { PackageError, packagePdf } from "@/lib/services/packages";

/**
 * The monthly financial package as a PDF: /api/packages/<id>/pdf
 *
 * Shown inline by default; add ?download=1 to save it. A draft is rendered from
 * the current figures. A sent package returns the file that was attached to the
 * email. With ?preliminary=<email log id> the copy kept for that preliminary
 * send is returned. Reading the PDF sends nothing and changes nothing.
 */
export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  await requireUser();
  const { id } = await params;
  const query = new URL(request.url).searchParams;
  const download = query.get("download") === "1";
  const preliminaryLogId = query.get("preliminary") || undefined;

  try {
    const store = await db();
    const out = await packagePdf(store, id, { preliminaryLogId });
    if (!out) {
      return Response.json(
        { error: preliminaryLogId ? "No copy of that preliminary package is on file." : "That package could not be found." },
        { status: 404 },
      );
    }
    return new Response(out.bytes as BodyInit, {
      status: 200,
      headers: {
        "Content-Type": "application/pdf",
        "Content-Disposition": `${download ? "attachment" : "inline"}; filename="${out.fileName}"`,
        "Content-Length": String(out.bytes.byteLength),
        "Cache-Control": "private, no-store",
        "X-Package-As-Sent": out.asSent ? "1" : "0",
      },
    });
  } catch (err) {
    if (err instanceof PackageError) return Response.json({ error: err.message }, { status: 409 });
    console.error("[packages/pdf]", err);
    return Response.json({ error: "The PDF could not be built. Try again." }, { status: 500 });
  }
}
