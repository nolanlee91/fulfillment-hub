"use client";

import { useCallback, useEffect, useState } from "react";
import { Button, Card } from "@/components/ui";

/*
 * Cửa sổ "Mua label (KDE Core)" của một batch (30/11/2026, lib/kde-labels.ts).
 * Hỏi giá (không tốn tiền) → Mua label → theo dõi tiến độ → Tải PDF 4×6 đã sắp → Huỷ label chọn (trước 7 giờ tối).
 */

type OrderStatus = {
  key: string;
  orderRef: string;
  state: "queued" | "working" | "quoted" | "booked" | "failed" | "voided";
  carrier: string | null;
  service: string | null;
  costCad: number | null;
  transitDays: number | null;
  trackingNumber: string | null;
  error: string | null;
  transmitted: boolean;
  cod?: number | null;
  codFeeIncluded?: boolean | null;
};
type Status = { enabled?: boolean; total: number; pending: number; booked: number; quoted: number; failed: number; voided: number; bookedCad: number; quotedCad: number; orders: OrderStatus[] };

const STATE_LABEL: Record<OrderStatus["state"], string> = {
  queued: "Đang chờ",
  working: "Đang mua",
  quoted: "Đã hỏi giá",
  booked: "Có label",
  failed: "Lỗi",
  voided: "Đã huỷ",
};
const money = (v: number | null | undefined) => (v == null ? "—" : `$${Number(v).toFixed(2)}`);

