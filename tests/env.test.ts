import { describe, expect, it } from "vitest";
import { parseEnv } from "@/env";

const key = Buffer.alloc(32, 7).toString("base64");
const base = {
  DATABASE_URL: "postgres://u:p@h/db",
  PLAID_CLIENT_ID: "cid",
  PLAID_SECRET: "super-secret-value",
  PLAID_ENV: "sandbox",
  TOKEN_ENCRYPTION_KEY: key,
  BETTER_AUTH_SECRET: "x".repeat(32),
  BETTER_AUTH_URL: "https://finance.example.com",
  GOOGLE_CLIENT_ID: "g",
  GOOGLE_CLIENT_SECRET: "gs",
  CRON_SECRET: "c".repeat(16),
  PUBLIC_BASE_URL: "https://finance.example.com",
  ALLOWED_EMAIL: "owner@example.com",
};

describe("parseEnv", () => {
  it("names a missing key without echoing any value", () => {
    const { PLAID_SECRET: _omit, ...rest } = base;
    let msg = "";
    try {
      parseEnv(rest);
    } catch (e) {
      msg = String(e);
    }
    expect(msg).toContain("PLAID_SECRET");
    expect(msg).not.toContain("postgres://u:p@h/db");
    expect(msg).not.toContain(key);
  });

  it("rejects an encryption key that is not 32 bytes", () => {
    expect(() => parseEnv({ ...base, TOKEN_ENCRYPTION_KEY: Buffer.alloc(16).toString("base64") })).toThrow(
      /TOKEN_ENCRYPTION_KEY/,
    );
  });

  it("defaults LINK_ENABLED to false and parses true", () => {
    expect(parseEnv(base).LINK_ENABLED).toBe(false);
    expect(parseEnv({ ...base, LINK_ENABLED: "true" }).LINK_ENABLED).toBe(true);
  });

  it("requires ALLOWED_EMAIL (no default) and defaults TOKEN_KEY_VERSION", () => {
    const { ALLOWED_EMAIL: _omit, ...rest } = base;
    expect(() => parseEnv(rest)).toThrow(/ALLOWED_EMAIL/);
    expect(parseEnv(base).ALLOWED_EMAIL).toBe("owner@example.com");
    expect(parseEnv(base).TOKEN_KEY_VERSION).toBe(1);
  });

  it("accepts an optional IANA APP_TIMEZONE and rejects an invalid one", () => {
    expect(parseEnv(base).APP_TIMEZONE).toBeUndefined();
    expect(parseEnv({ ...base, APP_TIMEZONE: "America/New_York" }).APP_TIMEZONE).toBe("America/New_York");
    expect(() => parseEnv({ ...base, APP_TIMEZONE: "Not/AZone" })).toThrow(/APP_TIMEZONE/);
  });
});
