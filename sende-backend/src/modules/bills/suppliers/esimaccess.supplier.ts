import { createHmac, randomUUID } from "crypto";
import { env } from "../../../config/env";
import { logger } from "../../../utils/logger";
import { createQuote } from "../../fx/fx.service";
import type { BillSupplier, BillNetwork, BillDataBundle } from "./types";

/**
 * eSIM Access (wholesale travel eSIMs). Written from their public API
 * reference (github.com/esimaccess/esimaccess-api). Not yet exercised against
 * a live account — run the order test with a small deposit before launch.
 *
 * Mapping onto the bills pipeline:
 *   billerCode = destination country (ISO-2, e.g. "US")  -> "esimaccess:US"
 *   itemCode   = eSIM Access packageCode
 *   token      = install link (shortUrl) the customer opens to get the QR code
 */

const BASE_URL = "https://api.esimaccess.com/api/v1/open";

// Prices from the API are USD x 10,000. Volumes are bytes.
const PRICE_UNITS_PER_USD = 10_000;

// Destinations shown in the store. ISO-2 code and display name.
const DESTINATIONS: { code: string; name: string }[] = [
  { code: "NG", name: "Nigeria" },
  { code: "GH", name: "Ghana" },
  { code: "GB", name: "United Kingdom" },
  { code: "US", name: "United States" },
  { code: "CA", name: "Canada" },
  { code: "AE", name: "United Arab Emirates" },
  { code: "ZA", name: "South Africa" },
  { code: "KE", name: "Kenya" },
  { code: "EG", name: "Egypt" },
  { code: "MA", name: "Morocco" },
  { code: "SN", name: "Senegal" },
  { code: "CI", name: "Cote d'Ivoire" },
  { code: "TR", name: "Turkey" },
  { code: "SA", name: "Saudi Arabia" },
  { code: "QA", name: "Qatar" },
  { code: "IN", name: "India" },
  { code: "CN", name: "China" },
  { code: "MY", name: "Malaysia" },
  { code: "SG", name: "Singapore" },
  { code: "TH", name: "Thailand" },
  { code: "JP", name: "Japan" },
  { code: "KR", name: "South Korea" },
  { code: "AU", name: "Australia" },
  { code: "FR", name: "France" },
  { code: "DE", name: "Germany" },
  { code: "IT", name: "Italy" },
  { code: "ES", name: "Spain" },
  { code: "PT", name: "Portugal" },
  { code: "NL", name: "Netherlands" },
  { code: "IE", name: "Ireland" },
  { code: "CH", name: "Switzerland" },
  { code: "BR", name: "Brazil" },
  { code: "MX", name: "Mexico" },
];

interface RawPackage {
  packageCode: string;
  name: string;
  price: number; // USD x 10,000
  volume: number; // bytes
  duration: number;
  durationUnit: string;
  location: string;
}

function signedHeaders(body: string): Record<string, string> {
  const accessCode = env.ESIMACCESS_ACCESS_CODE ?? "";
  const timestamp = Date.now().toString();
  const requestId = randomUUID();
  // The console issues a separate SecretKey, which signs requests. (Fall
  // back to the access code only if no secret has been configured.)
  const signingKey = env.ESIMACCESS_SECRET_KEY || accessCode;
  const signature = createHmac("sha256", signingKey)
    .update(timestamp + requestId + accessCode + body)
    .digest("hex")
    .toLowerCase();
  return {
    "Content-Type": "application/json",
    "RT-AccessCode": accessCode,
    "RT-Timestamp": timestamp,
    "RT-RequestID": requestId,
    "RT-Signature": signature,
  };
}

interface ApiEnvelope<T> {
  success?: boolean;
  errorCode?: string;
  errorMsg?: string | null;
  obj?: T;
}

async function call<T>(endpoint: string, payload: unknown): Promise<ApiEnvelope<T>> {
  const body = JSON.stringify(payload);
  const res = await fetch(`${BASE_URL}${endpoint}`, { method: "POST", headers: signedHeaders(body), body });
  return (await res.json().catch(() => ({}))) as ApiEnvelope<T>;
}

// ---- Package catalogue (cached: it changes rarely and is slow to fetch) ----

const CACHE_MS = 10 * 60 * 1000;
const packageCache = new Map<string, { at: number; packages: RawPackage[] }>();

// Skip per-day / unlimited plans: they need a day count at order time and
// price differently. Fixed "X GB for Y days" plans cover what travellers want.
const SKIP_NAME = /daily|per day|\/day|day ?pass|unlimited/i;

