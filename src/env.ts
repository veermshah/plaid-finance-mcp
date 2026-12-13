import { z } from "zod";
import { isValidTimeZone } from "@/lib/time";

const bool = z
  .enum(["true", "false", "1", "0"])
  .optional()
  .transform((v) => v === "true" || v === "1");

const schema = z.object({
  DATABASE_URL: z.string().min(1),
  PLAID_CLIENT_ID: z.string().min(1),
  PLAID_SECRET: z.string().min(1),
  PLAID_ENV: z.enum(["sandbox", "production"]),
  TOKEN_ENCRYPTION_KEY: z
    .string()
    .refine((v) => Buffer.from(v, "base64").length === 32, "must be base64 of exactly 32 bytes"),
  TOKEN_KEY_VERSION: z.coerce.number().int().positive().default(1),
  BETTER_AUTH_SECRET: z.string().min(32),
  BETTER_AUTH_URL: z.url(),
  GOOGLE_CLIENT_ID: z.string().min(1),
  GOOGLE_CLIENT_SECRET: z.string().min(1),
  ALLOWED_EMAIL: z.email(),
  CRON_SECRET: z.string().min(16),
  LINK_ENABLED: bool,
  PUBLIC_BASE_URL: z.url(),
  APP_TIMEZONE: z
    .string()
    .optional()
    .refine((v) => v === undefined || v === "" || isValidTimeZone(v), "must be an IANA time zone, e.g. America/New_York"),
});

export type Env = z.infer<typeof schema>;

/** Parses env vars. Errors name the offending keys only, never their values. */
export function parseEnv(raw: Record<string, string | undefined>): Env {
  const result = schema.safeParse(raw);
  if (!result.success) {
    const problems = result.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`);
    throw new Error(`Invalid environment: ${problems.join("; ")}`);
  }
  return result.data;
}

let cached: Env | undefined;

/** Lazily parsed process env, so importing modules in tests never requires real secrets. */
export function getEnv(): Env {
  cached ??= parseEnv(process.env);
  return cached;
}
