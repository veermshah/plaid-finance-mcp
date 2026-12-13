import { describe, expect, it } from "vitest";
import { createTestDb } from "../helpers/db";
import { accounts, items, tags, transactions } from "@/db/schema";

describe("schema", () => {
  it("round-trips an item, an account and transactions", async () => {
    const db = await createTestDb();
    await db.insert(items).values({ id: "item-1", plaidItemId: "item-1", institutionName: "Bank", accessTokenEnc: "v1:x", keyVersion: 1 });
    await db.insert(accounts).values({ plaidAccountId: "acc-1", itemId: "item-1", name: "Checking", mask: "1234", type: "depository", subtype: "checking" });
    await db.insert(transactions).values([
      { plaidTransactionId: "t1", accountId: "acc-1", date: "2026-11-01", amount: "12.34", name: "Coffee", pending: false },
      { plaidTransactionId: "t2", accountId: "acc-1", date: "2026-11-02", amount: "-1000.00", name: "Payroll", pending: false },
    ]);
    const rows = await db.select().from(transactions);
    expect(rows.map((r) => r.amount).sort()).toEqual(["-1000.00", "12.34"]);
  });

  it("rejects a duplicate tag on the same transaction", async () => {
    const db = await createTestDb();
    await db.insert(tags).values({ plaidTransactionId: "t1", tag: "work" });
    await expect(db.insert(tags).values({ plaidTransactionId: "t1", tag: "work" })).rejects.toThrow();
  });
});
