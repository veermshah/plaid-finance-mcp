import { createHash } from "node:crypto";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { items, linkSessions } from "@/db/schema";
import type { Db } from "@/db/client";
import { handlePlaidWebhook, verifyPlaidWebhook } from "@/lib/webhook";
import { createTestDb } from "../helpers/db";
import { createFakePlaid } from "../helpers/fakePlaid";
import { ITEM_ID, KEY, KEYS, seedItem } from "../helpers/fixtures";

const body = JSON.stringify({ webhook_type: "TRANSACTIONS", webhook_code: "SYNC_UPDATES_AVAILABLE", item_id: "item-1" });
const sha = (s: string) => createHash("sha256").update(s).digest("hex");
let keyPair: Awaited<ReturnType<typeof generateKeyPair>>;
let jwk: Record<string, unknown>;

beforeAll(async () => {
  keyPair = await generateKeyPair("ES256");
  jwk = { ...(await exportJWK(keyPair.publicKey)), kid: "k1", alg: "ES256", use: "sig", created_at: 1, expired_at: null };
});

async function sign(payload: Record<string, unknown>, opts: { iat?: number; alg?: string } = {}) {
  return new SignJWT(payload)
    .setProtectedHeader({ alg: (opts.alg as "ES256") ?? "ES256", kid: "k1", typ: "JWT" })
    .setIssuedAt(opts.iat ?? Math.floor(Date.now() / 1000))
    .sign(keyPair.privateKey);
}

const keyPlaid = () => createFakePlaid({ webhookVerificationKeyGet: () => ({ key: jwk }) });

describe("verifyPlaidWebhook", () => {
  it("accepts a correctly signed, fresh webhook", async () => {
    const jwt = await sign({ request_body_sha256: sha(body) });
    expect(await verifyPlaidWebhook(keyPlaid(), body, jwt, new Date())).toBe(true);
  });

  it("rejects a missing header", async () => {
    expect(await verifyPlaidWebhook(keyPlaid(), body, null, new Date())).toBe(false);
  });

  it("rejects a body hash mismatch", async () => {
    const jwt = await sign({ request_body_sha256: sha("other") });
    expect(await verifyPlaidWebhook(keyPlaid(), body, jwt, new Date())).toBe(false);
  });

  it("rejects a token older than 5 minutes", async () => {
    const jwt = await sign({ request_body_sha256: sha(body) }, { iat: Math.floor(Date.now() / 1000) - 600 });
    expect(await verifyPlaidWebhook(keyPlaid(), body, jwt, new Date())).toBe(false);
  });

  it("rejects a non-ES256 token", async () => {
    const hs = await new SignJWT({ request_body_sha256: sha(body) })
      .setProtectedHeader({ alg: "HS256", kid: "k1" })
      .setIssuedAt()
      .sign(new TextEncoder().encode("x".repeat(32)));
    expect(await verifyPlaidWebhook(keyPlaid(), body, hs, new Date())).toBe(false);
  });

  it("rejects a token signed by a different key", async () => {
    const other = await generateKeyPair("ES256");
    const jwt = await new SignJWT({ request_body_sha256: sha(body) })
      .setProtectedHeader({ alg: "ES256", kid: "k1" })
      .setIssuedAt()
      .sign(other.privateKey);
    expect(await verifyPlaidWebhook(keyPlaid(), body, jwt, new Date())).toBe(false);
  });
});

