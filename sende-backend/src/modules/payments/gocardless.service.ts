import crypto from "node:crypto";
import { env } from "../../config/env";
import { logger } from "../../utils/logger";
import { PaymentNotVerifiedError } from "./payment.service";

// Sandbox and live are entirely separate hosts (and separate access
// tokens/webhook secrets) — GoCardless doesn't use a mode flag on a single
// base URL the way Stripe does.
const GOCARDLESS_BASE_URL =
  env.GOCARDLESS_ENVIRONMENT === "live" ? "https://api.gocardless.com" : "https://api-sandbox.gocardless.com";

const GOCARDLESS_API_VERSION = "2015-07-06";

export const gocardlessEnabled = Boolean(env.GOCARDLESS_ACCESS_TOKEN);

async function gcFetch<T>(path: string, init: RequestInit = {}): Promise<T> {
  if (!env.GOCARDLESS_ACCESS_TOKEN) {
    throw new Error("GoCardless is not configured — set GOCARDLESS_ACCESS_TOKEN to collect bank-transfer payments");
  }
  const res = await fetch(`${GOCARDLESS_BASE_URL}${path}`, {
    ...init,
    headers: {
      Authorization: `Bearer ${env.GOCARDLESS_ACCESS_TOKEN}`,
      "GoCardless-Version": GOCARDLESS_API_VERSION,
      "Content-Type": "application/json",
      ...(init.headers ?? {}),
    },
  });
  const body = (await res.json().catch(() => ({}))) as T & { error?: { message?: string; errors?: unknown } };
  if (!res.ok) {
    logger.error({ path, status: res.status, error: body.error }, "payments.gocardless.api_error");
    throw new Error(body.error?.message ?? `GoCardless request to ${path} failed (${res.status})`);
  }
  return body;
}

interface BillingRequestResponse {
  billing_requests: {
    id: string;
    status: string;
    links?: { payment?: string };
  };
}

/**
 * Creates a Billing Request carrying a one-off payment_request — the
 * GoCardless equivalent of a Stripe PaymentIntent, but for a bank-to-bank
 * "Pay by Bank" payment instead of a card charge. This alone doesn't collect
 * anything; pair it with createBillingRequestFlow to get a URL the payer can
 * be sent to in order to actually authorise it with their bank.
 */
export async function createOpenBankingPaymentRequest(
  amountMinor: bigint,
  currency: string,
  description: string,
  metadata: Record<string, string>
): Promise<{ billingRequestId: string }> {
  const res = await gcFetch<BillingRequestResponse>("/billing_requests", {
    method: "POST",
    body: JSON.stringify({
      billing_requests: {
        payment_request: {
          amount: Number(amountMinor),
          currency: currency.toUpperCase(),
          description,
          metadata,
        },
      },
    }),
  });
  return { billingRequestId: res.billing_requests.id };
}

interface BillingRequestFlowResponse {
  billing_request_flows: {
    id: string;
    authorisation_url: string;
  };
}

/**
 * Wraps a Billing Request in a hosted flow the payer is redirected to —
 * they pick their bank there and approve the payment inside their own
 * banking app/website. redirectUri is where GoCardless sends them back to
 * afterwards (success or not; the actual outcome is only known once we
 * verify the billing request status server-side, never trust the redirect
 * alone).
 */
export async function createBillingRequestFlow(
  billingRequestId: string,
  redirectUri: string
): Promise<{ authorisationUrl: string }> {
  const res = await gcFetch<BillingRequestFlowResponse>("/billing_request_flows", {
    method: "POST",
    body: JSON.stringify({
      billing_request_flows: {
        redirect_uri: redirectUri,
        links: { billing_request: billingRequestId },
      },
    }),
  });
  return { authorisationUrl: res.billing_request_flows.authorisation_url };
}

interface PaymentResponse {
  payments: {
    id: string;
    amount: number;
    currency: string;
    status: string;
  };
}

// Statuses that mean the bank has genuinely accepted/moved the money.
// "pending_submission"/"submitted" are still in flight; failure states are
// listed separately so an unrecognised future status fails closed rather
// than being silently treated as success.
const SUCCESS_PAYMENT_STATUSES = new Set(["confirmed", "paid_out"]);
const FAILURE_PAYMENT_STATUSES = new Set(["failed", "cancelled", "customer_approval_denied", "charged_back"]);

