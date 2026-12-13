import { describe, expect, it } from "vitest";
import { cronResponse } from "@/lib/cron";
import { createTestDb } from "./helpers/db";
import { createFakePlaid } from "./helpers/fakePlaid";
import { KEYS, seedItem } from "./helpers/fixtures";

const SECRET = "c".repeat(24);
const syncOk = {
  transactionsSync: () => ({ added: [], modified: [], removed: [], next_cursor: "c", has_more: false, accounts: [] }),
  liabilitiesGet: () => ({ liabilities: { credit: [] } }),
  transactionsRecurringGet: () => ({ inflow_streams: [], outflow_streams: [] }),
};

describe("cron sync", () => {
  it("rejects requests without the cron secret", async () => {
    const db = await createTestDb();
    const plaid = createFakePlaid({});
    for (const auth of [undefined, "Bearer wrong", `Basic ${SECRET}`]) {
      const req = new Request("https://x/api/cron/sync", { headers: auth ? { authorization: auth } : {} });
      expect((await cronResponse({ db, plaid, keys: KEYS }, SECRET, req)).status).toBe(401);
    }
    expect(plaid.calls).toHaveLength(0);
  });

  it("syncs every item with the right secret", async () => {
    const db = await createTestDb();
    await seedItem(db);
    const plaid = createFakePlaid(syncOk);
    const req = new Request("https://x/api/cron/sync", { headers: { authorization: `Bearer ${SECRET}` } });
    const res = await cronResponse({ db, plaid, keys: KEYS }, SECRET, req);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ synced: 1 });
  });
});
