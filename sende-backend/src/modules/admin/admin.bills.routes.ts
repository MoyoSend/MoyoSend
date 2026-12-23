import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { prisma } from "../../db/client";
import { env } from "../../config/env";
import { requireAuth } from "../../middleware/auth";
import { recordAuditEvent } from "../../utils/audit";
import {
  completePaystackBill,
  reconcileEsimBill,
  reconcileVtpassBill,
  refundBillPayment,
  retryBillCardRefund,
} from "../bills/bill.service";

/**
 * Staff screen for bill / airtime / eSIM orders that need a human: stuck at
 * the supplier, failed, refunds that didn't reach the customer, or flagged for
 * a manual check. Access: ADMIN / COMPLIANCE_OFFICER role, or an email listed
 * in the ADMIN_EMAILS variable. Every action writes an audit event.
 */
async function requireBillsStaff(req: FastifyRequest, reply: FastifyReply) {
  if (req.user.role === "ADMIN" || req.user.role === "COMPLIANCE_OFFICER") return;
  const allowed = (env.ADMIN_EMAILS ?? "")
    .split(",")
    .map((e) => e.trim().toLowerCase())
    .filter(Boolean);
  if (allowed.length > 0) {
    const user = await prisma.user.findUnique({ where: { id: req.user.sub }, select: { email: true } });
    if (user && allowed.includes(user.email.toLowerCase())) return;
  }
  return reply.forbidden("You do not have permission to perform this action");
}

const MIN = 60 * 1000;

export default async function adminBillsRoutes(app: FastifyInstance) {
  app.addHook("preHandler", requireAuth);
  app.addHook("preHandler", requireBillsStaff);

  app.get("/admin/bills", async (req, reply) => {
    const query = z
      .object({ filter: z.enum(["attention", "all"]).default("attention"), limit: z.coerce.number().int().min(1).max(200).default(50) })
      .parse(req.query);
    const now = Date.now();

    const where =
      query.filter === "all"
        ? {}
        : {
            OR: [
              { status: "FAILED" as const },
              { status: "COMPLIANCE_HOLD" as const },
              { status: "FUNDS_COLLECTED" as const, updatedAt: { lt: new Date(now - 5 * MIN) } },
              { status: "SENT_TO_PROVIDER" as const, updatedAt: { lt: new Date(now - 15 * MIN) } },
              { failureReason: { contains: "MANUALLY" } },
            ],
          };

    const rows = await prisma.billPayment.findMany({
      where,
      orderBy: { createdAt: "desc" },
      take: query.limit,
      include: { user: { select: { email: true } } },
    });

    // Deliberately leave out phone numbers, meter numbers and payment ids.
    const bills = rows.map((b) => ({
      id: b.id,
      createdAt: b.createdAt,
      updatedAt: b.updatedAt,
      userEmail: b.user.email,
      type: b.type,
      network: b.network,
      billerCode: b.billerCode,
      status: b.status,
      failureReason: b.failureReason,
      sendAmount: b.sendAmount.toString(),
      sendCurrency: b.sendCurrency,
      ngnAmountMinor: b.ngnAmountMinor.toString(),
      paymentProvider: b.paymentProvider,
      providerTxRef: b.providerTxRef,
      deliveryToken: b.deliveryToken,
    }));
    return reply.send({ bills });
  });

  // Ask the supplier / payment provider again and settle the order if it can be.
  app.post("/admin/bills/:id/recheck", async (req, reply) => {
    const { id } = z.object({ id: z.string().uuid() }).parse(req.params);
    const bill = await prisma.billPayment.findUnique({ where: { id } });
    if (!bill) return reply.notFound();

    let result;
    if (bill.status === "CREATED" && bill.paystackReference) {
      result = await completePaystackBill(bill.paystackReference);
    } else if (bill.billerCode.startsWith("vtpass:")) {
      result = await reconcileVtpassBill(id);
    } else if (bill.billerCode.startsWith("esimaccess:")) {
      result = await reconcileEsimBill(id);
    } else {
      return reply.badRequest("Nothing to re-check for this order");
    }

    await recordAuditEvent({
      actorId: req.user.sub,
      actorLabel: `staff:${req.user.sub}`,
      action: "bill.recheck",
      targetType: "BillPayment",
      targetId: id,
      metadata: { before: bill.status, after: result?.status },
    });
    return reply.send({ status: result?.status ?? bill.status });
  });

  // Give the customer their money back. Refused for orders already delivered.
  app.post("/admin/bills/:id/refund", async (req, reply) => {
    const { id } = z.object({ id: z.string().uuid() }).parse(req.params);
    const body = z.object({ reason: z.string().min(3).max(200) }).parse(req.body);
    const bill = await prisma.billPayment.findUnique({ where: { id } });
    if (!bill) return reply.notFound();
    if (["SUCCESSFUL", "REFUNDED", "REFUND_INITIATED", "CREATED"].includes(bill.status)) {
      return reply.badRequest(`An order in status ${bill.status} can't be refunded here`);
    }

    await refundBillPayment(id, `staff_refund: ${body.reason}`);
    await recordAuditEvent({
      actorId: req.user.sub,
      actorLabel: `staff:${req.user.sub}`,
      action: "bill.refund",
      targetType: "BillPayment",
      targetId: id,
      metadata: { reason: body.reason, statusBefore: bill.status },
    });
    return reply.send({ status: "refunded" });
  });

  // The order is already refunded in our books but the card/bank refund failed.
  app.post("/admin/bills/:id/retry-refund", async (req, reply) => {
    const { id } = z.object({ id: z.string().uuid() }).parse(req.params);
    try {
      await retryBillCardRefund(id);
    } catch (err) {
      return reply.badRequest(err instanceof Error ? err.message : "Refund retry failed");
    }
    await recordAuditEvent({
      actorId: req.user.sub,
      actorLabel: `staff:${req.user.sub}`,
      action: "bill.retry_card_refund",
      targetType: "BillPayment",
      targetId: id,
    });
    return reply.send({ status: "refund_retried" });
  });

  // Staff checked it by hand (e.g. confirmed delivery with the supplier):
  // clear the flag so it leaves the attention list.
  app.post("/admin/bills/:id/resolve", async (req, reply) => {
    const { id } = z.object({ id: z.string().uuid() }).parse(req.params);
    const body = z.object({ note: z.string().min(3).max(200) }).parse(req.body);
    const bill = await prisma.billPayment.findUnique({ where: { id } });
    if (!bill) return reply.notFound();
    await prisma.billPayment.update({ where: { id }, data: { failureReason: "RESOLVED_BY_STAFF" } });
    await recordAuditEvent({
      actorId: req.user.sub,
      actorLabel: `staff:${req.user.sub}`,
      action: "bill.resolved",
      targetType: "BillPayment",
      targetId: id,
      metadata: { note: body.note, previousReason: bill.failureReason },
    });
    return reply.send({ status: "resolved" });
  });
}