/**
 * Fetch a Billing Request as-is, without asserting anything about its
 * status — used where the caller (e.g. an admin refund) just needs to look
 * up the linked payment id rather than verify a fresh payment.
 */
export async function getBillingRequest(billingRequestId: string) {
  return gcFetch<BillingRequestResponse>(`/billing_requests/${billingRequestId}`);
}

/**
 * Confirm a GoCardless Billing Request was actually authorised by the payer
 * and its linked payment has cleared, for the exact amount/currency this
 * transaction expects — the Open Banking equivalent of verifyPaymentIntent.
 * Never trust the client's own claim that the bank redirect succeeded;
 * always re-check against GoCardless directly.
 */
export async function verifyOpenBankingPayment(
  billingRequestId: string,
  expectedAmountMinor: bigint,
  expectedCurrency: string
) {
  const billingRequest = await gcFetch<BillingRequestResponse>(`/billing_requests/${billingRequestId}`);

  if (billingRequest.billing_requests.status !== "fulfilled") {
    throw new PaymentNotVerifiedError(
      `Billing request has not been fulfilled (status: ${billingRequest.billing_requests.status})`
    );
  }

  const paymentId = billingRequest.billing_requests.links?.payment;
  if (!paymentId) {
    throw new PaymentNotVerifiedError("Billing request was fulfilled but has no linked payment");
  }

  const paymentRes = await gcFetch<PaymentResponse>(`/payments/${paymentId}`);
  const payment = paymentRes.payments;

  if (FAILURE_PAYMENT_STATUSES.has(payment.status)) {
    throw new PaymentNotVerifiedError(`Payment failed (status: ${payment.status})`);
  }
  if (!SUCCESS_PAYMENT_STATUSES.has(payment.status)) {
    throw new PaymentNotVerifiedError(`Payment has not cleared yet (status: ${payment.status})`);
  }
  if (payment.amount !== Number(expectedAmountMinor)) {
    throw new PaymentNotVerifiedError("Payment amount does not match the transaction amount");
  }
  if (payment.currency.toUpperCase() !== expectedCurrency.toUpperCase()) {
    throw new PaymentNotVerifiedError("Payment currency does not match the transaction currency");
  }

  return payment;
}

/**
 * Refund a GoCardless payment — used when a transaction fails or is
 * reversed after the payer's bank already sent the money (payout rejected,
 * compliance reversal, admin refund, etc). Mirrors refundPaymentIntent's
 * idempotency-key discipline so a retried webhook/admin click can never
 * double-refund the same payment.
 */
export async function refundOpenBankingPayment(
  paymentId: string,
  amountMinor: bigint,
  metadata: Record<string, string>,
  idempotencyKey: string
) {
  return gcFetch(`/refunds`, {
    method: "POST",
    headers: { "Idempotency-Key": idempotencyKey },
    body: JSON.stringify({
      refunds: {
        amount: Number(amountMinor),
        total_amount_confirmation: Number(amountMinor),
        metadata,
        links: { payment: paymentId },
      },
    }),
  });
}

/**
 * Verify a GoCardless webhook's signature before trusting its payload.
 * GoCardless signs the raw request body with HMAC-SHA256 using the webhook
 * secret, sent in the Webhook-Signature header — same shape as Stripe's
 * scheme, different header/algorithm details.
 */
export function verifyWebhookSignature(rawBody: Buffer, signature: string): boolean {
  if (!env.GOCARDLESS_WEBHOOK_SECRET) {
    throw new Error("GoCardless webhook is not configured — set GOCARDLESS_WEBHOOK_SECRET");
  }
  const expected = crypto.createHmac("sha256", env.GOCARDLESS_WEBHOOK_SECRET).update(rawBody).digest("hex");
  // Constant-time comparison to avoid leaking the expected signature via
  // response-timing side channels.
  const expectedBuf = Buffer.from(expected, "hex");
  const providedBuf = Buffer.from(signature, "hex");
  if (expectedBuf.length !== providedBuf.length) return false;
  return crypto.timingSafeEqual(expectedBuf, providedBuf);
}
