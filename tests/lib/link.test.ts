import { beforeEach, describe, expect, it } from "vitest";
import { items, linkSessions } from "@/db/schema";
import type { Db } from "@/db/client";
import { completeLinkSession, fixConnection, resolvePendingSessions, startLink } from "@/lib/link";
import { createTestDb } from "../helpers/db";
import { createFakePlaid } from "../helpers/fakePlaid";
import { KEY, KEYS, seedItem } from "../helpers/fixtures";

const BASE = "https://finance.example.com";
const linkCfg = { publicBaseUrl: BASE, key: KEY, keyVersion: 1 };
const syncOk = { transactionsSync: () => ({ added: [], modified: [], removed: [], next_cursor: "c", has_more: false, accounts: [] }), liabilitiesGet: () => ({ liabilities: { credit: [] } }), transactionsRecurringGet: () => ({ inflow_streams: [], outflow_streams: [] }) };

let db: Db;
beforeEach(async () => {
  db = await createTestDb();
});

describe("startLink", () => {
  it("creates a Hosted Link token with 730 days of history and liabilities as required-if-supported", async () => {
    const plaid = createFakePlaid({ linkTokenCreate: () => ({ link_token: "lt-1", hosted_link_url: "https://secure.plaid.com/hl/abc" }) });
    const res = await startLink({ db, plaid, keys: KEYS, ...linkCfg }, {});
    expect(res).toEqual({ url: "https://secure.plaid.com/hl/abc", expiresInMinutes: 30 });
    const req = plaid.calls[0]?.req as Record<string, unknown>;
    expect(req.products).toEqual(["transactions"]);
    expect(req.required_if_supported_products).toEqual(["liabilities"]);
    expect(req.transactions).toEqual({ days_requested: 730 });
    expect(req.country_codes).toEqual(["US"]);
    expect(req.hosted_link).toEqual({});
    expect(req.webhook).toBe(`${BASE}/api/plaid/webhook`);
    expect(req).not.toHaveProperty("access_token");
    const [session] = await db.select().from(linkSessions);
    expect(session?.status).toBe("pending");
    expect(session?.linkToken).toBe("lt-1");
  });

  it("refuses when an item exists unless confirmNewItem is true", async () => {
    await seedItem(db);
    const plaid = createFakePlaid({ linkTokenCreate: () => ({ link_token: "lt-2", hosted_link_url: "u" }) });
    expect(await startLink({ db, plaid, keys: KEYS, ...linkCfg }, {})).toEqual({ refused: "item_exists" });
    expect(plaid.calls).toHaveLength(0);
    expect(await startLink({ db, plaid, keys: KEYS, ...linkCfg }, { confirmNewItem: true })).toMatchObject({ url: "u" });
  });

  it("refuses while a session is pending, even with confirmNewItem", async () => {
    await db.insert(linkSessions).values({ linkToken: "lt-old", status: "pending" });
    const plaid = createFakePlaid({});
    expect(await startLink({ db, plaid, keys: KEYS, ...linkCfg }, { confirmNewItem: true })).toEqual({ refused: "session_pending" });
    expect(plaid.calls).toHaveLength(0);
  });
});

describe("completeLinkSession", () => {
  it("exchanges once, stores an encrypted token, completes the session and syncs", async () => {
    await db.insert(linkSessions).values({ linkToken: "lt-1", status: "pending" });
    const plaid = createFakePlaid({
      itemPublicTokenExchange: () => ({ access_token: "access-sandbox-SECRET", item_id: "item-9" }),
      ...syncOk,
    });
    const deps = { db, plaid, keys: KEYS, ...linkCfg };
    expect(await completeLinkSession(deps, "lt-1", "public-1")).toEqual({ itemId: "item-9" });
    await completeLinkSession(deps, "lt-1", "public-1");
    expect(plaid.calls.filter((c) => c.method === "itemPublicTokenExchange")).toHaveLength(1);
    const [item] = await db.select().from(items);
    expect(item?.id).toBe("item-9");
    expect(item?.accessTokenEnc).not.toContain("access-sandbox-SECRET");
    expect(item?.keyVersion).toBe(1);
    const [session] = await db.select().from(linkSessions);
    expect(session?.status).toBe("completed");
    expect(session?.itemId).toBe("item-9");
    expect(plaid.calls.some((c) => c.method === "transactionsSync")).toBe(true);
  });
});

