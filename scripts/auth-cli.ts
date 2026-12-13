// Used only by `npx @better-auth/cli generate` to emit the auth tables.
import { drizzle } from "drizzle-orm/pglite";
import { createAuth } from "../src/auth";

export const auth = createAuth(drizzle.mock() as never, {
  BETTER_AUTH_SECRET: "x".repeat(40),
  BETTER_AUTH_URL: "https://finance.example.com",
  GOOGLE_CLIENT_ID: "x",
  GOOGLE_CLIENT_SECRET: "x",
  ALLOWED_EMAIL: "owner@example.com",
});
