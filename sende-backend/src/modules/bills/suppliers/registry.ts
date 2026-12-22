import { env } from "../../../config/env";
import { logger } from "../../../utils/logger";
import { flutterwaveSupplier } from "./flutterwave.supplier";
import { vtpassSupplier } from "./vtpass.supplier";
import { esimAccessSupplier } from "./esimaccess.supplier";
import type { BillSupplier, BillNetwork, BillDataBundle, BillType, AccountVerification } from "./types";

const ALL: Record<string, BillSupplier> = {
  flutterwave: flutterwaveSupplier,
  vtpass: vtpassSupplier,
  esimaccess: esimAccessSupplier,
};

// Flutterwave codes were stored unprefixed before suppliers existed, so an
// unprefixed billerCode means Flutterwave — keeps old BillPayment rows valid.
const LEGACY_SUPPLIER = "flutterwave";

function ordered(): BillSupplier[] {
  return env.BILLS_SUPPLIER_ORDER.split(",")
    .map((s) => ALL[s.trim()])
    .filter((s): s is BillSupplier => s !== undefined && s.isConfigured());
}

export function splitBillerCode(prefixed: string): { supplier: BillSupplier; billerCode: string } {
  const idx = prefixed.indexOf(":");
  const name = idx === -1 ? LEGACY_SUPPLIER : prefixed.slice(0, idx);
  const billerCode = idx === -1 ? prefixed : prefixed.slice(idx + 1);
  const supplier = ALL[name];
  if (!supplier) throw new Error(`Unknown bill supplier "${name}"`);
  return { supplier, billerCode };
}

/** First configured supplier (in preference order) that returns networks. */
export async function listNetworks(type: BillType): Promise<BillNetwork[]> {
  // eSIMs come from their own supplier, never from the airtime/bills order.
  const candidates = type === "ESIM" ? [esimAccessSupplier].filter((s) => s.isConfigured()) : ordered();
  for (const supplier of candidates) {
    try {
      const networks = await supplier.listNetworks(type);
      if (networks.length > 0) {
        return networks.map((n) => ({ ...n, billerCode: `${supplier.name}:${n.billerCode}` }));
      }
    } catch (err) {
      logger.error({ err, supplier: supplier.name }, "bills.supplier.list_networks_failed");
    }
  }
  return [];
}

export async function listDataBundles(prefixedBillerCode: string): Promise<BillDataBundle[]> {
  const { supplier, billerCode } = splitBillerCode(prefixedBillerCode);
  const bundles = await supplier.listDataBundles(billerCode);
  return bundles.map((b) => ({ ...b, billerCode: prefixedBillerCode }));
}

export async function getDataBundlePrice(prefixedBillerCode: string, itemCode: string): Promise<bigint | null> {
  const { supplier, billerCode } = splitBillerCode(prefixedBillerCode);
  return supplier.getDataBundlePrice(billerCode, itemCode);
}

/** Confirm a meter / smartcard number with the supplier before charging. */
export async function verifyBillAccount(
  prefixedBillerCode: string,
  accountRef: string,
  itemCode?: string
): Promise<AccountVerification> {
  const { supplier, billerCode } = splitBillerCode(prefixedBillerCode);
  if (!supplier.verifyAccount) return { valid: false, message: "This provider can't verify accounts" };
  return supplier.verifyAccount({ billerCode, accountRef, itemCode });
}

export async function payBill(
  prefixedBillerCode: string,
  req: Omit<Parameters<BillSupplier["pay"]>[0], "billerCode">
) {
  const { supplier, billerCode } = splitBillerCode(prefixedBillerCode);
  return supplier.pay({ ...req, billerCode });
}
