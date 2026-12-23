import { useEffect, useMemo, useState } from "react";
import {
  api,
  newIdempotencyKey,
  ApiError,
  type BillKind,
  type BillNetwork,
  type BillDataBundle,
  type BillPayment,
  type Corridor,
  type SavedCard,
} from "../api/client";
import CardPaymentForm from "./CardPaymentForm";
import { stripePromise } from "../lib/stripeClient";

const SEND_ORIGIN_LABELS: Record<string, string> = {
  NGN: "Nigeria — pay in naira",
  GBP: "United Kingdom",
  EUR: "Eurozone",
  USD: "United States",
  MYR: "Malaysia",
};

// Minimum order — kept in sync with MIN_BILL_NGN_MINOR (₦2,000, paying from
// abroad) and MIN_BILL_NGN_LOCAL_MINOR (₦100, paying in naira) on the backend.
const MIN_NGN_MINOR = 200_000;
const MIN_NGN_LOCAL_MINOR = 10_000;
const QUICK_AMOUNTS = [2000, 3000, 5000, 10000];
const QUICK_AMOUNTS_LOCAL = [200, 500, 1000, 2000, 5000];
const PENDING_BILL_KEY = "moyosend_pending_bill";

function money(minor: number, currency: string) {
  if (currency === "NGN") return `₦${(minor / 100).toLocaleString(undefined, { minimumFractionDigits: 2 })}`;
  return `${(minor / 100).toFixed(2)} ${currency}`;
}

function billStatusBadgeClass(status: string) {
  if (["COMPLETED", "SUCCESS", "SUCCESSFUL", "PAID"].includes(status)) return "status-badge-success";
  if (["FAILED", "REJECTED", "REFUNDED"].includes(status)) return "status-badge-fail";
  if (status === "COMPLIANCE_HOLD") return "status-badge-hold";
  return "status-badge-pending";
}

