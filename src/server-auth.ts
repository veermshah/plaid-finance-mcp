import { createAuth, mcpResource, type Auth } from "@/auth";
import { getDb } from "@/db/client";
import { getEnv } from "@/env";

let cached: Auth | undefined;

export function getAuth(): Auth {
  if (cached) return cached;
  const env = getEnv();
  cached = createAuth(getDb(env.DATABASE_URL), env);
  return cached;
}

export const getMcpResource = () => mcpResource(getEnv().BETTER_AUTH_URL);
