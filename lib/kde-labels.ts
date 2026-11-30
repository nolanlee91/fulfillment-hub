import { and, eq, inArray } from "drizzle-orm";
import { db } from "@/lib/db";
import { batches, boxes, orders, products } from "@/lib/db/schema";
import { normalizeProvince } from "@/lib/geo/province";
import { deductOrdersInventory, orderWarehouse } from "@/lib/inventory";
import { syncTrackingBatch } from "@/lib/sync/write-back";

/*
 * Mua label qua KDE Core (30/11/2026, chủ dự án).
 *
 * Thay cho tải file ClickShip / EST rồi upload tay: gửi đơn của batch sang KDE Core (app vận hành KDExpress), KDE Core
 * hỏi giá Canada Post hợp đồng + các hãng của Freightcom, chọn giá thấp nhất (đơn COD: luôn Canada Post Expedited, giá gồm phí COD), mua label,
 * trả số tracking + một file PDF 4×6 đã sắp theo Kho → Mặt hàng → Số lượng → Mã đơn. Canada Post transmit lúc 7 giờ tối.
 *
 * Bật khi đặt đủ 2 biến môi trường (Railway):
 *   KDE_CORE_URL                     vd. https://kdexpress.ca (không có / ở cuối)
 *   KDE_CORE_FULFILLMENT_TOKEN       cùng giá trị FULFILLMENT_INTERNAL_TOKEN bên KDE Core (≥ 24 ký tự)
 * Chưa đặt → nút không hiện, app chạy y như cũ (file ClickShip / EST vẫn dùng được, kể cả khi đã bật).
 * Thêm công tắc bên KDE Core (chỉ admin KDE Core): tắt → nút ẩn, KDE Core không nhận mua label mới; label đã mua vẫn tải / huỷ được.
 *
 * Đơn có label (KDE Core báo đã mua) → LABEL_CREATED + tracking, trừ tồn kho, ghi tracking về sheet khách —
 * đúng như bước Import tracking file label hiện nay. Đơn KDE Core mua lỗi → ERROR (ghi chú chung, lý do chi tiết
 * cho nhân viên xem trong cửa sổ Mua label).
 */

const LB_TO_KG = 0.45359237;
const IN_TO_CM = 2.54;
// Đơn ở các trạng thái này mới gửi đi mua label (chưa có label). ERROR_UPDATED: khách đã sửa địa chỉ → gửi lại dữ liệu mới.
const SENDABLE = ["EXPORTED", "ERROR", "ERROR_UPDATED"] as const;

export function kdeLabelsEnabled(): boolean {
  return !!kdeBase() && (process.env.KDE_CORE_FULFILLMENT_TOKEN ?? "").trim().length >= 24;
}

/**
 * Nút Mua label hiện khi: đã nối KDE Core (biến môi trường) VÀ admin KDE Core đang bật công tắc (Settings → Company & payment).
 * Hỏi KDE Core tối đa 3 giây; không trả lời được → ẩn nút (an toàn hơn hiện nút rồi lỗi).
 */
export async function kdeLabelsAvailable(): Promise<boolean> {
  if (!kdeLabelsEnabled()) return false;
  try {
    const res = await fetch(`${kdeBase()}/api/internal/fulfillment/status`, { headers: { Authorization: `Bearer ${process.env.KDE_CORE_FULFILLMENT_TOKEN!.trim()}` }, cache: "no-store", signal: AbortSignal.timeout(3000) });
    if (!res.ok) return false;
    return !!((await res.json()) as { enabled?: boolean }).enabled;
  } catch {
    return false;
  }
}

const kdeBase = () => (process.env.KDE_CORE_URL ?? "").trim().replace(/\/+$/, "");

export class KdeError extends Error {
  constructor(message: string, public status = 502) {
    super(message);
  }
}

export async function kdeCall(path: string, init: RequestInit = {}): Promise<Response> {
  if (!kdeLabelsEnabled()) throw new KdeError("Chưa nối KDE Core (thiếu KDE_CORE_URL / KDE_CORE_FULFILLMENT_TOKEN).", 400);
  let res: Response;
  try {
    res = await fetch(`${kdeBase()}${path}`, {
      ...init,
      headers: { Authorization: `Bearer ${process.env.KDE_CORE_FULFILLMENT_TOKEN!.trim()}`, ...(init.body ? { "Content-Type": "application/json" } : {}), ...(init.headers ?? {}) },
      cache: "no-store",
      signal: AbortSignal.timeout(30_000),
    });
  } catch {
    throw new KdeError("Không kết nối được KDE Core. Thử lại sau ít phút.");
  }
  if (res.status === 401) throw new KdeError("KDE Core từ chối mã bí mật (KDE_CORE_FULFILLMENT_TOKEN không khớp).", 502);
  return res;
}