describe("handlePlaidWebhook", () => {
  let db: Db;
  const cfg = { publicBaseUrl: "https://finance.example.com", key: KEY, keyVersion: 1 };
  const syncOk = {
    transactionsSync: () => ({ added: [], modified: [], removed: [], next_cursor: "c", has_more: false, accounts: [] }),
    liabilitiesGet: () => ({ liabilities: { credit: [] } }),
    transactionsRecurringGet: () => ({ inflow_streams: [], outflow_streams: [] }),
  };
  beforeEach(async () => {
    db = await createTestDb();
  });

  it("completes a session on LINK SESSION_FINISHED", async () => {
    await db.insert(linkSessions).values({ linkToken: "lt-1", status: "pending" });
    const plaid = createFakePlaid({ itemPublicTokenExchange: () => ({ access_token: "a", item_id: "item-5" }), ...syncOk });
    await handlePlaidWebhook({ db, plaid, keys: KEYS, ...cfg }, { webhook_type: "LINK", webhook_code: "SESSION_FINISHED", status: "SUCCESS", link_token: "lt-1", public_tokens: ["pub-1"] });
    expect((await db.select().from(items))[0]?.id).toBe("item-5");
  });

  it("syncs on SYNC_UPDATES_AVAILABLE", async () => {
    await seedItem(db);
    const plaid = createFakePlaid(syncOk);
    await handlePlaidWebhook({ db, plaid, keys: KEYS, ...cfg }, { webhook_type: "TRANSACTIONS", webhook_code: "SYNC_UPDATES_AVAILABLE", item_id: ITEM_ID });
    expect(plaid.calls.some((c) => c.method === "transactionsSync")).toBe(true);
  });

  it("marks history ready on HISTORICAL_UPDATE", async () => {
    await seedItem(db);
    const plaid = createFakePlaid(syncOk);
    await handlePlaidWebhook({ db, plaid, keys: KEYS, ...cfg }, { webhook_type: "TRANSACTIONS", webhook_code: "HISTORICAL_UPDATE", item_id: ITEM_ID });
    expect((await db.select().from(items))[0]?.historicalReady).toBe(true);
  });

  it("records ITEM ERROR codes", async () => {
    await seedItem(db);
    await handlePlaidWebhook({ db, plaid: createFakePlaid({}), keys: KEYS, ...cfg }, { webhook_type: "ITEM", webhook_code: "ERROR", item_id: ITEM_ID, error: { error_code: "ITEM_LOGIN_REQUIRED" } });
    const [item] = await db.select().from(items);
    expect(item?.status).toBe("login_required");
    expect(item?.lastErrorCode).toBe("ITEM_LOGIN_REQUIRED");
  });

  it("ignores unknown webhook types and unknown items", async () => {
    const plaid = createFakePlaid({});
    await handlePlaidWebhook({ db, plaid, keys: KEYS, ...cfg }, { webhook_type: "WHATEVER", webhook_code: "X" });
    await handlePlaidWebhook({ db, plaid, keys: KEYS, ...cfg }, { webhook_type: "TRANSACTIONS", webhook_code: "SYNC_UPDATES_AVAILABLE", item_id: "nope" });
    expect(plaid.calls).toHaveLength(0);
  });
});

describe("webhookResponse", () => {
  it("returns 401 for an unverified request and does nothing", async () => {
    const { webhookResponse } = await import("@/lib/webhook");
    const db = await createTestDb();
    const plaid = createFakePlaid({ webhookVerificationKeyGet: () => ({ key: jwk }) });
    const req = new Request("https://x/api/plaid/webhook", { method: "POST", body });
    const res = await webhookResponse({ db, plaid, keys: KEYS, publicBaseUrl: "https://x", key: KEY, keyVersion: 1 }, req);
    expect(res.status).toBe(401);
  });

  it("returns 200 for a verified request", async () => {
    const { webhookResponse } = await import("@/lib/webhook");
    const db = await createTestDb();
    const plaid = createFakePlaid({ webhookVerificationKeyGet: () => ({ key: jwk }) });
    const jwt = await sign({ request_body_sha256: sha(body) });
    const req = new Request("https://x/api/plaid/webhook", { method: "POST", body, headers: { "plaid-verification": jwt } });
    const res = await webhookResponse({ db, plaid, keys: KEYS, publicBaseUrl: "https://x", key: KEY, keyVersion: 1 }, req);
    expect(res.status).toBe(200);
  });
});
