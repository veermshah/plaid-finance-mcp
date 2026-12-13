import { beforeEach, describe, expect, it } from "vitest";
import { accounts, creditCards, recurringStreams, tags, transactions } from "@/db/schema";
import type { Db } from "@/db/client";
import { getCardDetails } from "@/lib/queries/card";
import { getOverview } from "@/lib/queries/overview";
import { getRecurring } from "@/lib/queries/recurring";
import { searchTransactions } from "@/lib/queries/search";
import { spendingSummary } from "@/lib/queries/summary";
import { listTags, tagTransaction, untagTransaction } from "@/lib/queries/tags";
import { flagUnusual } from "@/lib/queries/unusual";
import { appTimeZone, monthRange, todayLocal } from "@/lib/time";
import { createTestDb } from "../helpers/db";
import { CARD, CHECKING, seedAccounts, seedItem } from "../helpers/fixtures";

type Row = typeof transactions.$inferInsert;
let i = 0;
const tx = (p: Partial<Row>): Row => ({
  plaidTransactionId: `t${++i}`,
  accountId: CARD,
  date: "2026-11-10",
  amount: "10.00",
  name: "Thing",
  merchantName: "Thing",
  pending: false,
  pfcPrimary: "GENERAL_MERCHANDISE",
  pfcDetailed: "GENERAL_MERCHANDISE_OTHER",
  ...p,
});

let db: Db;
beforeEach(async () => {
  db = await createTestDb();
  await seedItem(db);
  await seedAccounts(db);
});

describe("time", () => {
  it("monthRange covers the whole local month", () => {
    expect(monthRange("2026-11-30")).toEqual({ start: "2026-11-01", end: "2026-11-30" });
    expect(monthRange("2024-02-10")).toEqual({ start: "2024-02-01", end: "2024-02-29" });
  });

  it("todayLocal uses the configured time zone, not UTC", () => {
    // 2026-12-01 03:30 UTC is still Nov 30 in America/Chicago.
    expect(todayLocal(new Date("2026-12-01T03:30:00Z"), "America/Chicago")).toBe("2026-11-30");
    expect(todayLocal(new Date("2026-12-01T03:30:00Z"), "UTC")).toBe("2026-12-01");
  });

  it("appTimeZone falls back to UTC when unset or invalid", () => {
    expect(appTimeZone(undefined)).toBe("UTC");
    expect(appTimeZone("")).toBe("UTC");
    expect(appTimeZone("Not/AZone")).toBe("UTC");
    expect(appTimeZone("Europe/Berlin")).toBe("Europe/Berlin");
  });
});