export function KdeLabelsModal({ batchId, onClose, onChanged }: { batchId: string; onClose: () => void; onChanged: () => void }) {
  const [status, setStatus] = useState<Status | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [msg, setMsg] = useState<{ text: string; type: "success" | "error" } | null>(null);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [confirmBuy, setConfirmBuy] = useState(false);

  const refresh = useCallback(async () => {
    const res = await fetch(`/api/batches/${encodeURIComponent(batchId)}/kde-labels`);
    const data = await res.json().catch(() => ({}));
    if (!data.success) {
      setMsg({ text: data.error || "Không đọc được tiến độ từ KDE Core", type: "error" });
      return;
    }
    setStatus(data.status);
    if (data.applied?.labeled || data.applied?.errored) onChanged();
  }, [batchId, onChanged]);

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void refresh();
  }, [refresh]);

  // Còn đơn đang chờ / đang mua → hỏi lại mỗi 3 giây
  useEffect(() => {
    if (!status?.pending) return;
    const t = setTimeout(() => void refresh(), 3000);
    return () => clearTimeout(t);
  }, [status, refresh]);

  async function send(mode: "quote" | "buy") {
    setBusy(mode);
    setMsg(null);
    setConfirmBuy(false);
    try {
      const res = await fetch(`/api/batches/${encodeURIComponent(batchId)}/kde-labels`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ mode }) });
      const data = await res.json().catch(() => ({}));
      if (!data.success) {
        setMsg({ text: data.error || "Gửi KDE Core thất bại", type: "error" });
        return;
      }
      const notes: string[] = [`Đã gửi ${data.accepted ?? 0} đơn`];
      if (data.skipped?.length) notes.push(`${data.skipped.length} đơn đã có label (bỏ qua)`);
      if (data.invalid?.length) notes.push(`${data.invalid.length} đơn sai dữ liệu: ${data.invalid.slice(0, 3).map((i: { key: string; error: string }) => i.error).join("; ")}`);
      if (data.problems?.length) notes.push(`${data.problems.length} đơn chưa gửi: ${data.problems.slice(0, 3).map((p: { orderId: string; error: string }) => `${p.orderId} (${p.error})`).join(", ")}`);
      setMsg({ text: notes.join(" · "), type: data.invalid?.length || data.problems?.length ? "error" : "success" });
      if (data.status) setStatus(data.status);
      else await refresh();
    } finally {
      setBusy(null);
    }
  }

  async function downloadPdf() {
    setBusy("pdf");
    try {
      const res = await fetch(`/api/batches/${encodeURIComponent(batchId)}/kde-labels/pdf`);
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        setMsg({ text: err.error || "Chưa có label để tải", type: "error" });
        return;
      }
      const url = URL.createObjectURL(await res.blob());
      const a = document.createElement("a");
      a.href = url;
      a.download = `labels_${batchId}.pdf`;
      a.click();
      URL.revokeObjectURL(url);
    } finally {
      setBusy(null);
    }
  }

  async function voidSelected() {
    if (!selected.size) return;
    if (!confirm(`Huỷ ${selected.size} label? Đơn sẽ về EXPORTED để mua lại.`)) return;
    setBusy("void");
    try {
      const res = await fetch(`/api/batches/${encodeURIComponent(batchId)}/kde-labels/void`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ keys: [...selected] }) });
      const data = await res.json().catch(() => ({}));
      if (!data.success) setMsg({ text: data.error || "Huỷ thất bại", type: "error" });
      else setMsg({ text: `Đã huỷ ${data.voided.length} label${data.errors.length ? ` · ${data.errors.length} không huỷ được: ${data.errors[0].error}` : ""}`, type: data.errors.length ? "error" : "success" });
      setSelected(new Set());
      onChanged();
      await refresh();
    } finally {
      setBusy(null);
    }
  }

  const toggle = (k: string) => setSelected((s) => {
    const n = new Set(s);
    if (n.has(k)) n.delete(k);
    else n.add(k);
    return n;
  });

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4" style={{ background: "rgba(0,0,0,0.45)" }} onClick={() => !busy && onClose()}>
      <div className="w-full max-w-4xl" onClick={(e) => e.stopPropagation()}>
        <Card>
          <div className="flex items-start justify-between gap-3 mb-2">
            <div>
              <h3 className="font-bold text-base">Mua label qua KDE Core · {batchId}</h3>
              <p className="text-xs mt-1" style={{ color: "var(--text-secondary)" }}>
                Mỗi đơn chọn hãng rẻ nhất (Canada Post hợp đồng hoặc hãng khác). Đơn COD luôn đi Canada Post Expedited, giá đã gồm phí COD. Label 4×6, đã sắp theo kho → mặt hàng → số lượng. Huỷ được tới 7 giờ tối (giờ Vancouver).
              </p>
            </div>
            <Button variant="secondary" onClick={onClose} disabled={!!busy}>Đóng</Button>
          </div>

          {msg && (
            <div className="text-sm rounded px-3 py-2 mb-3" style={{ background: msg.type === "error" ? "var(--color-danger-bg, #fdecec)" : "var(--color-success-bg, #e8f6ee)", color: msg.type === "error" ? "var(--color-danger)" : "var(--color-success)" }}>
              {msg.text}
            </div>
          )}

          {status && status.enabled === false && (
            <div className="text-sm rounded px-3 py-2 mb-3" style={{ background: "var(--color-danger-bg, #fdecec)", color: "var(--color-danger)" }}>
              Admin KDE Core đang tắt chức năng mua label. Label đã mua vẫn tải PDF / huỷ được; đơn đang chờ sẽ mua tiếp khi bật lại.
            </div>
          )}

          <div className="flex flex-wrap items-center gap-2 mb-3">
            <Button variant="secondary" icon="request_quote" onClick={() => send("quote")} disabled={!!busy || status?.enabled === false}>
              {busy === "quote" ? "Đang gửi..." : "Hỏi giá (không mua)"}
            </Button>
            {confirmBuy ? (
              <>
                <span className="text-sm font-semibold">Mua label thật (tính tiền)?</span>
                <Button icon="local_shipping" onClick={() => send("buy")} disabled={!!busy}>{busy === "buy" ? "Đang gửi..." : "Xác nhận mua"}</Button>
                <Button variant="secondary" onClick={() => setConfirmBuy(false)} disabled={!!busy}>Thôi</Button>
              </>
            ) : (
              <Button icon="local_shipping" onClick={() => setConfirmBuy(true)} disabled={!!busy || status?.enabled === false}>Mua label</Button>
            )}
            <Button variant="secondary" icon="picture_as_pdf" onClick={downloadPdf} disabled={!!busy || !status?.booked}>
              {busy === "pdf" ? "Đang tải..." : `Tải PDF (${status?.booked ?? 0})`}
            </Button>
            <Button variant="danger" icon="block" onClick={voidSelected} disabled={!!busy || !selected.size}>
              Huỷ label đã chọn{selected.size ? ` (${selected.size})` : ""}
            </Button>
          </div>

          {status ? (
            <>
              <p className="text-sm mb-2" style={{ color: "var(--text-secondary)" }}>
                {status.total} đơn · <b>{status.booked}</b> có label ({money(status.bookedCad)})
                {status.quoted ? <> · {status.quoted} đã hỏi giá ({money(status.quotedCad)})</> : null}
                {status.pending ? <> · <b>{status.pending}</b> đang xử lý…</> : null}
                {status.failed ? <> · <span style={{ color: "var(--color-danger)" }}>{status.failed} lỗi</span></> : null}
                {status.voided ? <> · {status.voided} đã huỷ</> : null}
              </p>
              <div style={{ maxHeight: 420, overflow: "auto" }}>
                <table className="w-full text-sm">
                  <thead>
                    <tr className="text-left text-[11px] uppercase tracking-wider" style={{ color: "var(--text-muted)" }}>
                      <th className="py-2 pr-2" />
                      <th className="py-2 pr-2">Mã đơn</th>
                      <th className="py-2 pr-2">Trạng thái</th>
                      <th className="py-2 pr-2">Hãng</th>
                      <th className="py-2 pr-2 text-right">Giá</th>
                      <th className="py-2 pr-2">Tracking</th>
                      <th className="py-2">Ghi chú</th>
                    </tr>
                  </thead>
                  <tbody>
                    {status.orders.map((o) => (
                      <tr key={o.key} style={{ borderTop: "1px solid var(--border, #eee)" }}>
                        <td className="py-1.5 pr-2">
                          {o.state === "booked" && !o.transmitted ? <input type="checkbox" checked={selected.has(o.key)} onChange={() => toggle(o.key)} aria-label={`Chọn ${o.orderRef}`} /> : null}
                        </td>
                        <td className="py-1.5 pr-2 font-mono text-xs">{o.orderRef}</td>
                        <td className="py-1.5 pr-2" style={{ color: o.state === "failed" ? "var(--color-danger)" : o.state === "booked" ? "var(--color-success)" : undefined }}>{STATE_LABEL[o.state]}{o.transmitted ? " · đã chốt" : ""}</td>
                        <td className="py-1.5 pr-2">{o.carrier ? `${o.carrier}${o.service ? ` · ${o.service}` : ""}` : "—"}{o.transitDays != null ? <span className="text-xs" style={{ color: "var(--text-muted)" }}> ({o.transitDays} ngày)</span> : null}</td>
                        <td className="py-1.5 pr-2 text-right font-mono">
                          {money(o.costCad)}
                          {o.cod ? <div className="text-[10px]" style={{ color: "var(--text-muted)" }}>COD {money(o.cod)}{o.state === "quoted" && o.codFeeIncluded ? " · gồm phí COD" : ""}</div> : null}
                        </td>
                        <td className="py-1.5 pr-2 font-mono text-xs">{o.trackingNumber ?? "—"}</td>
                        <td className="py-1.5 text-xs" style={{ color: "var(--color-danger)", maxWidth: 260 }}>{o.state === "failed" || o.state === "queued" || o.state === "quoted" ? o.error : null}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </>
          ) : (
            <p className="text-sm" style={{ color: "var(--text-muted)" }}>Batch này chưa gửi sang KDE Core. Bấm “Hỏi giá” để xem giá từng đơn trước, hoặc “Mua label”.</p>
          )}
        </Card>
      </div>
    </div>
  );
}
