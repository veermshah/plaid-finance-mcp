import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { createMcpHandler } from "@modelcontextprotocol/server";
import { beforeEach, describe, expect, it } from "vitest";
import type { Db } from "@/db/client";
import { createMcpServer, type ToolDeps } from "@/mcp/server";
import { createTestDb } from "../helpers/db";
import { createFakePlaid } from "../helpers/fakePlaid";
import { KEY, KEYS, seedAccounts, seedItem } from "../helpers/fixtures";

const syncOk = {
  transactionsSync: () => ({ added: [], modified: [], removed: [], next_cursor: "c", has_more: false, accounts: [] }),
  liabilitiesGet: () => ({ liabilities: { credit: [] } }),
  transactionsRecurringGet: () => ({ inflow_streams: [], outflow_streams: [] }),
};

let db: Db;
let deps: ToolDeps;
beforeEach(async () => {
  db = await createTestDb();
  await seedItem(db);
  await seedAccounts(db);
  deps = { db, plaid: createFakePlaid(syncOk), keys: KEYS, key: KEY, keyVersion: 1, publicBaseUrl: "https://x", linkEnabled: false, now: () => new Date() };
});

describe("MCP over HTTP", () => {
  it("does not advertise listChanged (so clients never hold a listen stream open on serverless)", () => {
    expect(createMcpServer(deps).server.getCapabilities().tools?.listChanged).toBe(false);
  });

  it("serves a full client session through the fetch handler and every response finishes", async () => {
    const handler = createMcpHandler(() => createMcpServer(deps));
    const open: Promise<unknown>[] = [];
    const fetchLike = async (url: string | URL, init?: RequestInit) => {
      const res = await handler.fetch(new Request(url, init));
      // Every body must reach EOF on its own: a body that never ends is a function stuck until maxDuration.
      const [a, b] = res.body ? res.body.tee() : [null, null];
      if (a) open.push(new Response(a).arrayBuffer());
      return new Response(b, { status: res.status, headers: res.headers });
    };
    const client = new Client({ name: "t", version: "1" });
    await client.connect(new StreamableHTTPClientTransport(new URL("http://local/api/mcp"), { fetch: fetchLike }));
    expect(client.getServerCapabilities()?.tools?.listChanged).toBe(false);
    expect((await client.listTools()).tools.length).toBeGreaterThan(0);
    const res = await client.callTool({ name: "get_overview", arguments: {} });
    expect(res.isError).toBeFalsy();
    await client.close();
    const finished = await Promise.race([Promise.all(open).then(() => true), new Promise((r) => setTimeout(() => r(false), 5000))]);
    expect(finished).toBe(true);
  });
});
