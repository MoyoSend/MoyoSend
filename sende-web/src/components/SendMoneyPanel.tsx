import { useEffect, useMemo, useState } from "react";
import {
  api,
  ApiError,
  newIdempotencyKey,
  type Corridor,
  type Quote,
  type Recipient,
  type SavedCard,
  type WalletBalance,
} from "../api/client";
import CardPaymentForm from "./CardPaymentForm";
import { stripePromise } from "../lib/stripeClient";

interface RepeatTransferPrefill {
  recipientId: string;
  sendCurrency: string;
  receiveCountry: string;
  amount: string;
}

interface Props {
  recipients: Recipient[];
  onNeedRecipient: () => void;
  onSent: () => void;
  prefill?: RepeatTransferPrefill | null;
  onPrefillConsumed?: () => void;
}

const SEND_ORIGIN_LABELS: Record<string, string> = {
  GBP: "United Kingdom",
  EUR: "Eurozone",
  USD: "United States",
  MYR: "Malaysia",
};

const RECEIVE_COUNTRY_LABELS: Record<string, string> = {
  NG: "Nigeria",
  GH: "Ghana",
  SN: "Senegal",
  KE: "Kenya",
  UG: "Uganda",
  TZ: "Tanzania",
  ZM: "Zambia",
  CM: "Cameroon",
  CI: "Côte d'Ivoire",
  SL: "Sierra Leone",
  ZA: "South Africa",
};