const normalizePostal = (z: string | null) => (z ?? "").normalize("NFKC").replace(/[^A-Za-z0-9]/g, "").toUpperCase();
const whRank = (wh: string) => (wh === "WEST" ? 0 : wh === "EAST" ? 1 : 2);

export type KdeOrder = {
  key: string;
  orderRef: string;
  warehouse: "burnaby" | "mississauga";
  receiver: { name: string; company?: string; phone: string; line1: string; line2?: string; city: string; region: string; postal: string };
  parcel: { kg: number; l: number; w: number; h: number };
  codCad?: number;
  note?: string;
};

/** Đơn của batch chưa có label → dữ liệu gửi KDE Core, đã sắp như file label (Kho → Mặt hàng → Số lượng → Mã đơn). */
export async function batchPayload(batchId: string, onlyKeys?: string[]) {
  const rows = await db
    .select({
      uniqueKey: orders.uniqueKey,
      orderId: orders.orderId,
      status: orders.status,
      name: orders.name,
      lastName: orders.lastName,
      companyName: orders.companyName,
      addressLine1: orders.addressLine1,
      addressLine2: orders.addressLine2,
      additionalAddressInfo: orders.additionalAddressInfo,
      city: orders.city,
      province: orders.province,
      zipcode: orders.zipcode,
      country: orders.country,
      phone: orders.phone,
      quantity: orders.quantity,
      paymentMethod: orders.paymentMethod,
      codAmount: orders.codAmount,
      warehouseCode: orders.warehouseCode,
      productId: orders.productId,
      productName: products.name,
      unitWeightLb: products.unitWeightLb,
      boxCode: orders.boxCode,
      lengthIn: boxes.lengthIn,
      widthIn: boxes.widthIn,
      heightIn: boxes.heightIn,
      emptyWeightLb: boxes.emptyWeightLb,
    })
    .from(orders)
    .leftJoin(products, eq(orders.productId, products.id))
    .leftJoin(boxes, eq(orders.boxCode, boxes.code))
    .where(and(eq(orders.batchId, batchId), inArray(orders.status, [...SENDABLE])));

  const problems: { key: string; orderId: string; error: string }[] = [];
  const list: (KdeOrder & { sort: [number, string, number, string] })[] = [];
  for (const o of rows) {
    if (onlyKeys?.length && !onlyKeys.includes(o.uniqueKey)) continue;
    if (!o.boxCode || o.lengthIn == null) {
      problems.push({ key: o.uniqueKey, orderId: o.orderId, error: "Thiếu loại hộp" });
      continue;
    }
    if (!Number(o.unitWeightLb)) {
      problems.push({ key: o.uniqueKey, orderId: o.orderId, error: "Sản phẩm chưa có cân nặng (unit weight)" });
      continue;
    }
    const cod = o.paymentMethod === "COD" ? Number(o.codAmount ?? 0) : 0;
    if (o.paymentMethod === "COD" && !(cod > 0)) {
      problems.push({ key: o.uniqueKey, orderId: o.orderId, error: "Đơn COD thiếu số tiền thu hộ" });
      continue;
    }
    const wh = o.warehouseCode || orderWarehouse(o.province, o.country);
    const lb = Number(o.emptyWeightLb) + o.quantity * Number(o.unitWeightLb);
    const product = o.productName || o.productId;
    list.push({
      key: o.uniqueKey,
      orderRef: o.orderId,
      warehouse: wh === "EAST" ? "mississauga" : "burnaby",
      receiver: {
        name: [o.name, o.lastName].filter(Boolean).join(" ").trim() || o.companyName || "",
        ...(o.companyName ? { company: o.companyName } : {}),
        phone: o.phone ?? "",
        line1: o.addressLine1 ?? "",
        ...(o.addressLine2 || o.additionalAddressInfo ? { line2: [o.addressLine2, o.additionalAddressInfo].filter(Boolean).join(" ") } : {}),
        city: o.city ?? "",
        region: normalizeProvince(o.province),
        postal: normalizePostal(o.zipcode),
      },
      parcel: {
        kg: Math.round(lb * LB_TO_KG * 1000) / 1000,
        l: Math.round(Number(o.lengthIn) * IN_TO_CM * 10) / 10,
        w: Math.round(Number(o.widthIn) * IN_TO_CM * 10) / 10,
        h: Math.round(Number(o.heightIn) * IN_TO_CM * 10) / 10,
      },
      ...(cod > 0 ? { codCad: cod } : {}),
      // In trên label (dòng tham chiếu 2): mặt hàng × số lượng để đóng gói đúng
      note: `${product} x${o.quantity}`.slice(0, 35),
      sort: [whRank(wh), (product || "").toLowerCase(), o.quantity, o.orderId],
    });
  }
  list.sort((a, b) => {
    for (let i = 0; i < 4; i++) if (a.sort[i] !== b.sort[i]) return a.sort[i] < b.sort[i] ? -1 : 1;
    return 0;
  });
  return { orders: list.map((o) => ({ key: o.key, orderRef: o.orderRef, warehouse: o.warehouse, receiver: o.receiver, parcel: o.parcel, ...(o.codCad ? { codCad: o.codCad } : {}), note: o.note })), problems };
}

