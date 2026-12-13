import { getDb } from "@/db/client";
import { getEnv } from "@/env";
import type { LinkDeps } from "@/lib/link";
import { createPlaid } from "@/lib/plaid";

let cached: LinkDeps | undefined;

/** Production dependencies built from env. Only route handlers call this. */
export function getDeps(): LinkDeps {
  if (cached) return cached;
  const env = getEnv();
  const key = Buffer.from(env.TOKEN_ENCRYPTION_KEY, "base64");
  cached = {
    db: getDb(env.DATABASE_URL),
    plaid: createPlaid(env),
    keys: { [env.TOKEN_KEY_VERSION]: key },
    key,
    keyVersion: env.TOKEN_KEY_VERSION,
    publicBaseUrl: env.PUBLIC_BASE_URL,
  };
  return cached;
}
