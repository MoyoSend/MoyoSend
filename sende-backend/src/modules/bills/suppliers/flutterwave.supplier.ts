import { env } from "../../../config/env";
import {
  listNigeriaBillNetworks,
  listNigeriaDataBundles,
  getDataBundlePrice,
  sendBillPayment,
} from "../../payout/payout.service";
import type { BillSupplier } from "./types";

// Thin adapter over the existing Flutterwave bills code in payout.service.ts
// (kept there because it shares the base URL, key and error handling).
export const flutterwaveSupplier: BillSupplier = {
  name: "flutterwave",
  isConfigured: () => env.PAYOUT_PROVIDER_AFRICA === "flutterwave" && Boolean(env.PAYOUT_AFRICA_API_KEY),
  // Flutterwave is only wired for airtime and data here.
  listNetworks: async (type) => (type === "AIRTIME" || type === "DATA" ? listNigeriaBillNetworks(type) : []),
  listDataBundles: (billerCode) => listNigeriaDataBundles(billerCode),
  getDataBundlePrice: (billerCode, itemCode) => getDataBundlePrice(billerCode, itemCode),
  async pay(req) {
    if (req.type !== "AIRTIME" && req.type !== "DATA") {
      return { status: "REJECTED", reason: "Flutterwave does not support this bill type here" };
    }
    const res = await sendBillPayment({
      billerCode: req.billerCode,
      itemCode: req.itemCode,
      phoneNumber: req.phoneNumber,
      amountNgnMinor: req.amountNgnMinor,
      reference: req.reference,
    });
    // Flutterwave confirms delivery later via webhook (payout.routes.ts).
    return { status: res.status, reason: res.reason, providerTxRef: res.providerTxRef, delivered: false };
  },
};
