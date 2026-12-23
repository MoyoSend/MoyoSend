import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { prisma } from "../../db/client";
import { requireAuth } from "../../middleware/auth";
import { requireIdempotencyKey, getIdempotencyKey } from "../../middleware/idempotency";
import { listNetworks, listDataBundles, verifyBillAccount } from "./suppliers/registry";
import { createAndProcessBillPayment, createNgnBillCheckout, completePaystackBill } from "./bill.service";
import { ComplianceHoldError } from "../transactions/transactions.service";
import { requireFeature, features } from "../features/features";
import { priceBill, priceBillNgn, MIN_BILL_NGN_MINOR, MIN_ESIM_NGN_MINOR, MIN_BILL_NGN_LOCAL_MINOR } from "./bills.pricing";
import { isPaystackConfigured } from "../payments/paystack.service";

const billTypeEnum = z.enum(["AIRTIME", "DATA", "ELECTRICITY", "TV", "ESIM"]);

// eSIMs are gated by their own switch, separate from the bills switch.
function esimBlocked(type: string) {
  return type === "ESIM" && !features.esim;
}

const createBillPaymentSchema = z
  .object({
    type: billTypeEnum,
    network: z.string().min(1),
    billerCode: z.string().min(1),
    itemCode: z.string().min(1),
    phoneNumber: z.string().min(5).default("not-applicable"), // eSIM orders have no phone number
    accountRef: z.string().min(3).max(40).optional(),
    ngnAmountMinor: z.coerce.bigint().positive().optional(),
    sendCurrency: z.string().length(3),
    paymentIntentId: z.string().min(1),
    sendAmountMinor: z.coerce.bigint().positive(),
  })
  .refine((data) => !["AIRTIME", "ELECTRICITY"].includes(data.type) || data.ngnAmountMinor !== undefined, {
    message: "An amount is required for airtime and electricity orders",
    path: ["ngnAmountMinor"],
  });

