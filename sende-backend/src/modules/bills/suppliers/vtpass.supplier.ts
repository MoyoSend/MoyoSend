import { env } from "../../../config/env";
import { logger } from "../../../utils/logger";
import type { BillSupplier, BillNetwork, BillDataBundle } from "./types";

// NOTE: written from VTpass's public API docs and NOT yet exercised against
// their sandbox — run the sandbox checklist before enabling in production.

const BASE_URL = env.VTPASS_ENVIRONMENT === "live" ? "https://vtpass.com/api" : "https://sandbox.vtpass.com/api";

// serviceID per network. Airtime and data use different serviceIDs.
const NETWORKS: { code: string; name: string; airtimeId: string; dataId: string }[] = [
  { code: "mtn", name: "MTN", airtimeId: "mtn", dataId: "mtn-data" },
  { code: "glo", name: "GLO", airtimeId: "glo", dataId: "glo-data" },
  { code: "airtel", name: "AIRTEL", airtimeId: "airtel", dataId: "airtel-data" },
  { code: "etisalat", name: "9MOBILE", airtimeId: "etisalat", dataId: "etisalat-data" },
];

function getHeaders() {
  return { "api-key": env.VTPASS_API_KEY ?? "", "public-key": env.VTPASS_PUBLIC_KEY ?? "" };
}
function postHeaders() {
  return {
    "api-key": env.VTPASS_API_KEY ?? "",
    "secret-key": env.VTPASS_SECRET_KEY ?? "",
    "Content-Type": "application/json",
  };
}

// VTpass requires request_id to begin with the current date-time as
// YYYYMMDDHHmm in Africa/Lagos time, followed by anything unique.
function lagosPrefix(): string {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Africa/Lagos",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).formatToParts(new Date());
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? "00";
  return `${get("year")}${get("month")}${get("day")}${get("hour")}${get("minute")}`;
}

/**
 * Ask VTpass for the current state of an order by our request id. Used when
 * an order was accepted as "pending", from the VTpass webhook (so we never
 * trust the webhook body alone), and by the background reconciler.
 */
export async function requeryVtpass(requestId: string): Promise<"delivered" | "failed" | "pending"> {
  const res = await fetch(`${BASE_URL}/requery`, {
    method: "POST",
    headers: postHeaders(),
    body: JSON.stringify({ request_id: requestId }),
  });
  const json = (await res.json().catch(() => ({}))) as {
    code?: string;
    content?: { transactions?: { status?: string } };
  };
  const status = json.content?.transactions?.status;
  logger.info({ requestId, code: json.code, status }, "bills.vtpass.requery");
  if (status === "delivered") return "delivered";
  if (status === "failed" || status === "reversed") return "failed";
  return "pending"; // pending, initiated, processing, or an unclear answer
}

interface VariationsResponse {
  content?: {
    varations?: { variation_code: string; name: string; variation_amount: string }[];
    variations?: { variation_code: string; name: string; variation_amount: string }[];
  };
}

async function fetchVariations(serviceId: string) {
  const res = await fetch(`${BASE_URL}/service-variations?serviceID=${encodeURIComponent(serviceId)}`, {
    headers: getHeaders(),
  });
  if (!res.ok) {
    logger.error({ serviceId, status: res.status }, "bills.vtpass.variations_failed");
    return [];
  }
  const body = (await res.json()) as VariationsResponse;
  // VTpass has historically misspelled this key as "varations".
  return body.content?.variations ?? body.content?.varations ?? [];
}

export const vtpassSupplier: BillSupplier = {
  name: "vtpass",
  isConfigured: () => Boolean(env.VTPASS_API_KEY && env.VTPASS_PUBLIC_KEY && env.VTPASS_SECRET_KEY),

  async listNetworks(type): Promise<BillNetwork[]> {
    // Airtime has no catalogue of fixed items; a single synthetic item code
    // represents "any amount". Data networks use their first variation as a
    // representative item (same convention as the Flutterwave adapter).
    if (type === "AIRTIME") {
      return NETWORKS.map((n) => ({ billerCode: n.airtimeId, itemCode: "airtime", network: n.name }));
    }
    return NETWORKS.map((n) => ({ billerCode: n.dataId, itemCode: "data", network: n.name }));
  },

  async listDataBundles(billerCode): Promise<BillDataBundle[]> {
    const variations = await fetchVariations(billerCode);
    return variations.map((v) => ({
      billerCode,
      itemCode: v.variation_code,
      name: v.name,
      amountNgnMinor: String(Math.round(Number(v.variation_amount) * 100)),
      validityDays: null,
    }));
  },

  async getDataBundlePrice(billerCode, itemCode) {
    const variations = await fetchVariations(billerCode);
    const v = variations.find((x) => x.variation_code === itemCode);
    return v ? BigInt(Math.round(Number(v.variation_amount) * 100)) : null;
  },

  async pay(req) {
    const isData = req.type === "DATA";
    // VTpass expects local format (080...), not +234.
    const phone = req.phoneNumber.replace(/^\+?234/, "0").replace(/\s+/g, "");
    const requestId = `${lagosPrefix()}${req.reference.replace(/-/g, "")}`;
    const body: Record<string, unknown> = {
      request_id: requestId,
      serviceID: req.billerCode,
      amount: Number(req.amountNgnMinor) / 100,
      phone,
    };
    if (isData) {
      body.billersCode = phone;
      body.variation_code = req.itemCode;
    }

    const res = await fetch(`${BASE_URL}/pay`, { method: "POST", headers: postHeaders(), body: JSON.stringify(body) });
    const json = (await res.json().catch(() => ({}))) as {
      code?: string;
      response_description?: string;
      content?: { transactions?: { status?: string; transactionId?: string } };
    };

    const txStatus = json.content?.transactions?.status;
    // Always keep OUR request id as the reference: it is what VTpass's
    // requery endpoint and its webhook ("requestId") are keyed on.
    const providerTxRef = requestId;

    // "000" = request processed. Inner status says whether it was delivered.
    if (!res.ok || json.code !== "000" || txStatus === "failed") {
      logger.error({ requestId, httpStatus: res.status, json }, "bills.vtpass.pay_failed");
      return { status: "REJECTED", reason: json.response_description ?? "VTpass rejected the request", providerTxRef };
    }

    logger.info({ requestId, txStatus }, "bills.vtpass.pay_accepted");
    // "delivered" is final. "pending"/"initiated" resolve later — no VTpass
    // webhook handler exists yet, so these stay SENT_TO_PROVIDER until one
    // is added (see follow-ups).
    return { status: "ACCEPTED", providerTxRef, delivered: txStatus === "delivered" };
  },
};