export type KdeOrderStatus = {
  key: string;
  orderRef: string;
  state: "queued" | "working" | "quoted" | "booked" | "failed" | "voided";
  carrier: string | null;
  service: string | null;
  costCad: number | null;
  transitDays: number | null;
  trackingNumber: string | null;
  trackingUrl: string | null;
  error: string | null;
  transmitted: boolean;
  cod?: number | null;
  codFeeIncluded?: boolean | null;
};
export type KdeBatchStatus = { enabled?: boolean; batch: string; total: number; pending: number; booked: number; quoted: number; failed: number; voided: number; bookedCad: number; quotedCad: number; orders: KdeOrderStatus[] };

/** Ghi kết quả KDE Core vào đơn: đã mua → LABEL_CREATED (+ trừ kho, ghi sheet); mua lỗi → ERROR. Chạy lại vô hại. */
export async function applyKdeStatus(batchId: string, status: KdeBatchStatus, username: string) {
  const keys = status.orders.map((o) => o.key);
  if (!keys.length) return { labeled: 0, errored: 0 };
  const current = await db.select({ uniqueKey: orders.uniqueKey, status: orders.status }).from(orders).where(and(eq(orders.batchId, batchId), inArray(orders.uniqueKey, keys)));
  const open = new Set(current.filter((c) => (SENDABLE as readonly string[]).includes(c.status)).map((c) => c.uniqueKey));
  const now = new Date();
  const labeled: string[] = [];
  const errored: string[] = [];
  for (const o of status.orders) {
    if (!open.has(o.key)) continue;
    if (o.state === "booked" && o.trackingNumber) {
      await db
        .update(orders)
        .set({ status: "LABEL_CREATED", trackingNumber: o.trackingNumber, trackingUrl: o.trackingUrl || null, shippingCarrier: o.carrier || null, shipDate: now, errorNote: null, updatedAt: now })
        .where(and(eq(orders.uniqueKey, o.key), inArray(orders.status, [...SENDABLE])));
      labeled.push(o.key);
    } else if (o.state === "failed") {
      // Ghi chú chung như khi import label bị từ chối (khách thấy ghi chú này); lý do chi tiết ở cửa sổ Mua label
      const cur = current.find((c) => c.uniqueKey === o.key);
      if (cur?.status === "EXPORTED") {
        await db.update(orders).set({ status: "ERROR", errorNote: "Không tạo được label - cần kiểm tra lại", updatedAt: now }).where(and(eq(orders.uniqueKey, o.key), eq(orders.status, "EXPORTED")));
        errored.push(o.key);
      }
    }
  }
  if (labeled.length) {
    await deductOrdersInventory(labeled, username);
    await syncTrackingBatch(labeled);
    await db.update(batches).set({ exportedAt: now }).where(eq(batches.id, batchId));
  }
  return { labeled: labeled.length, errored: errored.length };
}

/** Huỷ label ở KDE Core xong: đơn về EXPORTED, xoá tracking (mua lại sẽ có tracking mới; tồn kho giữ nguyên vì đã trừ một lần). */
export async function revertVoided(batchId: string, keys: string[]) {
  if (!keys.length) return 0;
  const r = await db
    .update(orders)
    .set({ status: "EXPORTED", trackingNumber: null, trackingUrl: null, shippingCarrier: null, shipDate: null, syncedToSheetAt: null, updatedAt: new Date() })
    .where(and(eq(orders.batchId, batchId), inArray(orders.uniqueKey, keys), eq(orders.status, "LABEL_CREATED")))
    .returning({ k: orders.uniqueKey });
  return r.length;
}
