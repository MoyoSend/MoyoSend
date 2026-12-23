import { useEffect, useState } from "react";
import { api, type AdminBill } from "../api/client";

// What staff should do next, in plain words, based on the order's state.
function advice(b: AdminBill): string {
  const reason = b.failureReason ?? "";
  if (reason.includes("CARD_REFUND_FAILED")) return "Refunded in our books but the money did not reach the customer. Retry the refund.";
  if (reason.includes("SUPPLIER_ERROR")) return "The supplier did not answer. Check with them whether it was delivered before refunding.";
  if (reason.includes("ESIM_NOT_READY")) return "eSIM ordered but not ready after 30 minutes. Check the eSIM Access console.";
  if (reason.includes("REFUND_MANUALLY")) return "Payment amount mismatch. Check the payment provider and refund by hand.";
  if (b.status === "FUNDS_COLLECTED") return "Paid but never sent to the supplier. Re-check, or refund.";
  if (b.status === "SENT_TO_PROVIDER") return "Waiting on the supplier for a long time. Re-check, or refund.";
  if (b.status === "COMPLIANCE_HOLD") return "Held for compliance review.";
  if (b.status === "FAILED") return "Failed. Refund if the customer was charged.";
  return "";
}

function money(minor: string, currency: string) {
  const v = Number(minor) / 100;
  return currency === "NGN" ? `₦${v.toLocaleString()}` : `${v.toFixed(2)} ${currency}`;
}

export default function AdminBillsPanel() {
  const [filter, setFilter] = useState<"attention" | "all">("attention");
  const [bills, setBills] = useState<AdminBill[]>([]);
  const [loading, setLoading] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function load() {
    setLoading(true);
    setError(null);
    try {
      const res = await api.adminListBills(filter);
      setBills(res.bills);
    } catch {
      setError("Couldn't load orders. Your account may not have staff access (see ADMIN_EMAILS).");
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [filter]);

  async function run(id: string, action: () => Promise<unknown>, failMessage: string) {
    setBusyId(id);
    setError(null);
    try {
      await action();
      await load();
    } catch {
      setError(failMessage);
    } finally {
      setBusyId(null);
    }
  }

  function onRefund(b: AdminBill) {
    const reason = window.prompt("Reason for this refund? (saved in the audit log)");
    if (!reason) return;
    if (!window.confirm(`Refund ${money(b.sendAmount, b.sendCurrency)} to ${b.userEmail}?`)) return;
    run(b.id, () => api.adminRefundBill(b.id, reason), "Refund failed. Check the order's current status.");
  }

  function onResolve(b: AdminBill) {
    const note = window.prompt("What did you check or do? (saved in the audit log)");
    if (!note) return;
    run(b.id, () => api.adminResolveBill(b.id, note), "Couldn't mark it resolved.");
  }

  const closed = (b: AdminBill) => ["SUCCESSFUL", "REFUNDED", "REFUND_INITIATED"].includes(b.status);

  return (
    <div>
      <div className="tabs" style={{ padding: "0 0 16px" }}>
        <button className={filter === "attention" ? "tab active" : "tab"} onClick={() => setFilter("attention")}>
          Needs attention
        </button>
        <button className={filter === "all" ? "tab active" : "tab"} onClick={() => setFilter("all")}>
          All recent orders
        </button>
        <button className="tab" onClick={load} disabled={loading}>
          {loading ? "Loading…" : "Refresh"}
        </button>
      </div>

      {error && <p className="error">{error}</p>}
      {!loading && bills.length === 0 && !error && (
        <p>{filter === "attention" ? "Nothing needs attention right now." : "No orders yet."}</p>
      )}

      {bills.length > 0 && (
        <table>
          <thead>
            <tr>
              <th>Date</th>
              <th>Customer</th>
              <th>Order</th>
              <th>Paid</th>
              <th>Status</th>
              <th>What to do</th>
              <th></th>
            </tr>
          </thead>
          <tbody>
            {bills.map((b) => (
              <tr key={b.id}>
                <td>{new Date(b.createdAt).toLocaleString()}</td>
                <td>{b.userEmail}</td>
                <td>
                  {b.type} · {b.network}
                  <div className="hint">{b.id.slice(0, 8)}… via {b.paymentProvider}</div>
                </td>
                <td>{money(b.sendAmount, b.sendCurrency)}</td>
                <td>
                  {b.status.replace(/_/g, " ")}
                  {b.failureReason && <div className="hint">{b.failureReason}</div>}
                </td>
                <td>{advice(b)}</td>
                <td>
                  <button disabled={busyId === b.id} onClick={() => run(b.id, () => api.adminRecheckBill(b.id), "Re-check failed.")}>
                    Re-check
                  </button>{" "}
                  {b.failureReason?.includes("CARD_REFUND_FAILED") && (
                    <button
                      disabled={busyId === b.id}
                      onClick={() => run(b.id, () => api.adminRetryBillRefund(b.id), "The refund retry failed again.")}
                    >
                      Retry refund
                    </button>
                  )}{" "}
                  {!closed(b) && b.status !== "CREATED" && (
                    <button disabled={busyId === b.id} onClick={() => onRefund(b)}>
                      Refund
                    </button>
                  )}{" "}
                  {b.failureReason?.includes("MANUALLY") && (
                    <button disabled={busyId === b.id} onClick={() => onResolve(b)}>
                      Mark resolved
                    </button>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
  );
}