describe("spendingSummary", () => {
  beforeEach(async () => {
    await db.insert(transactions).values([
      tx({ plaidTransactionId: "coffee", amount: "5.00", pfcPrimary: "FOOD_AND_DRINK", merchantName: "Starbucks", date: "2026-11-30" }),
      tx({ plaidTransactionId: "dinner", amount: "45.00", pfcPrimary: "FOOD_AND_DRINK", merchantName: "Chipotle" }),
      tx({ plaidTransactionId: "refund", amount: "-15.00", pfcPrimary: "FOOD_AND_DRINK", merchantName: "Chipotle" }),
      tx({ plaidTransactionId: "pay-chk", accountId: CHECKING, amount: "500.00", pfcPrimary: "LOAN_PAYMENTS", pfcDetailed: "LOAN_PAYMENTS_CREDIT_CARD_PAYMENT", merchantName: null, name: "Payment to credit card" }),
      tx({ plaidTransactionId: "pay-card", amount: "-500.00", pfcPrimary: "LOAN_PAYMENTS", pfcDetailed: "LOAN_PAYMENTS_CREDIT_CARD_PAYMENT", merchantName: null, name: "Payment thank you" }),
      tx({ plaidTransactionId: "payroll", accountId: CHECKING, amount: "-2000.00", pfcPrimary: "INCOME", pfcDetailed: "INCOME_WAGES", merchantName: null, name: "Example Corp payroll" }),
      tx({ plaidTransactionId: "excluded", amount: "300.00", pfcPrimary: "TRAVEL", merchantName: "Delta" }),
      tx({ plaidTransactionId: "removed", amount: "999.00", pfcPrimary: "TRAVEL", removedAt: new Date() }),
      tx({ plaidTransactionId: "pend", amount: "20.00", pfcPrimary: "SHOPPING", pending: true }),
      tx({ plaidTransactionId: "posted", amount: "20.00", pfcPrimary: "SHOPPING", pendingTransactionId: "pend" }),
      tx({ plaidTransactionId: "dec", amount: "70.00", pfcPrimary: "FOOD_AND_DRINK", date: "2026-12-01" }),
    ]);
    await db.insert(tags).values({ plaidTransactionId: "excluded", tag: "exclude" });
  });

  it("excludes card payments on both sides, tagged, removed and superseded pending rows", async () => {
    const s = await spendingSummary(db, { from: "2026-11-01", to: "2026-11-30", groupBy: "category" });
    const byCat = Object.fromEntries(s.spending.map((g) => [g.key, g.total]));
    expect(byCat).toEqual({ FOOD_AND_DRINK: 35, SHOPPING: 20 });
    expect(s.totalSpending).toBe(55);
  });

  it("reports income separately", async () => {
    const s = await spendingSummary(db, { from: "2026-11-01", to: "2026-11-30", groupBy: "category" });
    expect(s.income).toBe(2000);
  });

  it("keeps a last-day-of-month charge in that month", async () => {
    const s = await spendingSummary(db, { from: "2026-11-30", to: "2026-11-30", groupBy: "merchant" });
    expect(s.spending).toEqual([{ key: "Starbucks", total: 5, count: 1 }]);
  });

  it("compares to a prior period", async () => {
    const s = await spendingSummary(db, { from: "2026-12-01", to: "2026-12-31", groupBy: "category", compareTo: { from: "2026-11-01", to: "2026-11-30" } });
    expect(s.totalSpending).toBe(70);
    expect(s.comparison?.totalSpending).toBe(55);
  });

  it("groups by month", async () => {
    const s = await spendingSummary(db, { from: "2026-11-01", to: "2026-12-31", groupBy: "month" });
    expect(s.spending).toEqual([
      { key: "2026-11", total: 55, count: 4 },
      { key: "2026-12", total: 70, count: 1 },
    ]);
  });
});

describe("searchTransactions", () => {
  it("filters by text, account and direction, adds direction and tags, caps limit at 200", async () => {
    await db.insert(transactions).values([
      tx({ plaidTransactionId: "a", name: "ZELLE FROM ALEX EXAMPLE", merchantName: null, accountId: CHECKING, amount: "-120.00" }),
      tx({ plaidTransactionId: "b", name: "Uber", merchantName: "Uber", amount: "18.00" }),
    ]);
    await db.insert(tags).values({ plaidTransactionId: "a", tag: "reimbursable" });
    const r = await searchTransactions(db, { text: "alex", limit: 1000 });
    expect(r.items).toHaveLength(1);
    expect(r.items[0]).toMatchObject({ id: "a", account: "checking", direction: "in", amount: -120, tags: ["reimbursable"] });
    expect((await searchTransactions(db, { account: "card", direction: "out" })).items.map((t) => t.id)).toEqual(["b"]);
    expect((await searchTransactions(db, { tag: "reimbursable" })).items.map((t) => t.id)).toEqual(["a"]);
    expect(r.limit).toBe(200);
  });

  it("paginates newest first", async () => {
    await db.insert(transactions).values([tx({ plaidTransactionId: "old", date: "2026-10-01" }), tx({ plaidTransactionId: "new", date: "2026-11-20" })]);
    const p1 = await searchTransactions(db, { limit: 1 });
    expect(p1.items.map((t) => t.id)).toEqual(["new"]);
    expect(p1.nextOffset).toBe(1);
    const p2 = await searchTransactions(db, { limit: 1, offset: 1 });
    expect(p2.items.map((t) => t.id)).toEqual(["old"]);
    expect(p2.nextOffset).toBeNull();
  });
});

