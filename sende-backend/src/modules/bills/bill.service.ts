import { randomUUID } from "crypto";
import { prisma } from "../../db/client";
import { logger } from "../../utils/logger";
import { env } from "../../config/env";
import {
  priceBill,
  priceBillNgn,
  MIN_BILL_NGN_MINOR,
  MIN_ESIM_NGN_MINOR,
  MIN_BILL_NGN_LOCAL_MINOR,
  MAX_DAILY_NGN_LOCAL_MINOR,
} from "./bills.pricing";
import { initializeTransaction, verifyTransaction, refundTransaction } from "../payments/paystack.service";
import { requeryVtpass } from "./suppliers/vtpass.supplier";
import { requeryEsim } from "./suppliers/esimaccess.supplier";
import { encryptField, decryptField } from "../../utils/crypto";
import { getDataBundlePrice, payBill, verifyBillAccount } from "./suppliers/registry";
import type { BillType } from "./suppliers/types";
import { getOrCreateSystemAccount, getOrCreateUserWallet, postLedgerEntries } from "../ledger/ledger.service";
import { runComplianceScreening, ComplianceHoldError } from "../transactions/transactions.service";
import { verifyPaymentIntent, refundPaymentIntent } from "../payments/payment.service";
// Types whose price comes from the supplier's own catalogue (a fixed bundle /
// bouquet) rather than an amount the customer types in.
const isCatalogPriced = (type: BillType) => type === "DATA" || type === "TV" || type === "ESIM";

// Smallest naira order accepted when paying in naira, per product.
function minLocalNgnMinor(type: BillType): bigint {
  return type === "ELECTRICITY" ? 200_000n : MIN_BILL_NGN_LOCAL_MINOR; // ₦2,000 electricity (VTpass sandbox rejects less), else ₦100
}

function requireAccountRef(type: BillType, accountRef?: string) {
  if ((type === "ELECTRICITY" || type === "TV") && !accountRef?.trim()) {
    throw new Error("A meter or smartcard number is required");
  }
}

interface CreateBillPaymentInput {
  idempotencyKey: string;
  userId: string;
  type: BillType;
  network: string;
  billerCode: string;
  itemCode: string;
  phoneNumber: string;
  accountRef?: string; // meter / smartcard number (electricity + TV)
  ngnAmountMinor?: bigint; // required for AIRTIME; ignored for DATA (catalog price used instead)
  sendCurrency: string;
  paymentIntentId: string;
  sendAmountMinor: bigint; // amount actually charged via Stripe, locked in client-side at
                            // PaymentIntent-creation time — see note below.
}

/**
 * Create + process a Nigeria airtime/data bill payment. Deliberately a
 * lightweight sibling of transactions.service.ts's
 * createAndProcessTransaction rather than reusing the Transaction model
 * (see schema.prisma comment on BillPayment) — but reuses the same FX
 * engine, ledger discipline, and compliance screening as a remittance send.
 */
