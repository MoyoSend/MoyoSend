import type { FastifyReply, FastifyRequest } from "fastify";
import { env } from "../../config/env";

export const features = {
  sendMoney: env.FEATURE_SEND_MONEY === "true",
  wallet: env.FEATURE_WALLET === "true",
  bills: env.FEATURE_BILLS === "true",
  esim: env.FEATURE_ESIM === "true",
} as const;

export type FeatureName = keyof typeof features;

/**
 * Server-side guard for a disabled module. Hiding a tab in the UI is not
 * enough — anyone can call the API directly — so money-moving routes must
 * refuse here too.
 */
export function requireFeature(name: FeatureName) {
  return async (_req: FastifyRequest, reply: FastifyReply) => {
    if (!features[name]) {
      return reply.code(403).send({ error: "This feature is not available yet" });
    }
  };
}