export default function BillPaymentPanel({ initialType = "AIRTIME" }: { initialType?: BillKind }) {
  const [corridors, setCorridors] = useState<Corridor[]>([]);
  const [corridorsLoaded, setCorridorsLoaded] = useState(false);
  const [sendCurrency, setSendCurrency] = useState("");
  const [type, setType] = useState<BillKind>(initialType);
  const [loadingNetworks, setLoadingNetworks] = useState(false);
  const [meterType, setMeterType] = useState<"prepaid" | "postpaid">("prepaid");
  const [accountRef, setAccountRef] = useState("");
  const [verifying, setVerifying] = useState(false);
  const [verified, setVerified] = useState<{ name: string; address?: string } | null>(null);
  const [verifyError, setVerifyError] = useState<string | null>(null);
  const [networks, setNetworks] = useState<BillNetwork[]>([]);
  const [selectedNetwork, setSelectedNetwork] = useState<BillNetwork | null>(null);
  const [bundles, setBundles] = useState<BillDataBundle[]>([]);
  const [loadingBundles, setLoadingBundles] = useState(false);
  const [selectedBundle, setSelectedBundle] = useState<BillDataBundle | null>(null);
  const [phoneNumber, setPhoneNumber] = useState("");
  const [numberConfirmed, setNumberConfirmed] = useState(false);
  const [ngnAmount, setNgnAmount] = useState("2000");
  const [price, setPrice] = useState<{
    rate: number;
    baseMinor: number;
    feeMinor: number;
    totalMinor: number;
  } | null>(null);
  const [estimating, setEstimating] = useState(false);
  const [sending, setSending] = useState(false);
  const [result, setResult] = useState<"success" | "hold" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [history, setHistory] = useState<BillPayment[]>([]);
  const [savedCards, setSavedCards] = useState<SavedCard[]>([]);
  const [selectedCardId, setSelectedCardId] = useState<string>("new");
  const [savePaymentMethod, setSavePaymentMethod] = useState(false);
  const [confirmingSavedCard, setConfirmingSavedCard] = useState(false);
  const [creatingIntent, setCreatingIntent] = useState(false);
  const [clientSecret, setClientSecret] = useState<string | null>(null);
  const [pendingSubmit, setPendingSubmit] = useState<{ ref: string; sendAmountMinor: string } | null>(null);
  const [ngnEnabled, setNgnEnabled] = useState(false);
  const [esimEnabled, setEsimEnabled] = useState(false);
  // NGN per 1 unit of the customer's currency, so plan cards can show prices
  // in the currency they will actually pay in (null while loading / for NGN).
  const [cardRate, setCardRate] = useState<number | null>(null);
  const [returnMessage, setReturnMessage] = useState<string | null>(null);

  const isNgn = sendCurrency === "NGN";
  const minNgnMinor = isNgn ? (type === "ELECTRICITY" ? 200_000 : MIN_NGN_LOCAL_MINOR) : type === "ESIM" ? 150_000 : MIN_NGN_MINOR;

  useEffect(() => {
    Promise.all([
      api.listCorridors(),
      api.getConfig().catch(() => ({ ngnCheckout: false, features: { esim: false } })),
    ]).then(([{ corridors }, config]) => {
      const ngCorridors = corridors.filter((c) => c.receiveCountry === "NG");
      setCorridors(ngCorridors);
      const ngn = Boolean(config.ngnCheckout);
      setNgnEnabled(ngn);
      setEsimEnabled(Boolean((config as { features?: { esim?: boolean } }).features?.esim));
      if (ngn) setSendCurrency("NGN");
      else if (ngCorridors.length > 0 && ngCorridors[0]) setSendCurrency(ngCorridors[0].sendCurrency);
      setCorridorsLoaded(true);
    });
  }, []);

  // Back from Paystack: confirm the payment with the server and show the outcome.
  useEffect(() => {
    let id: string | null = null;
    try {
      id = sessionStorage.getItem(PENDING_BILL_KEY);
    } catch {
      /* ignore */
    }
    if (!id) return;
    try {
      sessionStorage.removeItem(PENDING_BILL_KEY);
    } catch {
      /* ignore */
    }
    window.history.replaceState({}, "", "/dashboard?tab=bills");
    // The order can be mid-flight (the Paystack webhook may be delivering it
    // at this very moment), so re-check a few times before giving up.
    const orderId = id;
    let cancelled = false;
    async function check(attempt: number) {
      try {
        const { billPayment } = await api.verifyBillPayment(orderId);
        if (cancelled) return;
        const s = billPayment.status;
        if (["SENT_TO_PROVIDER", "SUCCESSFUL"].includes(s)) {
          setReturnMessage("Payment received. Your order is on its way — check the history below for status.");
          setResult("success");
        } else if (s === "REFUNDED") {
          setReturnMessage("The network couldn't deliver this order, so your payment has been refunded.");
          setResult("success");
        } else if (["CREATED", "FUNDS_COLLECTED"].includes(s)) {
          if (attempt < 8) {
            setTimeout(() => check(attempt + 1), 2000);
          } else if (s === "CREATED") {
            setError("We haven't received your payment yet. If you were charged, it will update here shortly.");
          } else {
            setReturnMessage("Payment received. We're still processing your order — check the history below for status.");
            setResult("success");
          }
        } else {
          setError("Something went wrong with this order. If you were charged, contact support and we'll fix it.");
        }
      } catch {
        if (!cancelled) setError("Couldn't confirm your payment. If you were charged, it will update shortly.");
      }
    }
    check(0);
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    api
      .listPaymentMethods()
      .then(({ cards }) => setSavedCards(cards))
      .catch(() => {});
  }, []);

  const sendCurrencyOptions = useMemo(() => {
    const seen = new Set<string>();
    const list: string[] = ngnEnabled ? ["NGN"] : [];
    for (const c of corridors) {
      if (!seen.has(c.sendCurrency)) {
        seen.add(c.sendCurrency);
        list.push(c.sendCurrency);
      }
    }
    return list;
  }, [corridors, ngnEnabled]);

  useEffect(() => {
    let stale = false;
    setNetworks([]);
    setSelectedNetwork(null);
    setLoadingNetworks(true);
    api
      .listBillNetworks(type)
      .then(({ networks }) => {
        if (stale) return;
        setNetworks(networks);
        setSelectedNetwork(networks[0] ?? null);
      })
      .catch(() => {})
      .finally(() => {
        if (!stale) setLoadingNetworks(false);
      });
    return () => {
      stale = true;
    };
  }, [type]);

  // A different provider, meter type or number invalidates any earlier lookup.
  useEffect(() => {
    setVerified(null);
    setVerifyError(null);
  }, [type, selectedNetwork, meterType, accountRef]);

  const needsAccount = type === "ELECTRICITY" || type === "TV";
  const usesBundles = type === "DATA" || type === "TV" || type === "ESIM";
  const needsPhone = type !== "ESIM";

  async function verifyAccountNow() {
    if (!selectedNetwork || !accountRef.trim()) return;
    setVerifying(true);
    setVerifyError(null);
    setVerified(null);
    try {
      const itemCode = type === "ELECTRICITY" ? meterType : selectedNetwork.itemCode;
      const r = await api.verifyBillAccount(selectedNetwork.billerCode, accountRef.trim(), itemCode);
      if (r.valid) setVerified({ name: r.customerName ?? "Account found", address: r.address });
      else setVerifyError(r.message ?? "We couldn't find that account. Please check the number.");
    } catch {
      setVerifyError("We couldn't check that number right now. Please try again.");
    } finally {
      setVerifying(false);
    }
  }

  useEffect(() => {
    if (!usesBundles || !selectedNetwork) {
      setBundles([]);
      setSelectedBundle(null);
      return;
    }
    setLoadingBundles(true);
    setSelectedBundle(null);
    api
      .listDataBundles(selectedNetwork.billerCode)
      .then(({ bundles }) => setBundles(bundles))
      .catch(() => setBundles([]))
      .finally(() => setLoadingBundles(false));
  }, [usesBundles, selectedNetwork]);

  useEffect(() => {
    setCardRate(null);
    if (!sendCurrency || sendCurrency === "NGN") return;
    let cancelled = false;
    api
      .getBillPrice(sendCurrency, 200_000)
      .then((p) => {
        if (!cancelled) setCardRate(p.rate);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [sendCurrency]);

  useEffect(() => {
    api.listBillPayments().then(({ billPayments }) => setHistory(billPayments));
  }, [result]);

  // The naira amount being bought (in kobo), or null if not chosen yet.
  const targetNgnMinor =
    usesBundles ? (selectedBundle ? Number(selectedBundle.amountNgnMinor) : null) : Number(ngnAmount) * 100;
  const belowMinimum = targetNgnMinor !== null && targetNgnMinor > 0 && targetNgnMinor < minNgnMinor;

  // Live price breakdown from the server — the exact same numbers the
  // backend will charge, so what the customer sees is what they pay.
  useEffect(() => {
    if (!sendCurrency || !targetNgnMinor || targetNgnMinor <= 0 || belowMinimum) {
      setPrice(null);
      return;
    }
    let cancelled = false;
    setEstimating(true);
    const request = isNgn
      ? api.getNgnBillPrice(Math.round(targetNgnMinor)).then((p) => ({
          rate: 1,
          baseMinor: p.ngnAmountMinor,
          feeMinor: p.feeMinor,
          totalMinor: p.totalMinor,
        }))
      : api.getBillPrice(sendCurrency, Math.round(targetNgnMinor), type);
    request
      .then((p) => {
        if (cancelled) return;
        setPrice({
          rate: p.rate,
          baseMinor: Number(p.baseMinor),
          feeMinor: Number(p.feeMinor),
          totalMinor: Number(p.totalMinor),
        });
      })
      .catch(() => {
        if (!cancelled) setPrice(null);
      })
      .finally(() => {
        if (!cancelled) setEstimating(false);
      });
    return () => {
      cancelled = true;
    };
  }, [sendCurrency, targetNgnMinor, belowMinimum, isNgn]);

  // Naira checkout: create the order, then hand the customer to Paystack's
  // hosted page (card, bank transfer or USSD). Delivery happens only after
  // Paystack confirms payment.
  async function startNgnCheckout() {
    if (!selectedNetwork || (needsPhone && !phoneNumber) || belowMinimum) return;
    if (usesBundles && !selectedBundle) return;
    if (needsAccount && !verified) return;
    setError(null);
    setCreatingIntent(true);
    try {
      const itemCode = usesBundles
        ? selectedBundle!.itemCode
        : type === "ELECTRICITY"
          ? meterType
          : selectedNetwork.itemCode;
      const res = await api.createNgnCheckout(
        {
          type,
          network: selectedNetwork.network,
          billerCode: selectedNetwork.billerCode,
          itemCode,
          phoneNumber: needsPhone ? phoneNumber : undefined,
          accountRef: needsAccount ? accountRef.trim() : undefined,
          ngnAmountMinor: usesBundles ? undefined : String(Math.round(Number(ngnAmount) * 100)),
        },
        newIdempotencyKey()
      );
      if (!res.authorizationUrl) throw new Error("no checkout url");
      try {
        sessionStorage.setItem(PENDING_BILL_KEY, res.billPaymentId);
      } catch {
        /* the webhook still fulfils the order even if we can't remember it here */
      }
      window.location.href = res.authorizationUrl;
    } catch (err) {
      console.error("startNgnCheckout failed:", err);
      setError("Couldn't start the payment. Please try again.");
      setCreatingIntent(false);
    }
  }

  // Exact amount to charge right now — fetched fresh when the user taps Pay.
  async function computeChargeAmount(): Promise<string | null> {
    if (!targetNgnMinor || targetNgnMinor <= 0 || belowMinimum) return null;
    const p = await api.getBillPrice(sendCurrency, Math.round(targetNgnMinor), type);
    return p.totalMinor;
  }

  async function startPayment() {
    if (!selectedNetwork || (needsPhone && !phoneNumber) || !sendCurrency) return;
    if (usesBundles && !selectedBundle) return;
    if (needsAccount && !verified) return;
    if (!usesBundles && !(Number(ngnAmount) > 0)) return;
    if (belowMinimum) return;
    setError(null);
    setCreatingIntent(true);
    try {
      const sendAmountMinor = await computeChargeAmount();
      if (!sendAmountMinor) {
        setError("Couldn't calculate the amount to charge. Please try again.");
        return;
      }
      const ref = newIdempotencyKey();

      if (selectedCardId !== "new") {
        const res = await api.createPaymentIntent(sendAmountMinor, sendCurrency, ref, {
          paymentMethodId: selectedCardId,
        });

        if (res.status === "succeeded") {
          await submitBillPayment(res.paymentIntentId, sendAmountMinor, ref);
          return;
        }

        if (res.status === "requires_action") {
          setConfirmingSavedCard(true);
          const stripe = await stripePromise;
          if (!stripe) {
            setError("Payment couldn't be verified. Please try again.");
            setConfirmingSavedCard(false);
            return;
          }
          const { error: actionError, paymentIntent } = await stripe.confirmCardPayment(res.clientSecret);
          setConfirmingSavedCard(false);
          if (actionError || !paymentIntent || paymentIntent.status !== "succeeded") {
            setError(actionError?.message ?? "This card couldn't be verified. Please try a different card.");
            return;
          }
          await submitBillPayment(paymentIntent.id, sendAmountMinor, ref);
          return;
        }

        setError("This card was declined. Please try a different card.");
        return;
      }

      const res = await api.createPaymentIntent(sendAmountMinor, sendCurrency, ref, { savePaymentMethod });
      setPendingSubmit({ ref, sendAmountMinor });
      setClientSecret(res.clientSecret);
    } catch (err) {
      console.error("startPayment failed:", err);
      setError("Couldn't start the payment. Please try again.");
    } finally {
      setCreatingIntent(false);
      setConfirmingSavedCard(false);
    }
  }

  async function submitBillPayment(paymentIntentId: string, sendAmountMinor: string, ref: string) {
    if (!selectedNetwork || (needsPhone && !phoneNumber) || !sendCurrency) return;
    setError(null);
    setSending(true);
    try {
      const itemCode = usesBundles
        ? selectedBundle!.itemCode
        : type === "ELECTRICITY"
          ? meterType
          : selectedNetwork.itemCode;
      const ngnAmountMinor = usesBundles ? undefined : String(Math.round(Number(ngnAmount) * 100));
      const res = await api.createBillPayment(
        {
          type,
          network: selectedNetwork.network,
          billerCode: selectedNetwork.billerCode,
          itemCode,
          phoneNumber: needsPhone ? phoneNumber : undefined,
          accountRef: needsAccount ? accountRef.trim() : undefined,
          ngnAmountMinor,
          sendCurrency,
          paymentIntentId,
          sendAmountMinor,
        },
        ref
      );
      setResult(res.billPayment ? "success" : "hold");
    } catch (err) {
      if (err instanceof ApiError && err.status === 202) {
        setResult("hold");
      } else {
        setError("Couldn't complete this payment. Please check the details and try again.");
      }
    } finally {
      setSending(false);
    }
  }

  function resetForm() {
    setResult(null);
    setReturnMessage(null);
    setError(null);
    setPhoneNumber("");
    setAccountRef("");
    setNumberConfirmed(false);
    setNgnAmount("2000");
    setSelectedBundle(null);
    setPrice(null);
    setSelectedCardId("new");
    setSavePaymentMethod(false);
    setClientSecret(null);
    setPendingSubmit(null);
  }

  if (corridorsLoaded && sendCurrencyOptions.length === 0 && !returnMessage) {
    return (
      <section className="empty-state">
        <h2>Pay bills in Nigeria</h2>
        <p className="muted">No send corridors to Nigeria are currently configured.</p>
      </section>
    );
  }

  if (result) {
    return (
      <section>
        <h2>Pay bills in Nigeria</h2>
        <div className="empty-state">
          {result === "success" && (
            <p className="success">{returnMessage ?? "Payment submitted — check history below for status."}</p>
          )}
          {result === "hold" && <p className="warn">This payment needs a quick manual review before it can proceed.</p>}
          <button className="btn-primary" onClick={resetForm}>
            Make another payment
          </button>
        </div>
      </section>
    );
  }

  return (
    <section>
      <h2>Pay bills in Nigeria</h2>
      <div className="send-form">
        <label>
          You are paying from
          <select value={sendCurrency} onChange={(e) => setSendCurrency(e.target.value)}>
            {sendCurrencyOptions.map((currency) => (
              <option key={currency} value={currency}>
                {SEND_ORIGIN_LABELS[currency] ?? currency}
                {currency === "NGN" ? "" : ` (${currency})`}
              </option>
            ))}
          </select>
        </label>
        <label>
          Type
          <select value={type} onChange={(e) => setType(e.target.value as BillKind)}>
            <option value="AIRTIME">Airtime</option>
            <option value="DATA">Data bundle</option>
            <option value="ELECTRICITY">Electricity</option>
            <option value="TV">TV subscription</option>
            {esimEnabled && <option value="ESIM">Travel eSIM</option>}
          </select>
        </label>
        <label>
          {type === "ELECTRICITY" ? "Electricity company" : type === "TV" ? "TV provider" : type === "ESIM" ? "Destination" : "Network"}
          <select
            value={selectedNetwork?.billerCode ?? ""}
            onChange={(e) => setSelectedNetwork(networks.find((n) => n.billerCode === e.target.value) ?? null)}
          >
            {networks.length === 0 && <option value="">{loadingNetworks ? "Loading…" : "None available"}</option>}
            {networks.map((n) => (
              <option key={n.billerCode} value={n.billerCode}>
                {n.network}
              </option>
            ))}
          </select>
        </label>
        {type === "ELECTRICITY" && (
          <label>
            Meter type
            <select value={meterType} onChange={(e) => setMeterType(e.target.value as "prepaid" | "postpaid")}>
              <option value="prepaid">Prepaid</option>
              <option value="postpaid">Postpaid</option>
            </select>
          </label>
        )}
        {needsAccount && (
          <div>
            <label>
              {type === "ELECTRICITY" ? "Meter number" : "Smartcard / IUC number"}
              <input
                type="text"
                inputMode="numeric"
                value={accountRef}
                onChange={(e) => {
                  setAccountRef(e.target.value.replace(/\s/g, ""));
                  setNumberConfirmed(false);
                }}
              />
            </label>
            <button
              type="button"
              className="btn-secondary"
              disabled={verifying || !accountRef.trim() || !selectedNetwork}
              onClick={verifyAccountNow}
            >
              {verifying ? "Checking…" : "Verify"}
            </button>
            {verified && (
              <p className="success">
                {verified.name}
                {verified.address ? ` — ${verified.address}` : ""}
              </p>
            )}
            {verifyError && <p className="error">{verifyError}</p>}
          </div>
        )}
        {needsPhone && (
        <label>
          {needsAccount ? "Your phone number (for the receipt)" : "Phone number"}
          <input
            type="tel"
            placeholder="e.g. 08012345678"
            value={phoneNumber}
            onChange={(e) => {
              setPhoneNumber(e.target.value);
              if (!needsAccount) setNumberConfirmed(false);
            }}
          />
        </label>
        )}
        <p className="number-warning">
          {type === "ESIM"
            ? "Your phone must support eSIM and be network-unlocked. You will get an install link right after payment. eSIMs cannot be refunded once delivered. If we fail to deliver, you are refunded automatically."
            : needsAccount
            ? "Check the name shown after Verify matches the account holder. Payments to the wrong meter or smartcard cannot be recovered. If the provider fails to deliver, you are refunded automatically."
            : "Double-check this number. Airtime and data sent to the wrong number cannot be recovered or refunded. If the network fails to deliver, you are refunded automatically."}
        </p>

        {usesBundles ? (
          <div className="bundle-picker">
            <span className="hint">{type === "TV" ? "Choose a package" : type === "ESIM" ? "Choose a data plan" : "Choose a data bundle"}</span>
            {loadingBundles && <p className="muted">Loading bundles…</p>}
            {!loadingBundles && selectedNetwork && bundles.length === 0 && (
              <p className="muted">No bundles found for this network right now.</p>
            )}
            <div className="bundle-list">
              {bundles.map((b) => (
                <button
                  type="button"
                  key={b.itemCode}
                  className={`bundle-card ${selectedBundle?.itemCode === b.itemCode ? "bundle-card-selected" : ""}`}
                  onClick={() => setSelectedBundle(b)}
                >
                  <div className="bundle-card-name">{b.name}</div>
                  <div className="bundle-card-meta">
                    {b.validityDays ? `${b.validityDays} day${b.validityDays === 1 ? "" : "s"}` : "—"}
                  </div>
                  <div className="bundle-card-price">
                    {!isNgn && cardRate
                      ? money(Math.ceil(Number(b.amountNgnMinor) / cardRate), sendCurrency)
                      : `NGN ${(Number(b.amountNgnMinor) / 100).toFixed(2)}`}
                  </div>
                </button>
              ))}
            </div>
          </div>
        ) : (
          <div>
            <label>
              {type === "ELECTRICITY" ? "How much electricity? (NGN)" : "How much airtime? (NGN)"}
              <input
                type="number"
                min={minNgnMinor / 100}
                step="100"
                value={ngnAmount}
                onChange={(e) => setNgnAmount(e.target.value)}
              />
            </label>
            <div className="quick-amounts">
              {(isNgn ? QUICK_AMOUNTS_LOCAL : QUICK_AMOUNTS).map((a) => (
                <button
                  type="button"
                  key={a}
                  className={Number(ngnAmount) === a ? "quick-amount quick-amount-selected" : "quick-amount"}
                  onClick={() => setNgnAmount(String(a))}
                >
                  ₦{a.toLocaleString()}
                </button>
              ))}
            </div>
          </div>
        )}

        {belowMinimum && (
          <p className="hint">
            The minimum order is ₦{(minNgnMinor / 100).toLocaleString()}.{" "}
            {usesBundles ? "Please choose a larger package." : "Please enter a larger amount."}
          </p>
        )}

        {estimating && <p className="hint">Calculating your price…</p>}
        {price && !estimating && targetNgnMinor && (
          <div className="price-breakdown">
            <div className="price-row">
              <span>
                {{ AIRTIME: "Airtime", DATA: "Data bundle", ELECTRICITY: "Electricity", TV: "TV subscription", ESIM: "Travel eSIM" }[type]} (₦{(targetNgnMinor / 100).toLocaleString()})
              </span>
              <span>{money(price.baseMinor, sendCurrency)}</span>
            </div>
            {!isNgn && (
              <div className="price-row price-row-muted">
                <span>
                  Exchange rate: 1 {sendCurrency} = ₦{price.rate.toFixed(2)} (real market rate, no markup)
                </span>
                <span />
              </div>
            )}
            {price.feeMinor > 0 && (
              <div className="price-row">
                <span>Service fee</span>
                <span>{money(price.feeMinor, sendCurrency)}</span>
              </div>
            )}
            <div className="price-row price-total">
              <span>You pay</span>
              <span>{money(price.totalMinor, sendCurrency)}</span>
            </div>
          </div>
        )}

        {price && (
          <label className="checkbox-label number-confirm">
            <input type="checkbox" checked={numberConfirmed} onChange={(e) => setNumberConfirmed(e.target.checked)} />
            <span>
              {type === "ESIM" ? (
                "I have checked that my phone supports eSIM and the destination is correct. I understand there is no refund once the eSIM is delivered."
              ) : (
                <>
                  I have checked that <strong>{(needsAccount ? accountRef : phoneNumber) || "the number"}</strong> is
                  correct and I understand there is no refund for a wrong {needsAccount ? "meter or smartcard" : "number"}.
                </>
              )}
            </span>
          </label>
        )}

        {isNgn && price && (
          <p className="hint">You'll choose card, bank transfer or USSD on the next secure page.</p>
        )}

        {!isNgn && savedCards.length > 0 && !clientSecret && (
          <label>
            Pay with
            <select value={selectedCardId} onChange={(e) => setSelectedCardId(e.target.value)}>
              {savedCards.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.brand} •••• {c.last4} (exp {String(c.expMonth).padStart(2, "0")}/{c.expYear})
                </option>
              ))}
              <option value="new">Use a new card</option>
            </select>
          </label>
        )}

        {!isNgn && selectedCardId === "new" && !clientSecret && (
          <label className="checkbox-label">
            <input
              type="checkbox"
              checked={savePaymentMethod}
              onChange={(e) => setSavePaymentMethod(e.target.checked)}
            />
            Save this card for future use
          </label>
        )}

        {error && <p className="error">{error}</p>}

        {clientSecret ? (
          <CardPaymentForm
            clientSecret={clientSecret}
            onSuccess={(paymentIntentId) => {
              setClientSecret(null);
              if (pendingSubmit) submitBillPayment(paymentIntentId, pendingSubmit.sendAmountMinor, pendingSubmit.ref);
            }}
            onCancel={() => setClientSecret(null)}
          />
        ) : confirmingSavedCard ? (
          <button className="btn-primary" disabled>
            Verifying your card…
          </button>
        ) : sending ? (
          <button className="btn-primary" disabled>
            Sending…
          </button>
        ) : (
          <button
            className="btn-primary"
            disabled={
              !selectedNetwork ||
              (needsPhone && !phoneNumber) ||
              !sendCurrency ||
              creatingIntent ||
              belowMinimum ||
              !price ||
              !numberConfirmed ||
              (needsAccount && !verified) ||
              (usesBundles ? !selectedBundle : !(Number(ngnAmount) > 0))
            }
            onClick={isNgn ? startNgnCheckout : startPayment}
          >
            {creatingIntent ? "Preparing payment…" : price ? `Pay ${money(price.totalMinor, sendCurrency)}` : "Pay"}
          </button>
        )}
      </div>

      {history.length > 0 && (
        <>
          <h3>Recent bill payments</h3>
          <table className="txn-table">
            <thead>
              <tr>
                <th>Date</th>
                <th>Type</th>
                <th>Network</th>
                <th>Amount</th>
                <th>Status</th>
              </tr>
            </thead>
            <tbody>
              {history.map((b) => (
                <tr key={b.id}>
                  <td>{new Date(b.createdAt).toLocaleString()}</td>
                  <td>{{ AIRTIME: "Airtime", DATA: "Data", ELECTRICITY: "Electricity", TV: "TV", ESIM: "eSIM" }[b.type]}</td>
                  <td>
                    {b.network}
                    {b.deliveryToken && b.type === "ELECTRICITY" && (
                      <div className="hint">Token: {b.deliveryToken}</div>
                    )}
                    {b.deliveryToken && b.type === "ESIM" && (
                      <div className="hint">
                        <a href={b.deliveryToken} target="_blank" rel="noopener noreferrer">
                          Install eSIM
                        </a>
                        {" · "}
                        <a href="/esim-help" target="_blank" rel="noopener noreferrer">
                          How to install
                        </a>
                      </div>
                    )}
                  </td>
                  <td>
                    {(Number(b.sendAmount) / 100).toFixed(2)} {b.sendCurrency}
                  </td>
                  <td>
                    <span className={`status-badge ${billStatusBadgeClass(b.status)}`}>
                      {b.status.replace(/_/g, " ")}
                    </span>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </>
      )}
    </section>
  );
}