export async function createAndProcessBillPayment(input: CreateBillPaymentInput) {
  const existing = await prisma.billPayment.findUnique({ where: { idempotencyKey: input.idempotencyKey } });
  if (existing) {
    logger.info({ billPaymentId: existing.id }, "bills.idempotent_replay");
    return existing;
  }

  // Figure out the exact Naira amount being delivered first, then price it
  // with the dedicated bills pricing (mid-market rate + one disclosed
  // service fee — see bills.pricing.ts). Airtime has no fixed catalog, so
  // the caller specifies the Naira top-up amount directly; data bundles are
  // fixed-price SKUs, so the price comes from the supplier's own catalog
  // instead of trusting whatever the client sent.
  requireAccountRef(input.type, input.accountRef);
  let ngnAmountMinor: bigint;
  if (isCatalogPriced(input.type)) {
    const bundlePrice = await getDataBundlePrice(input.billerCode, input.itemCode);
    if (bundlePrice === null) {
      throw new Error(`Couldn't find bundle ${input.itemCode} in the current catalog for ${input.billerCode}`);
    }
    ngnAmountMinor = bundlePrice;
  } else {
    if (input.ngnAmountMinor === undefined || input.ngnAmountMinor <= 0n) {
      throw new Error("ngnAmountMinor is required for airtime and electricity orders");
    }
    ngnAmountMinor = input.ngnAmountMinor;
  }

  // The amount actually charged to the card is decided by the frontend at
  // PaymentIntent-creation time, not recomputed here — card entry plus any
  // 3D Secure challenge can take a while, and re-deriving the charge from
  // "today's rate" at this point would almost always disagree with what
  // Stripe actually collected, failing verifyPaymentIntent on a perfectly
  // good payment. We still compute today's minimum acceptable amount as a
  // floor, to reject a stale quote that would undercharge what's needed to
  // cover the NGN being delivered.
  const minCard = input.type === "ESIM" ? MIN_ESIM_NGN_MINOR : MIN_BILL_NGN_MINOR;
  if (ngnAmountMinor < minCard) {
    throw new Error(`The minimum order is ₦${(Number(minCard) / 100).toLocaleString()}`);
  }
  const price = await priceBill(input.sendCurrency, ngnAmountMinor);
  const feeAmountMinor = price.feeMinor;
  // Allow 1% of slack for rate movement between the customer seeing the
  // price and paying (the charge itself was locked at PaymentIntent time).
  const minSendAmountMinor = (price.totalMinor * 99n) / 100n;

  if (input.sendAmountMinor < minSendAmountMinor) {
    throw new Error("This quote has expired. Please try again.");
  }
  const sendAmountMinor = input.sendAmountMinor;

  // Our own reference — sent to Flutterwave as `reference`, expected back
  // as `customer_reference` on the webhook (see payout.routes.ts). Verify
  // this mapping against real sandbox webhooks before trusting it in
  // production; Flutterwave's docs are inconsistent about which field
  // actually echoes the caller-supplied value.
  const providerReference = randomUUID();

  const billPayment = await prisma.billPayment.create({
    data: {
      idempotencyKey: input.idempotencyKey,
      userId: input.userId,
      type: input.type,
      network: input.network,
      phoneNumber: encryptField(input.phoneNumber),
      accountRef: input.accountRef ? encryptField(input.accountRef) : null,
      billerCode: input.billerCode,
      itemCode: input.itemCode,
      sendAmount: sendAmountMinor,
      sendCurrency: input.sendCurrency,
      ngnAmountMinor,
      fxRateLocked: price.rate,
      feeAmount: feeAmountMinor,
      status: "CREATED",
      providerReference,
    },
  });

  // --- Payment verification — the card must actually be charged for this
  // exact amount before anything else happens. Mirrors
  // transactions.service.ts's createAndProcessTransaction. ---
  try {
    await verifyPaymentIntent(input.paymentIntentId, sendAmountMinor, input.sendCurrency);
  } catch (err) {
    await prisma.billPayment.update({
      where: { id: billPayment.id },
      data: { status: "FAILED", failureReason: err instanceof Error ? err.message : "payment_not_verified" },
    });
    throw err;
  }
  await prisma.billPayment.update({
    where: { id: billPayment.id },
    data: { paymentIntentId: input.paymentIntentId },
  });

  // --- Compliance screening — same rules as a remittance send ---
  const riskFlags = await runComplianceScreening(input.userId, input.sendCurrency, sendAmountMinor);
  if (riskFlags.length > 0) {
    logger.warn({ billPaymentId: billPayment.id, riskFlags }, "bills.compliance_hold");
    await prisma.billPayment.update({
      where: { id: billPayment.id },
      data: { status: "COMPLIANCE_HOLD", failureReason: riskFlags.join(",") },
    });
    throw new ComplianceHoldError(riskFlags);
  }

  // --- Fund collection + ledger posting — mirrors transactions.service.ts ---
  await prisma.$transaction(async (tx) => {
    const senderWallet = await getOrCreateUserWallet(input.userId, input.sendCurrency, tx);
    const feeAccount = await getOrCreateSystemAccount("FEES_REVENUE", input.sendCurrency, tx);
    const inTransitAccount = await getOrCreateSystemAccount("PAYOUT_IN_TRANSIT", input.sendCurrency, tx);

    const platformCash = await getOrCreateSystemAccount("PLATFORM_CASH", input.sendCurrency, tx);

    await postLedgerEntries(
      { billPaymentId: billPayment.id },
      [
        // The Stripe charge landing — money enters the platform's cash
        // account and is credited to the user's wallet, before immediately
        // being spent below. Net effect on the wallet's resting balance is
        // zero for a card-paid bill, which is correct: this money was
        // never actually sitting in a spendable balance.
        { accountId: platformCash.id, direction: "DEBIT", amountMinor: sendAmountMinor, currency: input.sendCurrency },
        { accountId: senderWallet.id, direction: "CREDIT", amountMinor: sendAmountMinor, currency: input.sendCurrency },
        { accountId: senderWallet.id, direction: "DEBIT", amountMinor: sendAmountMinor, currency: input.sendCurrency },
        { accountId: feeAccount.id, direction: "CREDIT", amountMinor: feeAmountMinor, currency: input.sendCurrency },
        {
          accountId: inTransitAccount.id,
          direction: "CREDIT",
          amountMinor: sendAmountMinor - feeAmountMinor,
          currency: input.sendCurrency,
        },
      ],
      tx
    );

    await tx.billPayment.update({ where: { id: billPayment.id }, data: { status: "FUNDS_COLLECTED" } });
  });

  await dispatchBill({
    billPaymentId: billPayment.id,
    billerCode: input.billerCode,
    type: input.type,
    itemCode: input.itemCode,
    phoneNumber: input.phoneNumber,
    accountRef: input.accountRef,
    ngnAmountMinor,
    reference: providerReference,
  });

  return prisma.billPayment.findUniqueOrThrow({ where: { id: billPayment.id } });
}

