import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { requireAuth } from "../../middleware/auth";
import {
  createPaymentIntent,
  constructWebhookEvent,
  getOrCreateStripeCustomer,
  createSetupIntent,
  listPaymentMethods,
  detachPaymentMethod,
} from "./payment.service";
import {
  gocardlessEnabled,
  createOpenBankingPaymentRequest,
  createBillingRequestFlow,
  verifyWebhookSignature,
} from "./gocardless.service";
import { verifyPaystackSignature } from "./paystack.service";
import { completePaystackBill, reconcileVtpassBill } from "../bills/bill.service";
import { prisma } from "../../db/client";
import { logger } from "../../utils/logger";
import { env } from "../../config/env";

const createIntentSchema = z.object({
  amountMinor: z.coerce.bigint().positive(),
  currency: z.string().length(3),
  transactionRef: z.string().min(1),
  paymentMethodId: z.string().optional(),
  savePaymentMethod: z.boolean().optional(),
});

const startOpenBankingSchema = z.object({
  amountMinor: z.coerce.bigint().positive(),
  currency: z.string().length(3),
  transactionRef: z.string().min(1),
  // Where the frontend wants the payer sent back to once they've approved
  // (or abandoned) the payment in their bank's app/website.
  returnUrl: z.string().url(),
});

