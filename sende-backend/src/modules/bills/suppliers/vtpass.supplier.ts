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
export async function requeryVtpass(
  requestId: string
): Promise<{ outcome: "delivered" | "failed" | "pending"; token?: string }> {
  const res = await fetch(`${BASE_URL}/requery`, {
    method: "POST",
    headers: postHeaders(),
    body: JSON.stringify({ request_id: requestId }),
  });
  const json = (await res.json().catch(() => ({}))) as {
    code?: string;
    purchased_code?: string;
    token?: string;
    content?: { transactions?: { status?: string } };
  };
  const status = json.content?.transactions?.status;
  logger.info({ requestId, code: json.code, status }, "bills.vtpass.requery");
  const token = cleanToken(json.purchased_code ?? json.token);
  if (status === "delivered") return { outcome: "delivered", token };
  if (status === "failed" || status === "reversed") return { outcome: "failed" };
  return { outcome: "pending" }; // pending, initiated, processing, or an unclear answer
}

// VTpass returns tokens like "Token : 1234-5678-...". Keep just the useful part.
function cleanToken(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const t = raw.replace(/^\s*token\s*:?\s*/i, "").trim();
  return t.length > 0 ? t : undefined;
}

// Electricity distribution companies and TV providers (VTpass serviceIDs).
const DISCOS: { code: string; name: string }[] = [
  { code: "ikeja-electric", name: "Ikeja Electric (IKEDC)" },
  { code: "eko-electric", name: "Eko Electric (EKEDC)" },
  { code: "abuja-electric", name: "Abuja Electric (AEDC)" },
  { code: "ibadan-electric", name: "Ibadan Electric (IBEDC)" },
  { code: "enugu-electric", name: "Enugu Electric (EEDC)" },
  { code: "kano-electric", name: "Kano Electric (KEDCO)" },
  { code: "kaduna-electric", name: "Kaduna Electric (KAEDCO)" },
  { code: "portharcourt-electric", name: "Port Harcourt Electric (PHED)" },
  { code: "jos-electric", name: "Jos Electric (JED)" },
  { code: "benin-electric", name: "Benin Electric (BEDC)" },
  { code: "aba-electric", name: "Aba Power" },
  { code: "yola-electric", name: "Yola Electric (YEDC)" },
];
const TV_PROVIDERS: { code: string; name: string }[] = [
  { code: "dstv", name: "DStv" },
  { code: "gotv", name: "GOtv" },
  { code: "startimes", name: "StarTimes" },
];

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
    if (type === "ELECTRICITY") {
      return DISCOS.map((d) => ({ billerCode: d.code, itemCode: "prepaid", network: d.name }));
    }
    if (type === "TV") {
      return TV_PROVIDERS.map((t) => ({ billerCode: t.code, itemCode: "tv", network: t.name }));
    }
    return NETWORKS.map((n) => ({ billerCode: n.dataId, itemCode: "data", network: n.name }));
  },

  async verifyAccount({ billerCode, accountRef, itemCode }) {
    const body: Record<string, string> = { serviceID: billerCode, billersCode: accountRef };
    // Electricity needs to know prepaid vs postpaid; TV does not.
    if (billerCode.endsWith("-electric")) body.type = itemCode === "postpaid" ? "postpaid" : "prepaid";
    const res = await fetch(`${BASE_URL}/merchant-verify`, {
      method: "POST",
      headers: postHeaders(),
      body: JSON.stringify(body),
    });
    const json = (await res.json().catch(() => ({}))) as {
      code?: string;
      content?: { Customer_Name?: string; Address?: string; error?: string };
    };
    const c = json.content;
    if (!res.ok || json.code !== "000" || !c || c.error || !c.Customer_Name) {
      logger.warn({ billerCode, code: json.code, error: c?.error }, "bills.vtpass.verify_failed");
      return { valid: false, message: c?.error ?? "We couldn't find that number. Please check it and try again." };
    }
    return { valid: true, customerName: c.Customer_Name, address: c.Address };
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
    } else if (req.type === "ELECTRICITY") {
      body.billersCode = req.accountRef; // meter number
      body.variation_code = req.itemCode === "postpaid" ? "postpaid" : "prepaid";
    } else if (req.type === "TV") {
      body.billersCode = req.accountRef; // smartcard / IUC number
      body.variation_code = req.itemCode; // bouquet
      // DStv and GOtv need to be told this is a bouquet purchase.
      if (req.billerCode === "dstv" || req.billerCode === "gotv") body.subscription_type = "change";
    }

    const res = await fetch(`${BASE_URL}/pay`, { method: "POST", headers: postHeaders(), body: JSON.stringify(body) });
    const json = (await res.json().catch(() => ({}))) as {
      code?: string;
      response_description?: string;
      purchased_code?: string;
      token?: string;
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
    return {
      status: "ACCEPTED",
      providerTxRef,
      delivered: txStatus === "delivered",
      token: cleanToken(json.purchased_code ?? json.token),
    };
  },
};