/** Send a paid order to the bills supplier and record the outcome. */
async function dispatchBill(p: {
  billPaymentId: string;
  billerCode: string;
  type: BillType;
  itemCode: string;
  phoneNumber: string;
  accountRef?: string;
  ngnAmountMinor: bigint;
  reference: string;
}) {
  let result: Awaited<ReturnType<typeof payBill>>;
  try {
    result = await payBill(p.billerCode, {
      type: p.type,
      itemCode: p.itemCode,
      phoneNumber: p.phoneNumber,
      accountRef: p.accountRef,
      amountNgnMinor: p.ngnAmountMinor,
      reference: p.reference,
    });
  } catch (err) {
    // Unknown outcome (e.g. network timeout): the supplier may or may not
    // have delivered, so don't auto-refund (risk of double loss). Flag it
    // for a manual check instead of leaving it silently stuck.
    logger.error({ err, billPaymentId: p.billPaymentId }, "bills.dispatch_error");
    await prisma.billPayment.update({
      where: { id: p.billPaymentId },
      data: { failureReason: "SUPPLIER_ERROR_CHECK_MANUALLY" },
    });
    return;
  }

  if (result.providerTxRef) {
    await prisma.billPayment.update({ where: { id: p.billPaymentId }, data: { providerTxRef: result.providerTxRef } });
  }

  if (result.status === "ACCEPTED") {
    await prisma.billPayment.update({
      where: { id: p.billPaymentId },
      data: { status: "SENT_TO_PROVIDER", ...(result.token ? { deliveryToken: result.token } : {}) },
    });
    // Some suppliers (VTpass) confirm delivery synchronously.
    if (result.delivered) await confirmBillPayment(p.billPaymentId);
  } else {
    await refundBillPayment(p.billPaymentId, result.reason ?? "provider_rejected");
  }
}

// ---------------------------------------------------------------------------
// Naira checkout (Paystack) — for customers paying inside Nigeria.
// Two steps: create the order + hosted checkout, then, once Paystack confirms
// payment (webhook and/or the customer's return visit), fulfil it exactly once.
// ---------------------------------------------------------------------------

interface CreateNgnCheckoutInput {
  idempotencyKey: string;
  userId: string;
  userEmail: string;
  type: BillType;
  network: string;
  billerCode: string;
  itemCode: string;
  phoneNumber: string;
  accountRef?: string;
  ngnAmountMinor?: bigint;
}