async function fetchPackages(location: string): Promise<RawPackage[]> {
  const hit = packageCache.get(location);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.packages;

  const json = await call<{ packageList?: RawPackage[] }>("/package/list", {
    locationCode: location,
    type: "",
    slug: "",
    packageCode: "",
    iccid: "",
  });
  if (!json.success) {
    logger.error({ location, errorCode: json.errorCode, errorMsg: json.errorMsg }, "bills.esimaccess.list_failed");
    throw new Error("eSIM catalogue unavailable");
  }
  const packages = (json.obj?.packageList ?? [])
    .filter((p) => p.durationUnit === "DAY" && !SKIP_NAME.test(p.name) && p.price > 0)
    .sort((a, b) => a.price - b.price);
  packageCache.set(location, { at: Date.now(), packages });
  return packages;
}

// Our selling price in kobo: wholesale USD + markup, at today's mid-market
// USD->NGN rate, rounded up to a whole naira.
async function sellingPriceNgnMinor(priceUnits: number): Promise<bigint> {
  const { midMarketRate } = await createQuote("USD", "NGN", 0);
  const usd = (priceUnits / PRICE_UNITS_PER_USD) * (1 + env.ESIM_MARKUP_BPS / 10_000);
  const naira = Math.ceil(usd * midMarketRate);
  return BigInt(naira) * 100n;
}

function describe(p: RawPackage): string {
  const gb = p.volume / 1024 ** 3;
  const size = gb >= 1 ? `${Number.isInteger(gb) ? gb : gb.toFixed(1)}GB` : `${Math.round(p.volume / 1024 ** 2)}MB`;
  return `${size} · ${p.duration} days`;
}

/**
 * Ask eSIM Access whether an order's eSIM is ready, and return its install
 * link. Used right after ordering and by the background reconciler.
 */
export async function requeryEsim(orderNo: string): Promise<{ ready: boolean; token?: string }> {
  const json = await call<{ esimList?: { qrCodeUrl?: string; shortUrl?: string }[] }>("/esim/query", {
    orderNo,
    iccid: "",
    pager: { pageNum: 1, pageSize: 20 },
  });
  const esim = json.obj?.esimList?.[0];
  const token = esim?.shortUrl || esim?.qrCodeUrl;
  return token ? { ready: true, token } : { ready: false };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export const esimAccessSupplier: BillSupplier = {
  name: "esimaccess",

  isConfigured: () => Boolean(env.ESIMACCESS_ACCESS_CODE),

  async listNetworks(type): Promise<BillNetwork[]> {
    if (type !== "ESIM") return [];
    return DESTINATIONS.map((d) => ({ billerCode: d.code, itemCode: "esim", network: d.name }));
  },

  async listDataBundles(billerCode): Promise<BillDataBundle[]> {
    const packages = await fetchPackages(billerCode);
    const out: BillDataBundle[] = [];
    for (const p of packages.slice(0, 16)) {
      out.push({
        billerCode,
        itemCode: p.packageCode,
        name: describe(p),
        amountNgnMinor: (await sellingPriceNgnMinor(p.price)).toString(),
        validityDays: p.duration,
      });
    }
    return out;
  },

  async getDataBundlePrice(billerCode, itemCode) {
    const packages = await fetchPackages(billerCode);
    const p = packages.find((x) => x.packageCode === itemCode);
    return p ? sellingPriceNgnMinor(p.price) : null;
  },

  async pay(req) {
    if (req.type !== "ESIM") return { status: "REJECTED", reason: "eSIM Access only supplies eSIMs" };

    const json = await call<{ orderNo?: string }>("/esim/order", {
      transactionId: req.reference,
      packageInfoList: [{ packageCode: req.itemCode, count: 1 }],
    });

    if (!json.success || !json.obj?.orderNo) {
      logger.error({ reference: req.reference, json }, "bills.esimaccess.order_failed");
      // A duplicate transactionId means an earlier attempt may have gone
      // through: never auto-refund on that, flag it for a manual check.
      if (json.errorCode === "310402") throw new Error("duplicate eSIM order — check manually");
      const reason = json.errorCode === "200007" ? "supplier_balance_low" : json.errorMsg ?? "eSIM order rejected";
      return { status: "REJECTED", reason };
    }

    const orderNo = json.obj.orderNo;
    // The eSIM is normally ready within a few seconds.
    for (let i = 0; i < 5; i++) {
      await sleep(2500);
      try {
        const r = await requeryEsim(orderNo);
        if (r.ready) return { status: "ACCEPTED", providerTxRef: orderNo, delivered: true, token: r.token };
      } catch (err) {
        logger.warn({ err, orderNo }, "bills.esimaccess.poll_failed");
      }
    }
    // Ordered and paid for at the supplier but not ready yet: the background
    // reconciler picks it up from here.
    return { status: "ACCEPTED", providerTxRef: orderNo };
  },
};