describe("flagUnusual", () => {
  it("flags duplicates, new big merchants, unusually large charges and price increases", async () => {
    await db.insert(transactions).values([
      tx({ plaidTransactionId: "d1", merchantName: "Netflix", amount: "15.49", date: "2026-11-10" }),
      tx({ plaidTransactionId: "d2", merchantName: "Netflix", amount: "15.49", date: "2026-11-12" }),
      tx({ plaidTransactionId: "n1", merchantName: "Best Buy", amount: "450.00", date: "2026-11-15" }),
      tx({ plaidTransactionId: "h1", merchantName: "Kroger", amount: "40.00", date: "2026-08-01" }),
      tx({ plaidTransactionId: "h2", merchantName: "Kroger", amount: "45.00", date: "2026-09-01" }),
      tx({ plaidTransactionId: "h3", merchantName: "Kroger", amount: "50.00", date: "2026-10-01" }),
      tx({ plaidTransactionId: "big", merchantName: "Kroger", amount: "400.00", date: "2026-11-18" }),
      tx({ plaidTransactionId: "ok", merchantName: "Kroger", amount: "48.00", date: "2026-11-19" }),
      tx({ plaidTransactionId: "spot", merchantName: "Spotify", amount: "12.99", date: "2026-11-05" }),
    ]);
    await db.insert(recurringStreams).values({ streamId: "s1", accountId: CARD, direction: "outflow", merchant: "Spotify", averageAmount: "11.00", lastAmount: "12.99", lastDate: "2026-11-05", isActive: true });
    const flags = await flagUnusual(db, { from: "2026-11-01", to: "2026-11-30" });
    const by = Object.fromEntries(flags.map((f) => [f.transaction.id, f.reasons]));
    expect(by.d2).toContain("possible_duplicate");
    expect(by.n1).toContain("new_merchant");
    expect(by.big).toContain("unusually_large");
    expect(by.spot).toContain("price_increase");
    expect(by.ok).toBeUndefined();
  });
});

describe("overview, card, recurring, tags", () => {
  it("summarises balances, card statement and month-to-date spend", async () => {
    await db.update(accounts).set({ currentBalance: "1500.25", availableBalance: "1400.00" }).where((await import("drizzle-orm")).eq(accounts.plaidAccountId, CHECKING));
    await db.update(accounts).set({ currentBalance: "320.50", availableBalance: "9679.50", creditLimit: "10000.00" }).where((await import("drizzle-orm")).eq(accounts.plaidAccountId, CARD));
    await db.insert(creditCards).values({ accountId: CARD, lastStatementBalance: "280.00", nextPaymentDueDate: "2026-11-28", minimumPayment: "35.00" });
    await db.insert(transactions).values([
      tx({ amount: "30.00", date: "2026-11-05" }),
      tx({ amount: "50.00", date: "2026-10-04" }),
      tx({ amount: "999.00", date: "2026-10-28" }),
      tx({ amount: "7.00", date: "2026-11-22", pending: true }),
    ]);
    const o = await getOverview(db, new Date("2026-11-24T18:00:00Z"));
    expect(o.checking).toMatchObject({ current: 1500.25, available: 1400 });
    expect(o.card).toMatchObject({ current: 320.5, availableCredit: 9679.5, statementBalance: 280, dueDate: "2026-11-28" });
    expect(o.monthToDate).toEqual({ from: "2026-11-01", to: "2026-11-24", spending: 37, sameDayLastMonth: 50 });
    expect(o.pending.map((p) => p.amount)).toEqual([7]);
  });

  it("returns card details and recurring streams", async () => {
    await db.insert(creditCards).values({ accountId: CARD, lastStatementBalance: "280.00", nextPaymentDueDate: "2026-11-28", aprs: [{ apr_percentage: 21.49 }] });
    await db.insert(recurringStreams).values({ streamId: "s1", accountId: CARD, direction: "outflow", merchant: "Spotify", frequency: "MONTHLY", averageAmount: "11.99", lastAmount: "12.99", isActive: true });
    expect(await getCardDetails(db)).toMatchObject({ statementBalance: 280, dueDate: "2026-11-28" });
    const r = await getRecurring(db);
    expect(r[0]).toMatchObject({ merchant: "Spotify", account: "card", averageAmount: 11.99, lastAmount: 12.99, frequency: "MONTHLY" });
  });

  it("tags and untags, lowercasing tags", async () => {
    await db.insert(transactions).values(tx({ plaidTransactionId: "x" }));
    await tagTransaction(db, "x", "Work Trip", "NYC");
    await tagTransaction(db, "x", "work trip", "NYC 2");
    expect(await listTags(db)).toEqual([{ tag: "work trip", count: 1 }]);
    await untagTransaction(db, "x", "WORK TRIP");
    expect(await listTags(db)).toEqual([]);
  });

  it("refuses to tag an unknown transaction", async () => {
    await expect(tagTransaction(db, "missing", "x")).rejects.toThrow(/unknown transaction/);
  });
});