export async function createNgnBillCheckout(input: CreateNgnCheckoutInput) {
  const existing = await prisma.billPayment.findUnique({ where: { idempotencyKey: input.idempotencyKey } });
  if (existing?.paystackReference) {
    // Replay: send the customer back to the same checkout rather than
    // creating a second order.
    const { authorizationUrl } = await initializeTransaction({
      email: input.userEmail,
      amountKobo: existing.sendAmount,
      reference: existing.paystackReference,
      callbackUrl: `${env.FRONTEND_URL}/dashboard?tab=bills`,
    }).catch(() => ({ authorizationUrl: "" }));
    return { billPaymentId: existing.id, authorizationUrl };
  }

  requireAccountRef(input.type, input.accountRef);
  let ngnAmountMinor: bigint;
  if (isCatalogPriced(input.type)) {
    const bundlePrice = await getDataBundlePrice(input.billerCode, input.itemCode);
    if (bundlePrice === null) throw new Error("That bundle is no longer available");
    ngnAmountMinor = bundlePrice;
  } else {
    if (input.ngnAmountMinor === undefined || input.ngnAmountMinor <= 0n) {
      throw new Error("An amount is required for airtime and electricity orders");
    }
    ngnAmountMinor = input.ngnAmountMinor;
  }
  const minOrder = minLocalNgnMinor(input.type);
  if (ngnAmountMinor < minOrder) {
    throw new Error(`The minimum order is ₦${(Number(minOrder) / 100).toLocaleString()}`);
  }

  // Never take money for a meter or smartcard that doesn't exist.
  if ((input.type === "ELECTRICITY" || input.type === "TV") && input.accountRef) {
    const check = await verifyBillAccount(input.billerCode, input.accountRef.trim(), input.itemCode);
    if (!check.valid) throw new Error(check.message ?? "We couldn't verify that number");
  }

  // Simple daily cap per user (the card-based compliance screening is
  // deliberately not applied to naira airtime/data, which needs no KYC).
  const since = new Date(Date.now() - 24 * 60 * 60 * 1000);
  const recent = await prisma.billPayment.aggregate({
    where: {
      userId: input.userId,
      paymentProvider: "PAYSTACK",
      createdAt: { gte: since },
      status: { in: ["FUNDS_COLLECTED", "SENT_TO_PROVIDER", "SUCCESSFUL"] },
    },
    _sum: { ngnAmountMinor: true },
  });
  if ((recent._sum.ngnAmountMinor ?? 0n) + ngnAmountMinor > MAX_DAILY_NGN_LOCAL_MINOR) {
    throw new Error("You've reached today's limit for bill payments. Please try again tomorrow.");
  }

  const price = priceBillNgn(ngnAmountMinor);
  const paystackReference = `ms_${randomUUID().replace(/-/g, "")}`;

  const billPayment = await prisma.billPayment.create({
    data: {
      idempotencyKey: input.idempotencyKey,
      userId: input.userId,
      type: input.type,
      network: input.network,
      phoneNumber: encryptField(input.phoneNumber),
      accountRef: input.accountRef ? encryptField(input.accountRef.trim()) : null,
      billerCode: input.billerCode,
      itemCode: input.itemCode,
      sendAmount: price.totalMinor, // what the customer pays, in kobo
      sendCurrency: "NGN",
      ngnAmountMinor,
      fxRateLocked: 1,
      feeAmount: price.feeMinor,
      status: "CREATED",
      providerReference: randomUUID(),
      paymentProvider: "PAYSTACK",
      paystackReference,
    },
  });

  const { authorizationUrl } = await initializeTransaction({
    email: input.userEmail,
    amountKobo: price.totalMinor,
    reference: paystackReference,
    callbackUrl: `${env.FRONTEND_URL}/dashboard?tab=bills`,
    metadata: { billPaymentId: billPayment.id, type: input.type, network: input.network },
  });

  return { billPaymentId: billPayment.id, authorizationUrl };
}

/**
 * Fulfil a Paystack-paid order. Safe to call any number of times, from the
 * webhook and the customer's return visit at once: Paystack is asked directly
 * whether the money really arrived and for exactly the right amount, and the
 * order is claimed with a single atomic status change so it can only ever be
 * sent to the supplier once.
 */