describe("resolvePendingSessions", () => {
  it("expires sessions older than 6 hours without calling Plaid", async () => {
    const now = new Date("2026-11-24T20:00:00Z");
    await db.insert(linkSessions).values({ linkToken: "lt-old", status: "pending", createdAt: new Date("2026-11-24T13:00:00Z") });
    const plaid = createFakePlaid({});
    await resolvePendingSessions({ db, plaid, keys: KEYS, ...linkCfg }, now);
    expect((await db.select().from(linkSessions))[0]?.status).toBe("expired");
    expect(plaid.calls).toHaveLength(0);
  });

  it("completes a finished session found via /link/token/get", async () => {
    const now = new Date();
    await db.insert(linkSessions).values({ linkToken: "lt-1", status: "pending", createdAt: new Date(now.getTime() - 60_000) });
    const plaid = createFakePlaid({
      linkTokenGet: () => ({ link_sessions: [{ results: { item_add_results: [{ public_token: "public-1" }] } }] }),
      itemPublicTokenExchange: () => ({ access_token: "access-x", item_id: "item-7" }),
      ...syncOk,
    });
    await resolvePendingSessions({ db, plaid, keys: KEYS, ...linkCfg }, now);
    expect((await db.select().from(linkSessions))[0]?.status).toBe("completed");
    expect((await db.select().from(items))[0]?.id).toBe("item-7");
  });

  it("leaves a still-open session pending", async () => {
    const now = new Date();
    await db.insert(linkSessions).values({ linkToken: "lt-1", status: "pending", createdAt: new Date(now.getTime() - 60_000) });
    const plaid = createFakePlaid({ linkTokenGet: () => ({ link_sessions: [] }) });
    await resolvePendingSessions({ db, plaid, keys: KEYS, ...linkCfg }, now);
    expect((await db.select().from(linkSessions))[0]?.status).toBe("pending");
  });
});

describe("fixConnection", () => {
  it("returns not_linked with no item", async () => {
    expect(await fixConnection({ db, plaid: createFakePlaid({}), keys: KEYS, ...linkCfg })).toEqual({ refused: "not_linked" });
  });

  it("creates an update-mode link token and never exchanges a public token", async () => {
    await seedItem(db);
    const plaid = createFakePlaid({ linkTokenCreate: () => ({ link_token: "lt-u", hosted_link_url: "https://secure.plaid.com/hl/upd" }) });
    expect(await fixConnection({ db, plaid, keys: KEYS, ...linkCfg })).toEqual({ url: "https://secure.plaid.com/hl/upd" });
    const req = plaid.calls[0]?.req as Record<string, unknown>;
    expect(req.access_token).toBe("access-sandbox-xyz");
    expect(req).not.toHaveProperty("products");
    expect(plaid.calls.some((c) => c.method === "itemPublicTokenExchange")).toBe(false);
  });
});

describe("update-mode sessions", () => {
  it("do not block a new link and expire after 6 hours", async () => {
    const now = new Date("2026-11-24T20:00:00Z");
    await db.insert(linkSessions).values({ linkToken: "lt-upd", status: "pending", updateMode: true, createdAt: new Date("2026-11-24T10:00:00Z") });
    const plaid = createFakePlaid({ linkTokenCreate: () => ({ link_token: "lt-new", hosted_link_url: "u" }), linkTokenGet: () => ({ link_sessions: [] }) });
    expect(await startLink({ db, plaid, keys: KEYS, ...linkCfg }, {})).toMatchObject({ url: "u" });
    await resolvePendingSessions({ db, plaid, keys: KEYS, ...linkCfg }, now);
    const rows = await db.select().from(linkSessions);
    expect(rows.find((r) => r.linkToken === "lt-upd")?.status).toBe("expired");
    expect(plaid.calls.some((c) => c.method === "linkTokenGet" && (c.req as { link_token: string }).link_token === "lt-upd")).toBe(false);
  });
});
