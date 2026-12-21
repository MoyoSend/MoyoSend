import crypto from "crypto";
import { env } from "../../config/env";
import { timingSafeEqual } from "../../utils/crypto";

const BASE_URL = "https://api.paystack.co";

export function isPaystackConfigured(): boolean {
  return Boolean(env.PAYSTACK_SECRET_KEY);
}

async function paystackRequest<T>(path: string, init: { method?: string; body?: unknown } = {}): Promise<T> {
  if (!env.PAYSTACK_SECRET_KEY) throw new Error("Paystack is not configured — set PAYSTACK_SECRET_KEY");
  const res = await fetch(`${BASE_URL}${path}`, {
    method: init.method ?? "GET",
    headers: {
      Authorization: `Bearer ${env.PAYSTACK_SECRET_KEY}`,
      "Content-Type": "application/json",
    },
    body: init.body ? JSON.stringify(init.body) : undefined,
  });
  const json = (await res.json().catch(() => ({}))) as { status?: boolean; message?: string; data?: T };
  if (!res.ok || json.status === false) {
    throw new Error(`Paystack error: ${json.message ?? res.status}`);
  }
  return json.data as T;
}

/** Start a hosted checkout. The customer is redirected to authorizationUrl. */
export async function initializeTransaction(input: {
  email: string;
  amountKobo: bigint;
  reference: string;
  callbackUrl: string;
  metadata?: Record<string, unknown>;
}): Promise<{ authorizationUrl: string }> {
  const data = await paystackRequest<{ authorization_url: string }>("/transaction/initialize", {
    method: "POST",
    body: {
      email: input.email,
      amount: input.amountKobo.toString(), // Paystack amounts are in kobo
      currency: "NGN",
      reference: input.reference,
      callback_url: input.callbackUrl,
      metadata: input.metadata,
    },
  });
  return { authorizationUrl: data.authorization_url };
}

/**
 * Ask Paystack directly whether a reference was really paid. Never trust the
 * redirect or the webhook body alone — always confirm server-to-server.
 */
export async function verifyTransaction(
  reference: string
): Promise<{ paid: boolean; amountKobo: bigint; currency: string }> {
  const data = await paystackRequest<{ status: string; amount: number; currency: string }>(
    `/transaction/verify/${encodeURIComponent(reference)}`
  );
  return { paid: data.status === "success", amountKobo: BigInt(data.amount), currency: data.currency };
}

/** Full refund of a successful transaction back to the payer. */
export async function refundTransaction(reference: string, reason: string): Promise<void> {
  await paystackRequest("/refund", {
    method: "POST",
    body: { transaction: reference, customer_note: reason, merchant_note: reason },
  });
}

/**
 * Paystack signs the raw body with HMAC-SHA512. Classic accounts sign with the
 * secret key; newer dashboards show a separate "webhook signing secret"
 * (whsec_...). Accept either, so it works whichever your account uses.
 */
export function verifyPaystackSignature(rawBody: Buffer, signature: string): boolean {
  const secrets = [env.PAYSTACK_SECRET_KEY, env.PAYSTACK_WEBHOOK_SECRET].filter((s): s is string => Boolean(s));
  return secrets.some((secret) => {
    const expected = crypto.createHmac("sha512", secret).update(rawBody).digest("hex");
    return timingSafeEqual(expected, signature);
  });
}