export async function completePaystackBill(paystackReference: string) {
  const bill = await prisma.billPayment.findUnique({ where: { paystackReference } });
  if (!bill) return null;
  if (bill.status !== "CREATED") return bill; // already processed (or being processed)

  const verified = await verifyTransaction(paystackReference);
  if (!verified.paid) return bill; // not paid (yet) — leave the order as is
  if (verified.currency !== "NGN" || verified.amountKobo !== bill.sendAmount) {
    logger.error(
      { billPaymentId: bill.id, expected: bill.sendAmount.toString(), got: verified.amountKobo.toString() },
      "bills.paystack.amount_mismatch"
    );
    await prisma.billPayment.update({
      where: { id: bill.id },
      data: { status: "FAILED", failureReason: "paystack_amount_mismatch;REFUND_MANUALLY" },
    });
    return prisma.billPayment.findUniqueOrThrow({ where: { id: bill.id } });
  }

  const claimed = await prisma.$transaction(async (tx) => {
    const claim = await tx.billPayment.updateMany({
      where: { id: bill.id, status: "CREATED" },
      data: { status: "FUNDS_COLLECTED" },
    });
    if (claim.count === 0) return false; // another request got here first

    const wallet = await getOrCreateUserWallet(bill.userId, "NGN", tx);
    const feeAccount = await getOrCreateSystemAccount("FEES_REVENUE", "NGN", tx);
    const inTransit = await getOrCreateSystemAccount("PAYOUT_IN_TRANSIT", "NGN", tx);
    const platformCash = await getOrCreateSystemAccount("PLATFORM_CASH", "NGN", tx);
    await postLedgerEntries(
      { billPaymentId: bill.id },
      [
        { accountId: platformCash.id, direction: "DEBIT", amountMinor: bill.sendAmount, currency: "NGN" },
        { accountId: wallet.id, direction: "CREDIT", amountMinor: bill.sendAmount, currency: "NGN" },
        { accountId: wallet.id, direction: "DEBIT", amountMinor: bill.sendAmount, currency: "NGN" },
        { accountId: feeAccount.id, direction: "CREDIT", amountMinor: bill.feeAmount, currency: "NGN" },
        { accountId: inTransit.id, direction: "CREDIT", amountMinor: bill.sendAmount - bill.feeAmount, currency: "NGN" },
      ],
      tx
    );
    return true;
  });
  if (!claimed) return prisma.billPayment.findUniqueOrThrow({ where: { id: bill.id } });

  await dispatchBill({
    billPaymentId: bill.id,
    billerCode: bill.billerCode,
    type: bill.type,
    itemCode: bill.itemCode,
    phoneNumber: decryptField(bill.phoneNumber),
    accountRef: bill.accountRef ? decryptField(bill.accountRef) : undefined,
    ngnAmountMinor: bill.ngnAmountMinor,
    reference: bill.providerReference ?? bill.id,
  });

  return prisma.billPayment.findUniqueOrThrow({ where: { id: bill.id } });
}

/**
 * Settle an order that VTpass accepted but hadn't finished ("pending"): ask
 * VTpass for the real outcome, then confirm delivery or refund. Safe to call
 * repeatedly — it only acts on orders still waiting at the supplier.
 */
export async function reconcileVtpassBill(billPaymentId: string) {
  const bill = await prisma.billPayment.findUnique({ where: { id: billPaymentId } });
  if (!bill || bill.status !== "SENT_TO_PROVIDER") return bill;
  if (!bill.billerCode.startsWith("vtpass:") || !bill.providerTxRef) return bill;

  const { outcome, token } = await requeryVtpass(bill.providerTxRef);
  if (outcome === "delivered") {
    if (token && !bill.deliveryToken) {
      await prisma.billPayment.update({ where: { id: bill.id }, data: { deliveryToken: token } });
    }
    await confirmBillPayment(bill.id);
  } else if (outcome === "failed") {
    await refundBillPayment(bill.id, "provider_failed");
  }
  return prisma.billPayment.findUniqueOrThrow({ where: { id: bill.id } });
}

/**
 * Settle an eSIM order that was ordered but not yet ready when we last looked:
 * fetch the install link and mark it delivered. Orders that stay unready for
 * a long time are flagged for a manual check rather than refunded blindly
 * (the eSIM may exist at the supplier).
 */
export async function reconcileEsimBill(billPaymentId: string) {
  const bill = await prisma.billPayment.findUnique({ where: { id: billPaymentId } });
  if (!bill || bill.status !== "SENT_TO_PROVIDER") return bill;
  if (!bill.billerCode.startsWith("esimaccess:") || !bill.providerTxRef) return bill;

  const r = await requeryEsim(bill.providerTxRef);
  if (r.ready && r.token) {
    await prisma.billPayment.update({ where: { id: bill.id }, data: { deliveryToken: r.token } });
    await confirmBillPayment(bill.id);
  } else if (Date.now() - bill.updatedAt.getTime() > 30 * 60 * 1000 && !bill.failureReason) {
    logger.error({ billPaymentId: bill.id, orderNo: bill.providerTxRef }, "bills.esim.stuck");
    await prisma.billPayment.update({ where: { id: bill.id }, data: { failureReason: "ESIM_NOT_READY_CHECK_MANUALLY" } });
  }
  return prisma.billPayment.findUniqueOrThrow({ where: { id: bill.id } });
}

