import "dotenv/config";
import { z } from "zod";

// Fail fast: the app should refuse to boot with a missing/malformed secret
// rather than silently running with an insecure default in production.
const envSchema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  PORT: z.coerce.number().default(3000),
  LOG_LEVEL: z.string().default("info"),

  DATABASE_URL: z.string().min(1, "DATABASE_URL is required"),

  JWT_SECRET: z.string().min(32, "JWT_SECRET must be at least 32 characters"),
  JWT_ACCESS_TOKEN_TTL: z.string().default("15m"),
  JWT_REFRESH_TOKEN_TTL: z.string().default("30d"),

  REDIS_URL: z.string().optional(),

  KYC_PROVIDER: z.string().default("mock"),
  KYC_API_KEY: z.string().optional(),
  KYC_API_SECRET: z.string().optional(),
  KYC_WORKFLOW_ID: z.string().optional(),
  LIMIT_INCREASE_WORKFLOW_ID: z.string().optional(),
  KYC_WEBHOOK_SIGNING_SECRET: z.string().optional(),

  FX_PROVIDER: z.string().default("mock"),
  FX_API_KEY: z.string().optional(),

  PAYOUT_PROVIDER_AFRICA: z.string().default("mock"),
  PAYOUT_AFRICA_API_KEY: z.string().optional(),
  PAYOUT_PROVIDER_SOUTH_ASIA: z.string().default("mock"),
  PAYOUT_SOUTH_ASIA_API_KEY: z.string().optional(),
  FLW_WEBHOOK_SECRET_HASH: z.string().optional(),

  // Stripe — collects real payment from the sender's card before we move
  // any money. Optional so the app still boots without it (falls back to
  // the old mock ledger-only debit) until this is fully wired in.
  STRIPE_SECRET_KEY: z.string().optional(),
  STRIPE_WEBHOOK_SECRET: z.string().optional(),

  // GoCardless — second funding rail alongside Stripe, for UK Open Banking
  // "Pay by Bank" payments (bank-to-bank via Faster Payments instead of a
  // card network). Optional so the app boots without it; the "Bank
  // transfer" funding option just stays unavailable in the UI until this
  // is set. Sandbox and live use different hosts and access tokens — see
  // gocardless.service.ts for how GOCARDLESS_ENVIRONMENT picks the host.
  GOCARDLESS_ACCESS_TOKEN: z.string().optional(),
  GOCARDLESS_WEBHOOK_SECRET: z.string().optional(),
  GOCARDLESS_ENVIRONMENT: z.enum(["sandbox", "live"]).default("sandbox"),

  // Bill suppliers (airtime/data). Order = preference; the first supplier
  // that is configured and returns a catalogue wins. Flutterwave bills only
  // work for merchants whose signup country is Nigeria, so VTpass is the
  // fallback/alternative. VTpass uses different keys for GET (public) and
  // POST (secret) calls.
  BILLS_SUPPLIER_ORDER: z.string().default("vtpass,flutterwave"),
  VTPASS_API_KEY: z.string().optional(),
  VTPASS_PUBLIC_KEY: z.string().optional(),
  VTPASS_SECRET_KEY: z.string().optional(),
  VTPASS_ENVIRONMENT: z.enum(["sandbox", "live"]).default("sandbox"),

  // eSIM Access (travel eSIM wholesale). ESIMACCESS_ACCESS_CODE is both the
  // API id and the signing key. ESIM_MARKUP_BPS is our margin on the
  // wholesale price (3000 = 30%); change it in Railway without a deploy.
  ESIMACCESS_ACCESS_CODE: z.string().optional(),
  ESIMACCESS_SECRET_KEY: z.string().optional(),
  // Comma-separated emails allowed into the bills admin screen (in addition to ADMIN-role users).
  ADMIN_EMAILS: z.string().optional(),
  ESIM_MARKUP_BPS: z.coerce.number().int().min(0).max(20000).default(3000),

  // Paystack — collects naira payments (card, bank transfer, USSD) from
  // customers inside Nigeria for airtime/data/bills. Optional: until it is
  // set, the naira checkout stays hidden in the UI. The same secret key
  // signs inbound webhooks (HMAC-SHA512 in the x-paystack-signature header).
  PAYSTACK_SECRET_KEY: z.string().optional(),
  // Optional: the separate "webhook signing secret" (whsec_...) some Paystack
  // dashboards show under Developers → API configuration.
  PAYSTACK_WEBHOOK_SECRET: z.string().optional(),

  // Service fee for customers paying in naira inside Nigeria.
  BILLS_NGN_FEE_FLAT_NAIRA: z.coerce.number().int().min(0).default(50),
  BILLS_NGN_FEE_BPS: z.coerce.number().int().min(0).max(1000).default(100),

  // Product feature flags. Money transfer and the stored-value wallet stay
  // OFF until the licensing position is settled (FCA registration / agent
  // arrangement); bills and eSIM are plain merchant sales and can run now.
  // Flip a flag in Railway env vars to launch a module — no redeploy of
  // code needed beyond the restart.
  FEATURE_SEND_MONEY: z.enum(["true", "false"]).default("false"),
  FEATURE_WALLET: z.enum(["true", "false"]).default("false"),
  FEATURE_BILLS: z.enum(["true", "false"]).default("true"),
  FEATURE_ESIM: z.enum(["true", "false"]).default("false"),

  // Resend — sends transactional emails (password reset for now, more
  // later). Optional so the app still boots without it; requests just get
  // logged instead of emailed.
  RESEND_API_KEY: z.string().optional(),
  EMAIL_FROM: z.string().default("MoyoSend <onboarding@resend.dev>"),

  // Base URL of the web app, used to build links inside emails (e.g. the
  // password reset link).
  FRONTEND_URL: z.string().default("http://localhost:5173"),
  CORS_ALLOWED_ORIGINS: z.string().optional(),

  KMS_KEY_ID: z.string().optional(),
});

function loadEnv() {
  const parsed = envSchema.safeParse(process.env);
  if (!parsed.success) {
    // eslint-disable-next-line no-console
    console.error("Invalid environment configuration:", parsed.error.flatten().fieldErrors);
    process.exit(1);
  }
  return parsed.data;
}

export const env = loadEnv();
export type Env = typeof env;