export default async function billsRoutes(app: FastifyInstance) {
  app.addHook("preHandler", requireAuth);

  app.get("/bills/networks", async (req, reply) => {
    const query = z.object({ type: billTypeEnum }).parse(req.query);
    if (esimBlocked(query.type)) return reply.send({ networks: [] });
    const networks = await listNetworks(query.type);
    return reply.send({ networks });
  });

  // Confirm a meter / smartcard number and return the account holder's name,
  // so the customer can check it is the right one before paying.
  app.get(
    "/bills/verify-account",
    { config: { rateLimit: { max: 30, timeWindow: "1 minute" } } },
    async (req, reply) => {
      const query = z
        .object({
          billerCode: z.string().min(1),
          accountRef: z.string().min(3).max(40),
          itemCode: z.string().optional(),
        })
        .parse(req.query);
      const result = await verifyBillAccount(query.billerCode, query.accountRef.trim(), query.itemCode);
      return reply.send(result);
    }
  );

  app.get("/bills/data-bundles", async (req, reply) => {
    const query = z.object({ billerCode: z.string().min(1) }).parse(req.query);
    const bundles = await listDataBundles(query.billerCode);
    return reply.send({ bundles });
  });

  // Exact price breakdown for an order, so the UI can show the customer
  // precisely what they'll pay (rate, service fee, total) before they pay.
  app.get("/bills/price", async (req, reply) => {
    const query = z
      .object({
        sendCurrency: z.string().length(3),
        ngnAmountMinor: z.coerce.bigint().positive(),
        type: billTypeEnum.optional(),
      })
      .parse(req.query);
    const minCard = query.type === "ESIM" ? MIN_ESIM_NGN_MINOR : MIN_BILL_NGN_MINOR;
    if (query.ngnAmountMinor < minCard) {
      return reply.badRequest(`The minimum order is ₦${(Number(minCard) / 100).toLocaleString()}`);
    }
    const price = await priceBill(query.sendCurrency, query.ngnAmountMinor);
    return reply.send({
      sendCurrency: price.sendCurrency,
      ngnAmountMinor: price.ngnAmountMinor.toString(),
      rate: price.rate,
      baseMinor: price.baseMinor.toString(),
      feeMinor: price.feeMinor.toString(),
      totalMinor: price.totalMinor.toString(),
      minNgnMinor: minCard.toString(),
    });
  });

  // Naira price (customers paying inside Nigeria): no FX, just the amount
  // plus a small disclosed service fee.
  app.get("/bills/ngn-price", async (req, reply) => {
    const query = z.object({ ngnAmountMinor: z.coerce.bigint().positive() }).parse(req.query);
    if (query.ngnAmountMinor < MIN_BILL_NGN_LOCAL_MINOR) {
      return reply.badRequest("The minimum order is ₦100");
    }
    const price = priceBillNgn(query.ngnAmountMinor);
    return reply.send({
      ngnAmountMinor: price.ngnAmountMinor.toString(),
      feeMinor: price.feeMinor.toString(),
      totalMinor: price.totalMinor.toString(),
      minNgnMinor: MIN_BILL_NGN_LOCAL_MINOR.toString(),
    });
  });

  // Start a naira checkout: creates the order and returns the Paystack page
  // the customer is redirected to. Nothing is delivered until Paystack
  // confirms payment (see completePaystackBill).
  app.post(
    "/bills/ngn-checkout",
    {
      onRequest: [requireFeature("bills")],
      preHandler: [requireIdempotencyKey],
      config: { rateLimit: { max: 20, timeWindow: "1 minute" } },
    },
    async (req, reply) => {
      if (!isPaystackConfigured()) return reply.serviceUnavailable("Naira payments are not available yet");
      const body = z
        .object({
          type: billTypeEnum,
          network: z.string().min(1),
          billerCode: z.string().min(1),
          itemCode: z.string().min(1),
          phoneNumber: z.string().min(5).default("not-applicable"),
          accountRef: z.string().min(3).max(40).optional(),
          ngnAmountMinor: z.coerce.bigint().positive().optional(),
        })
        .parse(req.body);
      if (esimBlocked(body.type)) return reply.code(403).send({ error: "This feature is not available yet" });
      const user = await prisma.user.findUniqueOrThrow({ where: { id: req.user.sub } });
      try {
        const out = await createNgnBillCheckout({
          idempotencyKey: getIdempotencyKey(req),
          userId: user.id,
          userEmail: user.email,
          ...body,
        });
        return reply.code(201).send(out);
      } catch (err) {
        return reply.badRequest(err instanceof Error ? err.message : "Couldn't start the payment");
      }
    }
  );

  // Called when the customer returns from Paystack (and safe to repeat):
  // confirms payment with Paystack and fulfils the order if it's paid.
  app.post("/bills/:id/verify", async (req, reply) => {
    const params = z.object({ id: z.string().uuid() }).parse(req.params);
    const bill = await prisma.billPayment.findFirst({ where: { id: params.id, userId: req.user.sub } });
    if (!bill) return reply.notFound();
    if (!bill.paystackReference) return reply.send({ billPayment: bill });
    const updated = await completePaystackBill(bill.paystackReference);
    return reply.send({ billPayment: updated ?? bill });
  });

  app.post(
    "/bills",
    {
      onRequest: [requireFeature("bills")],
      preHandler: [requireIdempotencyKey],
      config: { rateLimit: { max: 20, timeWindow: "1 minute" } },
    },
    async (req, reply) => {
      const body = createBillPaymentSchema.parse(req.body);
      if (esimBlocked(body.type)) return reply.code(403).send({ error: "This feature is not available yet" });
      const idempotencyKey = getIdempotencyKey(req);

      try {
        const billPayment = await createAndProcessBillPayment({
          idempotencyKey,
          userId: req.user.sub,
          type: body.type,
          network: body.network,
          billerCode: body.billerCode,
          itemCode: body.itemCode,
          phoneNumber: body.phoneNumber,
          accountRef: body.accountRef,
          ngnAmountMinor: body.ngnAmountMinor,
          sendCurrency: body.sendCurrency,
          paymentIntentId: body.paymentIntentId,
          sendAmountMinor: body.sendAmountMinor,
        });
        return reply.code(201).send({ billPayment });
      } catch (err) {
        if (err instanceof ComplianceHoldError) {
          return reply.code(202).send({ status: "COMPLIANCE_HOLD", reasons: err.reasons });
        }
        throw err;
      }
    }
  );

  app.get("/bills", async (req, reply) => {
    const billPayments = await prisma.billPayment.findMany({
      where: { userId: req.user.sub },
      orderBy: { createdAt: "desc" },
      take: 50,
    });
    return reply.send({ billPayments });
  });

  app.get("/bills/:id", async (req, reply) => {
    const params = z.object({ id: z.string().uuid() }).parse(req.params);
    const billPayment = await prisma.billPayment.findFirst({ where: { id: params.id, userId: req.user.sub } });
    if (!billPayment) return reply.notFound();
    return reply.send({ billPayment });
  });
}