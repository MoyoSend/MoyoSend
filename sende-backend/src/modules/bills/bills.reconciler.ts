import { prisma } from "../../db/client";
import { logger } from "../../utils/logger";
import { completePaystackBill, reconcileVtpassBill, reconcileEsimBill } from "./bill.service";

const INTERVAL_MS = 2 * 60 * 1000;

/**
 * Safety net that runs in the background so no paid order is ever stranded:
 *  1. VTpass orders still "pending" at the supplier -> ask VTpass for the result.
 *  2. Naira orders where the customer paid on Paystack but never came back and
 *     the webhook was missed -> confirm with Paystack and fulfil.
 * Both steps are idempotent, so overlapping with webhooks is harmless.
 */
async function runOnce() {
  const now = Date.now();

  const pending = await prisma.billPayment.findMany({
    where: {
      status: "SENT_TO_PROVIDER",
      billerCode: { startsWith: "vtpass:" },
      updatedAt: { lt: new Date(now - 90 * 1000) },
    },
    take: 50,
  });
  for (const bill of pending) {
    try {
      await reconcileVtpassBill(bill.id);
    } catch (err) {
      logger.error({ err, billPaymentId: bill.id }, "bills.reconcile.vtpass_failed");
    }
  }

  const pendingEsims = await prisma.billPayment.findMany({
    where: {
      status: "SENT_TO_PROVIDER",
      billerCode: { startsWith: "esimaccess:" },
      updatedAt: { lt: new Date(now - 30 * 1000) },
    },
    take: 50,
  });
  for (const bill of pendingEsims) {
    try {
      await reconcileEsimBill(bill.id);
    } catch (err) {
      logger.error({ err, billPaymentId: bill.id }, "bills.reconcile.esim_failed");
    }
  }

  const unpaid = await prisma.billPayment.findMany({
    where: {
      status: "CREATED",
      paymentProvider: "PAYSTACK",
      createdAt: { gt: new Date(now - 24 * 3600 * 1000), lt: new Date(now - 3 * 60 * 1000) },
    },
    take: 50,
  });
  for (const bill of unpaid) {
    if (!bill.paystackReference) continue;
    try {
      await completePaystackBill(bill.paystackReference);
    } catch (err) {
      logger.error({ err, billPaymentId: bill.id }, "bills.reconcile.paystack_failed");
    }
  }
}

export function startBillsReconciler() {
  let running = false;
  const timer = setInterval(async () => {
    if (running) return; // never overlap runs
    running = true;
    try {
      await runOnce();
    } catch (err) {
      logger.error({ err }, "bills.reconcile.run_failed");
    } finally {
      running = false;
    }
  }, INTERVAL_MS);
  timer.unref();
}
