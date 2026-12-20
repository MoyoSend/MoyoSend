import type { BillNetwork, BillDataBundle } from "../../payout/payout.service";

export type { BillNetwork, BillDataBundle };

export interface SupplierPayRequest {
  type: "AIRTIME" | "DATA";
  billerCode: string; // supplier-local code (prefix already stripped)
  itemCode: string;
  phoneNumber: string; // plaintext
  amountNgnMinor: bigint;
  reference: string;
}

export interface SupplierPayResult {
  status: "ACCEPTED" | "REJECTED";
  reason?: string;
  providerTxRef?: string;
  // True when the supplier confirmed delivery synchronously, so no webhook
  // is needed to mark the order successful.
  delivered?: boolean;
}

/**
 * A bill supplier (airtime/data aggregator). Codes returned from
 * listNetworks/listDataBundles are supplier-local; the registry adds a
 * "<supplier>:" prefix so a stored billerCode always identifies which
 * supplier must fulfil it.
 */
export interface BillSupplier {
  readonly name: string;
  isConfigured(): boolean;
  listNetworks(type: "AIRTIME" | "DATA"): Promise<BillNetwork[]>;
  listDataBundles(billerCode: string): Promise<BillDataBundle[]>;
  getDataBundlePrice(billerCode: string, itemCode: string): Promise<bigint | null>;
  pay(request: SupplierPayRequest): Promise<SupplierPayResult>;
}