export default function SendMoneyPanel({ recipients, onNeedRecipient, onSent, prefill, onPrefillConsumed }: Props) {
  const [corridors, setCorridors] = useState<Corridor[]>([]);
  const [sendCurrency, setSendCurrency] = useState<string>(prefill?.sendCurrency ?? "");
  const [receiveCountry, setReceiveCountry] = useState<string>(prefill?.receiveCountry ?? "");
  const [recipientId, setRecipientId] = useState<string>(prefill?.recipientId ?? "");
  const [amount, setAmount] = useState<string>(prefill?.amount ?? "100");
  const [quote, setQuote] = useState<Quote | null>(null);
  const [quoteLoading, setQuoteLoading] = useState(false);
  const [creatingIntent, setCreatingIntent] = useState(false);
  const [clientSecret, setClientSecret] = useState<string | null>(null);
  const [transactionRef, setTransactionRef] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const [result, setResult] = useState<"success" | "hold" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [savedCards, setSavedCards] = useState<SavedCard[]>([]);
  const [walletBalances, setWalletBalances] = useState<WalletBalance[]>([]);
  const [selectedCardId, setSelectedCardId] = useState<string>("new");
  const [savePaymentMethod, setSavePaymentMethod] = useState(false);
  const [confirmingSavedCard, setConfirmingSavedCard] = useState(false);
  const [openBankingAvailable, setOpenBankingAvailable] = useState(false);
  const [redirectingToBank, setRedirectingToBank] = useState(false);

  const OPEN_BANKING_PENDING_KEY = "moyosend_pending_open_banking";

  useEffect(() => {
    if (prefill) onPrefillConsumed?.();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    api.listCorridors().then(({ corridors }) => {
      setCorridors(corridors);
      if (!prefill && corridors.length > 0 && corridors[0]) {
        setSendCurrency(corridors[0].sendCurrency);
        setReceiveCountry(corridors[0].receiveCountry);
      }
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    api
      .listPaymentMethods()
      .then(({ cards }) => setSavedCards(cards))
      .catch(() => {});
    api
      .getWalletBalances()
      .then(({ balances }) => setWalletBalances(balances))
      .catch(() => {});
    api
      .getFundingMethods()
      .then(({ openBanking }) => setOpenBankingAvailable(openBanking))
      .catch(() => {});
  }, []);

  // Resume after the payer comes back from authorising a bank payment.
  // GoCardless's own redirect happens as a full page navigation (there's
  // no SPA-friendly way around leaving the app to approve in the bank's
  // own site/app), so the in-memory state from before the redirect is
  // gone — the pending transfer's details are recovered from localStorage
  // instead, keyed against the billing request id we embedded in our own
  // return URL.
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    if (params.get("ob") !== "1") return;

    // Clean the query param either way so a refresh doesn't replay this.
    const url = new URL(window.location.href);
    url.searchParams.delete("ob");
    window.history.replaceState({}, "", url.toString());

    const pendingRaw = localStorage.getItem(OPEN_BANKING_PENDING_KEY);
    if (!pendingRaw) return;
    localStorage.removeItem(OPEN_BANKING_PENDING_KEY);

    try {
      const pending = JSON.parse(pendingRaw) as {
        ref: string;
        billingRequestId: string;
        recipientId: string;
        corridorId: string;
        sendAmountMinor: string;
      };
      setTransactionRef(pending.ref);
      setRedirectingToBank(false);
      sendTransaction(pending.ref, undefined, false, undefined, pending.billingRequestId, {
        recipientId: pending.recipientId,
        corridorId: pending.corridorId,
        sendAmountMinor: pending.sendAmountMinor,
      });
    } catch {
      // Malformed/expired pending record — nothing to resume.
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const sendOrigins = useMemo(() => {
    const seen = new Set<string>();
    const list: string[] = [];
    for (const c of corridors) {
      if (!seen.has(c.sendCurrency)) {
        seen.add(c.sendCurrency);
        list.push(c.sendCurrency);
      }
    }
    return list;
  }, [corridors]);

  const receiveOptions = useMemo(
    () => corridors.filter((c) => c.sendCurrency === sendCurrency),
    [corridors, sendCurrency]
  );

  useEffect(() => {
    if (receiveOptions.length === 0) return;
    if (!receiveOptions.some((c) => c.receiveCountry === receiveCountry)) {
      const first = receiveOptions[0];
      if (first) setReceiveCountry(first.receiveCountry);
    }
  }, [receiveOptions]); // eslint-disable-line react-hooks/exhaustive-deps

  const selectedCorridor = corridors.find(
    (c) => c.sendCurrency === sendCurrency && c.receiveCountry === receiveCountry
  );

  const walletBalanceForCurrency = walletBalances.find((b) => b.currency === sendCurrency) ?? null;

  useEffect(() => {
    setQuote(null);
    if (!selectedCorridor) return;
    setQuoteLoading(true);
    api
      .getQuote(selectedCorridor.sendCurrency, selectedCorridor.receiveCurrency, selectedCorridor.id)
      .then(setQuote)
      .catch(() => setError("Couldn't fetch a live rate right now."))
      .finally(() => setQuoteLoading(false));
  }, [selectedCorridor?.id]); // eslint-disable-line react-hooks/exhaustive-deps

  async function startPayment() {
    if (!selectedCorridor || !recipientId) return;
    setError(null);
    setCreatingIntent(true);
    try {
      const sendAmountMinor = String(Math.round(Number(amount) * 100));
      const ref = newIdempotencyKey();

      if (selectedCardId === "wallet") {
        setTransactionRef(ref);
        await sendTransaction(ref, undefined, true);
        return;
      }

      if (selectedCardId === "bank") {
        setTransactionRef(ref);
        // A fixed marker is enough — only one Open Banking payment can be
        // in flight at a time, so on return we just read whatever's in
        // localStorage rather than needing GoCardless to echo an id back.
        const returnUrl = new URL(window.location.href);
        returnUrl.search = "";
        returnUrl.searchParams.set("ob", "1");

        const { billingRequestId, authorisationUrl } = await api.startOpenBankingPayment(
          sendAmountMinor,
          sendCurrency,
          ref,
          returnUrl.toString()
        );
        localStorage.setItem(
          OPEN_BANKING_PENDING_KEY,
          JSON.stringify({
            ref,
            billingRequestId,
            recipientId,
            corridorId: selectedCorridor.id,
            sendAmountMinor,
          })
        );
        setRedirectingToBank(true);
        window.location.href = authorisationUrl;
        return;
      }

      if (selectedCardId !== "new") {
        // Charging a saved card — the backend confirms it immediately, so
        // there's no card entry UI to show. We only need to step in if the
        // issuing bank demands 3D Secure authentication.
        const res = await api.createPaymentIntent(sendAmountMinor, sendCurrency, ref, {
          paymentMethodId: selectedCardId,
        });
        setTransactionRef(ref);

        if (res.status === "succeeded") {
          await sendTransaction(ref, res.paymentIntentId, false);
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
          await sendTransaction(ref, paymentIntent.id, false);
          return;
        }

        setError("This card was declined. Please try a different card.");
        return;
      }

      const res = await api.createPaymentIntent(sendAmountMinor, sendCurrency, ref, { savePaymentMethod });
      setTransactionRef(ref);
      setClientSecret(res.clientSecret);
    } catch (err) {
      console.error("startPayment failed:", err);
      setError("Couldn't start the payment. Please try again.");
    } finally {
      setCreatingIntent(false);
      setConfirmingSavedCard(false);
    }
  }

  async function sendTransaction(
    ref: string,
    paymentIntentId: string | undefined,
    payFromWallet: boolean,
    mfaCode?: string,
    gocardlessBillingRequestId?: string,
    // Used only when resuming after a GoCardless bank-authorisation
    // redirect: by then this is a freshly-mounted page, so recipientId/
    // selectedCorridor state hasn't been reconstructed yet. Everything
    // needed is instead passed in explicitly from the pending record we
    // saved to localStorage before redirecting away.
    override?: { recipientId: string; corridorId: string; sendAmountMinor: string }
  ) {
    const effectiveRecipientId = override?.recipientId ?? recipientId;
    const effectiveCorridorId = override?.corridorId ?? selectedCorridor?.id;
    const effectiveSendAmountMinor = override?.sendAmountMinor ?? String(Math.round(Number(amount) * 100));
    if (!effectiveCorridorId || !effectiveRecipientId) return;
    setError(null);
    setSending(true);
    try {
      const res = await api.createTransaction(
        {
          recipientId: effectiveRecipientId,
          corridorId: effectiveCorridorId,
          sendAmountMinor: effectiveSendAmountMinor,
          paymentIntentId,
          gocardlessBillingRequestId,
          payFromWallet,
        },
        ref,
        mfaCode
      );
      setResult(res.transaction ? "success" : "hold");
      onSent();
    } catch (err) {
      if (
        err instanceof ApiError &&
        err.status === 401 &&
        (err.body as { error?: string } | undefined)?.error === "step_up_required"
      ) {
        setSending(false);
        const code = window.prompt("Enter your 6-digit authenticator code to confirm this transfer:");
        if (code) {
          await sendTransaction(ref, paymentIntentId, payFromWallet, code, gocardlessBillingRequestId, override);
        } else {
          setError("Sending this amount requires a verification code.");
        }
        return;
      }
      if (err instanceof ApiError && err.status === 400 && payFromWallet) {
        setError("Your wallet balance is too low for this transfer.");
      } else {
        setError("We couldn't complete this transfer. Please check the amount and try again.");
      }
    } finally {
      setSending(false);
    }
  }

  function resetForm() {
    setResult(null);
    setError(null);
    setRecipientId("");
    setAmount("100");
    setClientSecret(null);
    setTransactionRef(null);
    setSelectedCardId("new");
    setSavePaymentMethod(false);
  }

  const hasNoFee = selectedCorridor
    ? Number(selectedCorridor.feeFlatMinor) === 0 && selectedCorridor.feeBps === 0
    : false;

  if (recipients.length === 0) {
    return (
      <section className="empty-state">
        <h2>Send money</h2>
        <p className="muted">Add a recipient first so we know where the money should land.</p>
        <button onClick={onNeedRecipient}>Add a recipient</button>
      </section>
    );
  }

  if (result) {
    return (
      <section>
        <h2>Send money</h2>
        <div className="empty-state">
          {result === "success" && (
            <p className="success">Transfer submitted — tracking it in Transaction history.</p>
          )}
          {result === "hold" && (
            <p className="warn">
              This transfer needs a quick manual review before it can proceed. We'll notify you once it clears.
            </p>
          )}
          <button onClick={resetForm}>Send another transfer</button>
        </div>
      </section>
    );
  }

  return (
    <section>
      <h2>Send money</h2>

      <div className="send-hero">
        <div className="send-hero-row">
          <div className="send-hero-field">
            <span className="send-hero-label">You send</span>
            <div className="send-hero-amount-row">
              <input
                type="number"
                min="1"
                step="0.01"
                className="send-hero-input"
                value={amount}
                onChange={(e) => setAmount(e.target.value)}
              />
              <select
                className="send-hero-currency"
                value={sendCurrency}
                onChange={(e) => setSendCurrency(e.target.value)}
              >
                {sendOrigins.map((currency) => (
                  <option key={currency} value={currency}>
                    {currency}
                  </option>
                ))}
              </select>
            </div>
            <span className="hint">{SEND_ORIGIN_LABELS[sendCurrency] ?? sendCurrency}</span>
          </div>

          <div className="send-hero-arrow">→</div>

          <div className="send-hero-field">
            <span className="send-hero-label">Recipient gets</span>
            <div className="send-hero-amount-row">
              <span className="send-hero-result">
                {quote ? (Number(amount) * quote.appliedRate).toFixed(2) : "—"}
              </span>
              <select
                className="send-hero-currency"
                value={receiveCountry}
                onChange={(e) => setReceiveCountry(e.target.value)}
              >
                {receiveOptions.map((c) => (
                  <option key={c.receiveCountry} value={c.receiveCountry}>
                    {c.receiveCurrency}
                  </option>
                ))}
              </select>
            </div>
            <span className="hint">{RECEIVE_COUNTRY_LABELS[receiveCountry] ?? receiveCountry}</span>
          </div>
        </div>

        <div className="send-hero-meta">
          <span className="muted">
            {quoteLoading
              ? "Fetching live rate…"
              : quote
              ? `1 ${quote.baseCurrency} = ${quote.appliedRate.toFixed(4)} ${quote.quoteCurrency} · rate locked for 3 min`
              : "Select a corridor to see the rate"}
          </span>
          {selectedCorridor &&
            (hasNoFee ? (
              <span className="badge badge-ok">No transfer fees</span>
            ) : (
              <span className="badge">
                Fee: {(Number(selectedCorridor.feeFlatMinor) / 100).toFixed(2)} {selectedCorridor.sendCurrency}
                {selectedCorridor.feeBps > 0 && ` + ${(selectedCorridor.feeBps / 100).toFixed(2)}%`}
              </span>
            ))}
        </div>
      </div>

      <div className="send-form">
        <label>
          Recipient
          <select value={recipientId} onChange={(e) => setRecipientId(e.target.value)}>
            <option value="">Select a recipient…</option>
            {recipients.map((r) => (
              <option key={r.id} value={r.id}>
                {r.fullName} ({r.country})
              </option>
            ))}
          </select>
        </label>

        {(savedCards.length > 0 || walletBalanceForCurrency || openBankingAvailable) && !clientSecret && (
          <label>
            Pay with
            <select value={selectedCardId} onChange={(e) => setSelectedCardId(e.target.value)}>
              {walletBalanceForCurrency && (
                <option value="wallet">
                  Wallet balance ({(Number(walletBalanceForCurrency.balanceMinor) / 100).toFixed(2)}{" "}
                  {walletBalanceForCurrency.currency})
                </option>
              )}
              {savedCards.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.brand} •••• {c.last4} (exp {String(c.expMonth).padStart(2, "0")}/{c.expYear})
                </option>
              ))}
              <option value="new">Use a new card</option>
              {openBankingAvailable && <option value="bank">Bank transfer (via your bank app)</option>}
            </select>
          </label>
        )}

        {selectedCardId === "bank" && !clientSecret && (
          <p className="hint">
            You'll be sent to your bank to approve this payment, then brought straight back here.
          </p>
        )}

        {selectedCardId === "new" && !clientSecret && (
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
              if (transactionRef) sendTransaction(transactionRef, paymentIntentId, false);
            }}
            onCancel={() => setClientSecret(null)}
          />
        ) : confirmingSavedCard ? (
          <button className="send-cta" disabled>
            Verifying your card…
          </button>
        ) : redirectingToBank ? (
          <button className="send-cta" disabled>
            Redirecting to your bank…
          </button>
        ) : sending ? (
          <button className="send-cta" disabled>
            Finalizing transfer…
          </button>
        ) : (
          <button
            className="send-cta"
            disabled={!recipientId || !quote || creatingIntent}
            onClick={startPayment}
          >
            {creatingIntent ? "Preparing payment…" : "Send money"}
          </button>
        )}
      </div>
    </section>
  );
}