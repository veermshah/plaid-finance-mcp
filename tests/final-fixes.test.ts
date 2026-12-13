import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { McpServer } from "@modelcontextprotocol/server";
import { items, linkSessions } from "@/db/schema";
import type { Db } from "@/db/client";
import { completeLinkSession, resolvePendingSessions } from "@/lib/link";
import { handlePlaidWebhook } from "@/lib/webhook";
import { registerTools } from "@/mcp/server";
import { encryptToken } from "@/lib/crypto";
import { createTestDb } from "./helpers/db";
import { createFakePlaid } from "./helpers/fakePlaid";
import { ITEM_ID, KEY, KEYS, seedItem } from "./helpers/fixtures";

const cfg = { publicBaseUrl: "https://x", key: KEY, keyVersion: 1 };
const syncOk = {
  transactionsSync: () => ({ added: [], modified: [], removed: [], next_cursor: "c", has_more: false, accounts: [] }),
  liabilitiesGet: () => ({ liabilities: { credit: [] } }),
  transactionsRecurringGet: () => ({ inflow_streams: [], outflow_streams: [] }),
};

let db: Db;
beforeEach(async () => {
  db = await createTestDb();
});

describe("Final #1: historical_ready from SYNC_UPDATES_AVAILABLE", () => {
  it("sets historical_ready when historical_update_complete is true", async () => {
    await seedItem(db);
    await handlePlaidWebhook({ db, plaid: createFakePlaid(syncOk), keys: KEYS, ...cfg }, {
      webhook_type: "TRANSACTIONS", webhook_code: "SYNC_UPDATES_AVAILABLE", item_id: ITEM_ID, historical_update_complete: true,
    });
    expect((await db.select().from(items))[0]?.historicalReady).toBe(true);
  });
});

describe("Final #2: update-mode sessions", () => {
  it("SESSION_FINISHED for an update-mode session restores the item without exchanging", async () => {
    await seedItem(db, { status: "login_required", lastErrorCode: "ITEM_LOGIN_REQUIRED" });
    await db.insert(linkSessions).values({ linkToken: "lt-upd", status: "pending", updateMode: true, itemId: ITEM_ID });
    const plaid = createFakePlaid(syncOk);
    await handlePlaidWebhook({ db, plaid, keys: KEYS, ...cfg }, {
      webhook_type: "LINK", webhook_code: "SESSION_FINISHED", status: "SUCCESS", link_token: "lt-upd", public_tokens: ["pub-x"],
    });
    expect(plaid.calls.some((c) => c.method === "itemPublicTokenExchange")).toBe(false);
    const [item] = await db.select().from(items);
    expect(item?.status).toBe("ok");
    expect((await db.select().from(linkSessions))[0]?.status).toBe("completed");
    expect(plaid.calls.some((c) => c.method === "transactionsSync")).toBe(true);
  });

  it("completeLinkSession refuses update-mode sessions", async () => {
    await db.insert(linkSessions).values({ linkToken: "lt-upd", status: "pending", updateMode: true });
    const plaid = createFakePlaid({ itemPublicTokenExchange: () => ({ access_token: "a", item_id: "i" }) });
    await expect(completeLinkSession({ db, plaid, keys: KEYS, ...cfg }, "lt-upd", "pub")).rejects.toThrow();
    expect(plaid.calls).toHaveLength(0);
  });
});

describe("Final #3: never re-exchange after a successful exchange", () => {
  it("marks the session failed (not pending) when storing fails after the exchange", async () => {
    await db.insert(linkSessions).values({ linkToken: "lt-1", status: "pending" });
    const plaid = createFakePlaid({ itemPublicTokenExchange: () => ({ access_token: "a", item_id: "item-x" }) });
    const badKey = Buffer.alloc(5); // makes encryption throw after the exchange succeeded
    await expect(completeLinkSession({ db, plaid, keys: KEYS, ...cfg, key: badKey }, "lt-1", "pub")).rejects.toThrow();
    expect((await db.select().from(linkSessions))[0]?.status).toBe("failed");
  });

  it("puts the session back to pending only when the exchange itself failed", async () => {
    await db.insert(linkSessions).values({ linkToken: "lt-1", status: "pending" });
    const plaid = createFakePlaid({ itemPublicTokenExchange: () => { throw new Error("network"); } });
    await expect(completeLinkSession({ db, plaid, keys: KEYS, ...cfg }, "lt-1", "pub")).rejects.toThrow();
    expect((await db.select().from(linkSessions))[0]?.status).toBe("pending");
  });

  it("keeps a completed session completed even if the first sync fails", async () => {
    await db.insert(linkSessions).values({ linkToken: "lt-1", status: "pending" });
    const plaid = createFakePlaid({ itemPublicTokenExchange: () => ({ access_token: "a", item_id: "item-x" }) }); // sync calls will throw
    await completeLinkSession({ db, plaid, keys: KEYS, ...cfg }, "lt-1", "pub");
    expect((await db.select().from(linkSessions))[0]?.status).toBe("completed");
  });

  it("marks sessions stuck in exchanging for over 10 minutes as failed", async () => {
    const now = new Date();
    await db.insert(linkSessions).values({ linkToken: "lt-1", status: "exchanging", createdAt: new Date(now.getTime() - 20 * 60_000) });
    await resolvePendingSessions({ db, plaid: createFakePlaid({}), keys: KEYS, ...cfg }, now);
    expect((await db.select().from(linkSessions))[0]?.status).toBe("failed");
  });
});

describe("Final #4: tools use the newest item", () => {
  it("connection_status reports the most recently linked item", async () => {
    await seedItem(db, { createdAt: new Date("2026-01-01T00:00:00Z"), status: "login_required" });
    await db.insert(items).values({ id: "item-new", plaidItemId: "item-new", institutionName: "Bank", accessTokenEnc: encryptToken("t", "item-new", KEY, 1), keyVersion: 1, createdAt: new Date("2026-11-01T00:00:00Z"), status: "ok" });
    const server = new McpServer({ name: "t", version: "1" });
    registerTools(server, { db, plaid: createFakePlaid({}), keys: KEYS, ...cfg, linkEnabled: false, now: () => new Date() });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await server.connect(a);
    const client = new Client({ name: "c", version: "1" });
    await client.connect(b);
    const res = await client.callTool({ name: "connection_status", arguments: {} });
    const body = JSON.parse((res.content as Array<{ text: string }>)[0]!.text);
    expect(body.status).toBe("ok");
    void eq;
  });
});
