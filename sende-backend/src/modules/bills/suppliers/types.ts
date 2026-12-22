import type { BillNetwork, BillDataBundle } from "../../payout/payout.service";

export type { BillNetwork, BillDataBundle };

export type BillType = "AIRTIME" | "DATA" | "ELECTRICITY" | "TV" | "ESIM";

export interface SupplierPayRequest {
  type: BillType;
  billerCode: string; // supplier-local code (prefix already stripped)
  itemCode: string; // airtime/data: item code; electricity: "prepaid"|"postpaid"; tv: bouquet code
  phoneNumber: string; // plaintext (customer contact number)
  accountRef?: string; // plaintext meter number / smartcard number (electricity + TV)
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
  // Electricity token (or similar) the customer must be shown.
  token?: string;
}

export interface AccountVerification {
  valid: boolean;
  customerName?: string;
  address?: string;
  message?: string;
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
  listNetworks(type: BillType): Promise<BillNetwork[]>;
  listDataBundles(billerCode: string): Promise<BillDataBundle[]>;
  getDataBundlePrice(billerCode: string, itemCode: string): Promise<bigint | null>;
  /** Optional: confirm a meter / smartcard number and return the account holder's name. */
  verifyAccount?(req: { billerCode: string; accountRef: string; itemCode?: string }): Promise<AccountVerification>;
  pay(request: SupplierPayRequest): Promise<SupplierPayResult>;
}
