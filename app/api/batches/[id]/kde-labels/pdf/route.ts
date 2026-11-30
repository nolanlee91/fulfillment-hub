import { NextResponse } from "next/server";
import { withAuth } from "@/lib/auth/api-guard";
import { KdeError, kdeCall } from "@/lib/kde-labels";

export const maxDuration = 60;

interface RouteContext {
  params: Promise<{ id: string }>;
}

/** GET /api/batches/[id]/kde-labels/pdf — một file PDF 4×6 các label đã mua của batch, đã sắp sẵn để in. */
export const GET = withAuth<RouteContext>(
  async (_req, _user, ctx) => {
    try {
      const { id: batchId } = await ctx.params;
      const res = await kdeCall(`/api/internal/fulfillment/batches/${encodeURIComponent(batchId)}/pdf`);
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        return NextResponse.json({ success: false, error: data.error || `KDE Core lỗi ${res.status}` }, { status: res.status === 404 ? 404 : 502 });
      }
      return new NextResponse(await res.arrayBuffer(), {
        headers: { "Content-Type": "application/pdf", "Content-Disposition": `attachment; filename="labels_${batchId.replace(/[^A-Za-z0-9_-]/g, "")}.pdf"`, "Cache-Control": "no-store" },
      });
    } catch (e) {
      return NextResponse.json({ success: false, error: e instanceof Error ? e.message : String(e) }, { status: e instanceof KdeError ? e.status : 500 });
    }
  },
  { roles: ["SUPER_ADMIN", "STAFF"] },
);
