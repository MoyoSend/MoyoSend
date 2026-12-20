import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { prisma } from "../../db/client";
import { features } from "./features";
import { isPaystackConfigured } from "../payments/paystack.service";

const waitlistSchema = z.object({
  email: z.string().email().max(254),
  feature: z.enum(["SEND_MONEY", "ESIM"]),
});

export default async function featuresRoutes(app: FastifyInstance) {
  // Public: the web/mobile apps read this to decide which tiles to show.
  app.get("/config", async (_req, reply) =>
    reply.send({ features, ngnCheckout: isPaystackConfigured() })
  );

  // Public: join the waitlist for a module that isn't live yet. Idempotent
  // per email+feature, and deliberately doesn't reveal whether the email was
  // already on the list.
  app.post(
    "/waitlist",
    { config: { rateLimit: { max: 10, timeWindow: "1 minute" } } },
    async (req, reply) => {
      const body = waitlistSchema.parse(req.body);
      await prisma.waitlistEntry.upsert({
        where: { email_feature: { email: body.email.toLowerCase(), feature: body.feature } },
        update: {},
        create: { email: body.email.toLowerCase(), feature: body.feature },
      });
      return reply.code(201).send({ ok: true });
    }
  );
}
