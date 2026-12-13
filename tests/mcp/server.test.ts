import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { beforeEach, describe, expect, it } from "vitest";
import { items, transactions } from "@/db/schema";
import type { Db } from "@/db/client";
import { PlaidFailure, type PlaidPort } from "@/lib/plaid";
import { createMcpServer, type ToolDeps } from "@/mcp/server";
import { createTestDb } from "../helpers/db";
import { createFakePlaid } from "../helpers/fakePlaid";
import { CARD, KEY, KEYS, seedAccounts, seedItem } from "../helpers/fixtures";

const READ_TOOLS = ["get_overview", "search_transactions", "spending_summary", "get_recurring", "flag_unusual", "get_card_details"];
const INVEST_TOOLS = ["get_holdings", "get_allocation", "search_investment_transactions"];
const ALL = [...READ_TOOLS, ...INVEST_TOOLS, "connection_status", "tag_transaction", "untag_transaction", "list_tags", "sync_now", "fix_connection"];
const syncOk = {
  transactionsSync: () => ({ added: [], modified: [], removed: [], next_cursor: "c", has_more: false, accounts: [] }),
  liabilitiesGet: () => ({ liabilities: { credit: [] } }),
  transactionsRecurringGet: () => ({ inflow_streams: [], outflow_streams: [] }),
};

let db: Db;
beforeEach(async () => {
  db = await createTestDb();
});

async function connect(plaid: PlaidPort, linkEnabled = false, now = new Date()) {
  const deps: ToolDeps = { db, plaid, keys: KEYS, key: KEY, keyVersion: 1, publicBaseUrl: "https://x", linkEnabled, now: () => now };
  const server = createMcpServer(deps, "test");
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  const client = new Client({ name: "t", version: "1" });
  await client.connect(b);
  return client;
}

async function call(client: Client, name: string, args: Record<string, unknown> = {}) {
  const res = await client.callTool({ name, arguments: args });
  const text = (res.content as Array<{ type: string; text: string }>)[0]?.text ?? "";
  return { res, body: JSON.parse(text) as Record<string, unknown> };
}

describe("tool registration", () => {
  it("hides start_link unless LINK_ENABLED", async () => {
    const names = (await (await connect(createFakePlaid({}))).listTools()).tools.map((t) => t.name).sort();
    expect(names).toEqual([...ALL].sort());
    const withLink = (await (await connect(createFakePlaid({}), true)).listTools()).tools.map((t) => t.name);
    expect(withLink).toContain("start_link");
  });

  it("never exposes a tool that could move money", async () => {
    const names = (await (await connect(createFakePlaid({}), true)).listTools()).tools.map((t) => t.name).join(" ");
    expect(names).not.toMatch(/transfer|pay|send|remove|unlink|delete_item|trade|order|buy|sell/);
  });
});

describe("before linking", () => {
  it("every read tool answers not_linked", async () => {
    const client = await connect(createFakePlaid({}));
    for (const t of READ_TOOLS) {
      const args = t === "spending_summary" || t === "flag_unusual" ? { from: "2026-11-01", to: "2026-11-30" } : {};
      const { res, body } = await call(client, t, args);
      expect(res.isError).toBeFalsy();
      expect(body.status).toBe("not_linked");
    }
  });
});

describe("after linking", () => {
  beforeEach(async () => {
    await seedItem(db, { lastSyncedAt: new Date(), historicalReady: false });
    await seedAccounts(db);
    await db.insert(transactions).values({ plaidTransactionId: "t1", accountId: CARD, date: "2026-11-10", amount: "12.00", name: "Coffee", pending: false, pfcPrimary: "FOOD_AND_DRINK" });
  });

  it("includes as_of and historical_ready, and does not sync fresh data", async () => {
    const plaid = createFakePlaid({});
    const { body } = await call(await connect(plaid), "search_transactions", { text: "coffee" });
    expect(body.as_of).toEqual(expect.any(String));
    expect(body.historical_ready).toBe(false);
    expect((body.items as unknown[]).length).toBe(1);
    expect(plaid.calls).toHaveLength(0);
  });

  it("syncs stale data before answering", async () => {
    await db.update(items).set({ lastSyncedAt: new Date(Date.now() - 2 * 3_600_000) });
    const plaid = createFakePlaid(syncOk);
    await call(await connect(plaid), "get_overview");
    expect(plaid.calls.some((c) => c.method === "transactionsSync")).toBe(true);
  });

  it("still answers from stored data when the sync lease is held", async () => {
    await db.update(items).set({ lastSyncedAt: new Date(Date.now() - 2 * 3_600_000), syncLockUntil: new Date(Date.now() + 60_000) });
    const { res, body } = await call(await connect(createFakePlaid({})), "search_transactions", {});
    expect(res.isError).toBeFalsy();
    expect((body.items as unknown[]).length).toBe(1);
  });

  it("flags a broken connection with a hint", async () => {
    await db.update(items).set({ status: "login_required" });
    const { body } = await call(await connect(createFakePlaid({})), "get_overview");
    expect(body.connection).toBe("needs_fix");
    expect(String(body.hint)).toContain("fix_connection");
  });

  it("reports Plaid failures as plaid:<code> only", async () => {
    const plaid = createFakePlaid({
      transactionsRefresh: () => {
        throw new PlaidFailure({ errorCode: "PRODUCT_NOT_READY" });
      },
      accountsBalanceGet: () => ({ accounts: [] }),
      ...syncOk,
      transactionsSync: () => {
        throw new PlaidFailure({ errorCode: "RATE_LIMIT_EXCEEDED" });
      },
    });
    const { body } = await call(await connect(plaid), "sync_now");
    expect(body.sync).toBe("error");
    expect(body.error).toBe("plaid:RATE_LIMIT_EXCEEDED");
  });

  it("tags a transaction", async () => {
    const client = await connect(createFakePlaid({}));
    await call(client, "tag_transaction", { id: "t1", tag: "work" });
    const { body } = await call(client, "list_tags");
    expect(body.tags).toEqual([{ tag: "work", count: 1 }]);
  });

  it("start_link refuses when an item already exists", async () => {
    const { body } = await call(await connect(createFakePlaid({}), true), "start_link", {});
    expect(body.refused).toBe("item_exists");
  });
});

describe("connection_status with a brokerage linked", () => {
  it("lists the shared accounts and stored row counts, never balances", async () => {
    const { seedInvestmentsItem, BROKERAGE } = await import("../helpers/fixtures");
    const { holdings } = await import("@/db/schema");
    await seedInvestmentsItem(db);
    await db.insert(holdings).values({ accountId: BROKERAGE, securityId: "s", quantity: "1", institutionValue: "1", institutionPrice: "1", asOf: "2026-12-01" });
    const { body } = await call(await connect(createFakePlaid({})), "connection_status");
    expect(body.investments).toMatchObject({
      status: "ok",
      accounts: [
        { name: "Individual", mask: "3333", type: "investment", subtype: "brokerage" },
        { name: "Roth IRA", mask: "4444", type: "investment", subtype: "roth" },
      ],
      positions: 1,
      investment_transactions: 0,
    });
    expect(JSON.stringify(body.investments)).not.toMatch(/balance|access/i);
  });
});