/**
 * Called from the payout webhook once Flutterwave confirms delivery. Takes
 * the row's own id rather than a provider-supplied reference string — the
 * webhook route resolves which BillPayment this event belongs to first
 * (trying customer_reference, then falling back to tx_ref), since neither
 * field is reliably present on every event.
 */
export async function confirmBillPayment(billPaymentId: string) {
  await prisma.billPayment.update({ where: { id: billPaymentId }, data: { status: "SUCCESSFUL" } });
}

/**
 * Reverse a failed bill payment's ledger movements and return funds to the
 * sender's wallet — same mirror-reversal approach as
 * transactions.service.ts's refundTransaction.
 */
export async function refundBillPayment(billPaymentId: string, reason: string) {
  await prisma.$transaction(async (tx) => {
    const current = await tx.billPayment.findUniqueOrThrow({ where: { id: billPaymentId } });
    if (current.status === "REFUND_INITIATED" || current.status === "REFUNDED") return;

    await tx.billPayment.update({
      where: { id: billPaymentId },
      data: { status: "REFUND_INITIATED", failureReason: reason },
    });

    const originalEntries = await tx.ledgerEntry.findMany({ where: { billPaymentId } });
    for (const entry of originalEntries) {
      await tx.ledgerEntry.create({
        data: {
          accountId: entry.accountId,
          billPaymentId,
          direction: entry.direction === "DEBIT" ? "CREDIT" : "DEBIT",
          amount: entry.amount,
          currency: entry.currency,
        },
      });
    }

    await tx.billPayment.update({ where: { id: billPaymentId }, data: { status: "REFUNDED" } });
  });

  // Return the money to the customer's card. The ledger reversal above only
  // fixes our own books — without this the customer would stay charged.
  // The idempotency key makes retries (e.g. a repeated webhook) safe: Stripe
  // will never refund the same payment twice.
  const bill = await prisma.billPayment.findUniqueOrThrow({ where: { id: billPaymentId } });
  if (bill.paymentIntentId || bill.paystackReference) {
    try {
      if (bill.paymentProvider === "PAYSTACK" && bill.paystackReference) {
        await refundTransaction(bill.paystackReference, reason);
      } else if (bill.paymentIntentId) {
        await refundPaymentIntent(bill.paymentIntentId, { billPaymentId, reason }, `refund_bill_${billPaymentId}`);
      }
      logger.info({ billPaymentId }, "bills.card_refunded");
    } catch (err) {
      // Don't throw: the order is already marked refunded internally. Flag it
      // loudly so it gets refunded manually from the Stripe dashboard.
      logger.error({ err, billPaymentId, paymentIntentId: bill.paymentIntentId }, "bills.card_refund_failed");
      await prisma.billPayment.update({
        where: { id: billPaymentId },
        data: { failureReason: `${reason};CARD_REFUND_FAILED_REFUND_MANUALLY` },
      });
    }
  }

  logger.info({ billPaymentId, reason }, "bills.refunded");
}

/**
 * Staff action: an order was marked refunded in our books but the money never
 * went back to the customer's card/bank (flag CARD_REFUND_FAILED_REFUND_MANUALLY).
 * Try the provider refund again and clear the flag if it goes through.
 */
export async function retryBillCardRefund(billPaymentId: string) {
  const bill = await prisma.billPayment.findUniqueOrThrow({ where: { id: billPaymentId } });
  if (bill.status !== "REFUNDED" || !bill.failureReason?.includes("CARD_REFUND_FAILED")) {
    throw new Error("This order has no failed card refund to retry");
  }
  const reason = bill.failureReason.replace(/;?CARD_REFUND_FAILED_REFUND_MANUALLY/, "") || "retry";
  if (bill.paymentProvider === "PAYSTACK" && bill.paystackReference) {
    await refundTransaction(bill.paystackReference, reason);
  } else if (bill.paymentIntentId) {
    await refundPaymentIntent(
      bill.paymentIntentId,
      { billPaymentId, reason },
      `refund_bill_${billPaymentId}_retry_${Date.now()}`
    );
  } else {
    throw new Error("No payment reference to refund");
  }
  await prisma.billPayment.update({ where: { id: billPaymentId }, data: { failureReason: reason } });
}
