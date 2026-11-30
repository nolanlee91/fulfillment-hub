import { NextResponse } from "next/server";
import { withAuth } from "@/lib/auth/api-guard";
import { KdeError, applyKdeStatus, batchPayload, kdeCall, type KdeBatchStatus } from "@/lib/kde-labels";

export const maxDuration = 60;

interface RouteContext {
  params: Promise<{ id: string }>;
}

const fail = (e: unknown) => {
  const status = e instanceof KdeError ? e.status : 500;
  const error = e instanceof Error ? e.message : String(e);
  if (!(e instanceof KdeError)) console.error("[kde-labels]", e);
  return NextResponse.json({ success: false, error }, { status });
};

/**
 * POST /api/batches/[id]/kde-labels  { mode: "quote" | "buy", keys?: string[] }
 * Gửi đơn chưa có label của batch sang KDE Core (lib/kde-labels.ts). quote = chỉ hỏi giá (không tốn tiền); buy = mua label.
 */
export const POST = withAuth<RouteContext>(
  async (req, _user, ctx) => {
    try {
      const { id: batchId } = await ctx.params;
      const body = (await req.json().catch(() => ({}))) as { mode?: string; keys?: unknown };
      const mode = body.mode === "quote" ? "quote" : "buy";
      const keys = Array.isArray(body.keys) ? body.keys.filter((k): k is string => typeof k === "string") : undefined;
      const { orders, problems } = await batchPayload(batchId, keys);
      if (!orders.length) {
        return NextResponse.json({ success: false, error: problems.length ? `Không có đơn gửi được: ${problems.slice(0, 3).map((p) => `${p.orderId} (${p.error})`).join(", ")}` : "Batch không còn đơn nào chờ label." , problems }, { status: 400 });
      }
      const res = await kdeCall("/api/internal/fulfillment/labels", { method: "POST", body: JSON.stringify({ batch: batchId, mode, orders }) });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) return NextResponse.json({ success: false, error: data.error || `KDE Core lỗi ${res.status}` }, { status: 502 });
      return NextResponse.json({ success: true, mode, sent: orders.length, problems, ...data });
    } catch (e) {
      return fail(e);
    }
  },
  { roles: ["SUPER_ADMIN", "STAFF"] },
);

/** GET: tiến độ từ KDE Core + ghi đơn đã có label (LABEL_CREATED, trừ kho, ghi sheet). */
export const GET = withAuth<RouteContext>(
  async (_req, user, ctx) => {
    try {
      const { id: batchId } = await ctx.params;
      const res = await kdeCall(`/api/internal/fulfillment/batches/${encodeURIComponent(batchId)}`);
      if (res.status === 404) return NextResponse.json({ success: true, status: null, applied: { labeled: 0, errored: 0 } });
      const status = (await res.json().catch(() => null)) as KdeBatchStatus | null;
      if (!res.ok || !status) return NextResponse.json({ success: false, error: `KDE Core lỗi ${res.status}` }, { status: 502 });
      const applied = await applyKdeStatus(batchId, status, user.username);
      return NextResponse.json({ success: true, status, applied });
    } catch (e) {
      return fail(e);
    }
  },
  { roles: ["SUPER_ADMIN", "STAFF"] },
);