export default async function paymentsRoutes(app: FastifyInstance) {
  app.post("/payments/create-intent", { preHandler: [requireAuth] }, async (req, reply) => {
    const body = createIntentSchema.parse(req.body);
    const user = await prisma.user.findUniqueOrThrow({ where: { id: req.user.sub } });
    const customerId = await getOrCreateStripeCustomer(req.user.sub, user.email);

    const intent = await createPaymentIntent(
      body.amountMinor,
      body.currency,
      { userId: req.user.sub, transactionRef: body.transactionRef },
      { customerId, paymentMethodId: body.paymentMethodId, savePaymentMethod: body.savePaymentMethod }
    );
    return reply.send({
      clientSecret: intent.client_secret,
      paymentIntentId: intent.id,
      status: intent.status,
    });
  });

  // Reports whether "Bank transfer" should even show up as a funding
  // option in the UI — GoCardless isn't configured until the user sets
  // GOCARDLESS_ACCESS_TOKEN, and there's no point offering a method that
  // will just fail.
  app.get("/payments/funding-methods", async (_req, reply) => {
    return reply.send({ card: true, openBanking: gocardlessEnabled });
  });

  // Starts a GoCardless "Pay by Bank" collection: creates a Billing Request
  // for this exact amount, wraps it in a hosted flow, and hands back the
  // URL the frontend should send the payer to. Nothing is charged yet —
  // that only happens once the payer authorises it with their own bank.
  app.post("/payments/open-banking/start", { preHandler: [requireAuth] }, async (req, reply) => {
    if (!gocardlessEnabled) {
      return reply.badRequest("Bank transfer is not available right now");
    }
    const body = startOpenBankingSchema.parse(req.body);

    const { billingRequestId } = await createOpenBankingPaymentRequest(
      body.amountMinor,
      body.currency,
      `MoyoSend transfer ${body.transactionRef}`,
      { userId: req.user.sub, transactionRef: body.transactionRef }
    );
    const { authorisationUrl } = await createBillingRequestFlow(billingRequestId, body.returnUrl);

    return reply.send({ billingRequestId, authorisationUrl });
  });

  app.post("/payments/setup-intent", { preHandler: [requireAuth] }, async (req, reply) => {
    const user = await prisma.user.findUniqueOrThrow({ where: { id: req.user.sub } });
    const customerId = await getOrCreateStripeCustomer(req.user.sub, user.email);
    const setupIntent = await createSetupIntent(customerId);
    return reply.send({ clientSecret: setupIntent.client_secret });
  });

  app.get("/payments/payment-methods", { preHandler: [requireAuth] }, async (req, reply) => {
    const user = await prisma.user.findUniqueOrThrow({ where: { id: req.user.sub } });
    if (!user.stripeCustomerId) return reply.send({ cards: [] });
    const cards = await listPaymentMethods(user.stripeCustomerId);
    return reply.send({ cards });
  });

  app.delete("/payments/payment-methods/:id", { preHandler: [requireAuth] }, async (req, reply) => {
    const params = z.object({ id: z.string().min(1) }).parse(req.params);
    const user = await prisma.user.findUniqueOrThrow({ where: { id: req.user.sub } });
    if (!user.stripeCustomerId) return reply.notFound();

    // Confirm this payment method actually belongs to the requesting
    // user's own Stripe customer before detaching it — otherwise anyone
    // could remove someone else's saved card by guessing its id.
    const cards = await listPaymentMethods(user.stripeCustomerId);
    if (!cards.some((c) => c.id === params.id)) return reply.notFound();

    await detachPaymentMethod(params.id);
    return reply.send({ removed: true });
  });

  // Stripe requires the raw, unparsed request body to verify its webhook
  // signature. Registering a buffer content-type parser inside this nested
  // plugin scopes it to just this route — every other JSON endpoint in the
  // app keeps using the default parser, thanks to Fastify's encapsulation.
  app.register(async function stripeWebhookScope(instance) {
    instance.addContentTypeParser("application/json", { parseAs: "buffer" }, (_req, body, done) => {
      done(null, body);
    });

    instance.post("/webhooks/stripe", async (req, reply) => {
      const signature = req.headers["stripe-signature"];
      if (typeof signature !== "string") {
        return reply.unauthorized("Missing Stripe signature");
      }

      let event;
      try {
        event = constructWebhookEvent(req.body as Buffer, signature);
      } catch (err) {
        logger.warn({ err }, "payments.stripe.invalid_webhook_signature");
        return reply.unauthorized("Invalid Stripe signature");
      }

      logger.info({ type: event.type }, "payments.stripe.webhook_received");
      // Event handling (payment_intent.succeeded / payment_failed) comes
      // in the next step, once we've confirmed this endpoint is reachable.

      return reply.send({ received: true });
    });
  });

  // VTpass "transaction-update" webhook. VTpass doesn't sign these, so the
  // body is never trusted: we only take the request id from it and ask VTpass
  // directly (requery) what really happened before confirming or refunding.
  // VTpass expects {"response":"success"} back.
  app.register(async function vtpassWebhookScope(instance) {
    // VTpass doesn't always send application/json (it returned 415 before),
    // so accept any content type as raw text and pull the request id out of it.
    instance.addContentTypeParser("*", { parseAs: "string" }, (_req, body, done) => done(null, body));
    instance.addContentTypeParser("application/json", { parseAs: "string" }, (_req, body, done) =>
      done(null, body)
    );

    instance.post("/webhooks/vtpass", async (req, reply) => {
      const raw = typeof req.body === "string" ? req.body : JSON.stringify(req.body ?? {});
      // Our request ids are 12 date digits + 32 hex characters.
      const requestId = raw.match(/\d{12}[0-9a-f]{32}/)?.[0];
      logger.info({ hasRequestId: Boolean(requestId) }, "payments.vtpass.webhook_received");
      if (requestId) {
        try {
          const bill = await prisma.billPayment.findUnique({ where: { providerTxRef: requestId } });
          if (bill) await reconcileVtpassBill(bill.id);
        } catch (err) {
          // The background reconciler will pick it up.
          logger.error({ err, requestId }, "payments.vtpass.webhook_failed");
        }
      }
      return reply.send({ response: "success" });
    });
  });

  // Paystack signs the raw body with HMAC-SHA512 (x-paystack-signature).
  // On charge.success we re-verify with Paystack and fulfil the order.
  app.register(async function paystackWebhookScope(instance) {
    instance.addContentTypeParser("application/json", { parseAs: "buffer" }, (_req, body, done) => {
      done(null, body);
    });

    instance.post("/webhooks/paystack", async (req, reply) => {
      const signature = req.headers["x-paystack-signature"];
      if (typeof signature !== "string") return reply.unauthorized("Missing Paystack signature");
      if (!verifyPaystackSignature(req.body as Buffer, signature)) {
        logger.warn("payments.paystack.invalid_webhook_signature");
        return reply.unauthorized("Invalid Paystack signature");
      }

      let event: { event?: string; data?: { reference?: string } } = {};
      try {
        event = JSON.parse((req.body as Buffer).toString("utf8"));
      } catch {
        return reply.badRequest("Invalid payload");
      }
      logger.info({ type: event.event }, "payments.paystack.webhook_received");

      if (event.event === "charge.success" && event.data?.reference) {
        try {
          await completePaystackBill(event.data.reference);
        } catch (err) {
          // Return 500 so Paystack retries the webhook.
          logger.error({ err, reference: event.data.reference }, "payments.paystack.fulfil_failed");
          return reply.internalServerError("Fulfilment failed");
        }
      }
      return reply.send({ received: true });
    });
  });

  // GoCardless also signs its raw request body, using HMAC-SHA256 in a
  // Webhook-Signature header rather than Stripe's scheme — same reason for
  // scoping a buffer parser to just this route.
  app.register(async function gocardlessWebhookScope(instance) {
    instance.addContentTypeParser("application/json", { parseAs: "buffer" }, (_req, body, done) => {
      done(null, body);
    });

    instance.post("/webhooks/gocardless", async (req, reply) => {
      const signature = req.headers["webhook-signature"];
      if (typeof signature !== "string") {
        return reply.unauthorized("Missing GoCardless signature");
      }
      if (!env.GOCARDLESS_WEBHOOK_SECRET) {
        logger.warn("payments.gocardless.webhook_not_configured");
        return reply.unauthorized("GoCardless webhook is not configured");
      }

      let valid: boolean;
      try {
        valid = verifyWebhookSignature(req.body as Buffer, signature);
      } catch (err) {
        logger.warn({ err }, "payments.gocardless.invalid_webhook_signature");
        return reply.unauthorized("Invalid GoCardless signature");
      }
      if (!valid) {
        return reply.unauthorized("Invalid GoCardless signature");
      }

      // As with the Stripe webhook above, transaction confirmation
      // currently happens synchronously via verifyOpenBankingPayment when
      // the frontend calls back in — this endpoint exists for
      // observability/future event-driven handling, not as the source of
      // truth yet.
      let events: unknown;
      try {
        events = JSON.parse((req.body as Buffer).toString("utf8"))?.events;
      } catch {
        events = undefined;
      }
      logger.info({ events }, "payments.gocardless.webhook_received");

      return reply.send({ received: true });
    });
  });
}