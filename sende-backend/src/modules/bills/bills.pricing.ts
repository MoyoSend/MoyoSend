import { createQuote } from "../fx/fx.service";
import { env } from "../../config/env";

/**
 * Bills pricing — deliberately simple and fully disclosed to the customer:
 *
 *   total = naira cost converted at the MID-MARKET rate (no hidden FX spread)
 *         + one flat-plus-percentage service fee
 *
 * The service fee is what covers card-processing cost and our margin. It is
 * shown as its own line in the UI so the customer sees exactly what they are
 * paying for, rather than a worse exchange rate hiding the charge.
 */

// Minimum bill size in kobo (₦2,000). Below this the fixed part of the card
// fee makes the fee look absurd next to the amount and the order loses money.
export const MIN_BILL_NGN_MINOR = 200_000n;
// Travel eSIMs carry a healthy markup, so smaller card orders (₦1,500) still pay for themselves.
export const MIN_ESIM_NGN_MINOR = 150_000n;

// Flat part of the service fee per send currency, in minor units.
const FLAT_FEE_MINOR: Record<string, bigint> = {
  GBP: 20n,
  EUR: 25n,
  USD: 30n,
};
const DEFAULT_FLAT_FEE_MINOR = 25n;

// Percentage part of the service fee, in basis points (3.00%).
const FEE_BPS = 300n;

export interface BillPrice {
  sendCurrency: string;
  ngnAmountMinor: bigint;
  rate: number; // NGN per 1 unit of sendCurrency (mid-market)
  baseMinor: bigint; // naira cost converted to sendCurrency
  feeMinor: bigint; // service fee in sendCurrency
  totalMinor: bigint; // what the customer pays
}

// ---- Naira pricing (customers paying inside Nigeria) ----
// No FX: the customer pays the naira value plus a small disclosed service
// fee that covers Paystack's processing cost. Supplier commission (VTpass)
// is the margin. Tune these constants once real Paystack/VTpass rates are
// confirmed on their official pricing pages.
export const MIN_BILL_NGN_LOCAL_MINOR = 10_000n; // ₦100
export const MAX_DAILY_NGN_LOCAL_MINOR = 50_000_000n; // ₦500,000 per user per 24h
// Fee is set from Railway variables so it can be changed without a code
// deploy: BILLS_NGN_FEE_FLAT_NAIRA (default 50) and BILLS_NGN_FEE_BPS
// (default 100 = 1.00%). Set both to 0 for no visible fee.
const NGN_FLAT_FEE_MINOR = BigInt(env.BILLS_NGN_FEE_FLAT_NAIRA) * 100n;
const NGN_FEE_BPS = BigInt(env.BILLS_NGN_FEE_BPS);

export interface NgnBillPrice {
  ngnAmountMinor: bigint;
  feeMinor: bigint;
  totalMinor: bigint;
}

export function priceBillNgn(ngnAmountMinor: bigint): NgnBillPrice {
  const feeMinor = NGN_FLAT_FEE_MINOR + (ngnAmountMinor * NGN_FEE_BPS) / 10_000n;
  return { ngnAmountMinor, feeMinor, totalMinor: ngnAmountMinor + feeMinor };
}

export async function priceBill(sendCurrency: string, ngnAmountMinor: bigint): Promise<BillPrice> {
  // Margin of 0: the customer gets the real mid-market rate, with our
  // charge shown separately as the service fee.
  const quote = await createQuote(sendCurrency, "NGN", 0);
  const baseMinor = BigInt(Math.ceil(Number(ngnAmountMinor) / quote.midMarketRate));
  const flat = FLAT_FEE_MINOR[sendCurrency.toUpperCase()] ?? DEFAULT_FLAT_FEE_MINOR;
  const feeMinor = flat + (baseMinor * FEE_BPS) / 10_000n;
  return {
    sendCurrency: sendCurrency.toUpperCase(),
    ngnAmountMinor,
    rate: quote.midMarketRate,
    baseMinor,
    feeMinor,
    totalMinor: baseMinor + feeMinor,
  };
}
