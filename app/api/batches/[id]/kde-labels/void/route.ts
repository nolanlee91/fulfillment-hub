import { NextResponse } from "next/server";
import { withAuth } from "@/lib/auth/api-guard";
import { KdeError, kdeCall, revertVoided } from "@/lib/kde-labels";

interface RouteContext {
  params: Promise<{ id: string }>;
}

/** POST /api/batches/[id]/kde-labels/void { keys } — huỷ label (trước 7 giờ tối, lúc Canada Post chốt manifest); đơn về EXPORTED. */
export const POST = withAuth<RouteContext>(
  async (req, _user, ctx) => {
    try {
      const { id: batchId } = await ctx.params;
      const body = (await req.json().catch(() => ({}))) as { keys?: unknown };
      const keys = Array.isArray(body.keys) ? body.keys.filter((k): k is string => typeof k === "string") : [];
      if (!keys.length) return NextResponse.json({ success: false, error: "Chưa chọn đơn" }, { status: 400 });
      const res = await kdeCall("/api/internal/fulfillment/labels/void", { method: "POST", body: JSON.stringify({ keys }) });
      const data = (await res.json().catch(() => ({}))) as { voided?: string[]; errors?: { key: string; error: string }[]; error?: string };
      if (!res.ok) return NextResponse.json({ success: false, error: data.error || `KDE Core lỗi ${res.status}` }, { status: 502 });
      const reverted = await revertVoided(batchId, data.voided ?? []);
      return NextResponse.json({ success: true, voided: data.voided ?? [], errors: data.errors ?? [], reverted });
    } catch (e) {
      return NextResponse.json({ success: false, error: e instanceof Error ? e.message : String(e) }, { status: e instanceof KdeError ? e.status : 500 });
    }
  },
  { roles: ["SUPER_ADMIN", "STAFF"] },
);
