import { beforeEach, describe, expect, it } from "vitest";
import { accounts, holdings, investmentTransactions, securities } from "@/db/schema";
import type { Db } from "@/db/client";
import { getAllocation, getHoldings, investmentKind, searchInvestmentTransactions } from "@/lib/queries/investments";
import { getOverview } from "@/lib/queries/overview";
import { searchTransactions } from "@/lib/queries/search";
import { createTestDb } from "../helpers/db";
import { BROKERAGE, CARD, INV_ITEM_ID, ROTH, seedAccounts, seedInvestmentsItem, seedItem } from "../helpers/fixtures";

let db: Db;
beforeEach(async () => {
  db = await createTestDb();
  await seedInvestmentsItem(db);
  await db.insert(securities).values([
    { securityId: "vti", ticker: "VTI", name: "Vanguard Total Stock Market ETF", type: "etf" },
    { securityId: "aapl", ticker: "AAPL", name: "Apple Inc", type: "equity" },
    { securityId: "fxaix", ticker: "FXAIX", name: "Example 500 Index Fund", type: "mutual fund" },
    { securityId: "spaxx", ticker: "SPAXX", name: "Example Government Money Market", type: "mutual fund", isCashEquivalent: true },
    { securityId: "usd", ticker: null, name: "U S Dollar", type: "cash" },
  ]);
  const h = (accountId: string, securityId: string, quantity: string, price: string, value: string, costBasis: string | null) => ({ accountId, securityId, quantity, institutionPrice: price, institutionValue: value, costBasis, asOf: "2026-12-04", currency: "USD" });
  await db.insert(holdings).values([
    h(BROKERAGE, "vti", "10", "300", "3000.00", "2400.00"),
    h(ROTH, "vti", "5", "300", "1500.00", "1600.00"),
    h(BROKERAGE, "aapl", "8", "250", "2000.00", null),
    h(ROTH, "fxaix", "10", "200", "2000.00", "1000.00"),
    h(BROKERAGE, "spaxx", "1000", "1", "1000.00", "1000.00"),
    h(ROTH, "usd", "500", "1", "500.00", null),
  ]);
  const t = (id: string, date: string, securityId: string | null, type: string, subtype: string, amount: string, fees: string | null = "0.00", accountId = BROKERAGE) => ({ investmentTransactionId: id, accountId, securityId, date, name: id, type, subtype, quantity: "1", price: "1", amount, fees });
  await db.insert(investmentTransactions).values([
    t("buy-vti", "2026-11-03", "vti", "buy", "buy", "600.00", "1.50"),
    t("drip-vti", "2026-09-28", "vti", "buy", "dividend reinvestment", "12.00"),
    t("sell-aapl", "2026-10-15", "aapl", "sell", "sell", "-500.00", "0.02"),
    t("div-vti", "2026-09-28", "vti", "cash", "dividend", "-12.00"),
    t("qdiv-aapl", "2026-08-14", "aapl", "fee", "qualified dividend", "-4.00"),
    t("fee", "2026-07-01", null, "fee", "management fee", "25.00", null, ROTH),
    t("deposit", "2026-06-01", null, "cash", "deposit", "-1000.00"),
    t("old-buy", "2025-01-10", "fxaix", "buy", "buy", "1000.00", "0.00", ROTH),
  ]);
});

describe("getHoldings", () => {
  it("joins positions with securities and computes value, gain and gain %", async () => {
    const { positions, totals } = await getHoldings(db);
    expect(positions.map((p) => p.ticker)).toEqual(["VTI", "AAPL", "FXAIX", "VTI", "SPAXX", null]);
    expect(positions[0]).toMatchObject({ account: "Individual", accountMask: "3333", ticker: "VTI", type: "etf", quantity: 10, price: 300, value: 3000, costBasis: 2400, unrealizedGain: 600, unrealizedGainPct: 25, asOf: "2026-12-04" });
    expect(positions.find((p) => p.account === "Roth IRA" && p.ticker === "VTI")).toMatchObject({ unrealizedGain: -100, unrealizedGainPct: -6.25 });
    expect(totals).toEqual({ positions: 6, value: 10000, costBasis: 5000, unrealizedGain: 1500, unrealizedGainPct: 30, positionsWithoutCostBasis: 1 });
  });

  it("gives no gain when cost basis is missing or the position is cash", async () => {
    const { positions } = await getHoldings(db);
    expect(positions.find((p) => p.ticker === "AAPL")).toMatchObject({ costBasis: null, unrealizedGain: null, unrealizedGainPct: null });
    expect(positions.find((p) => p.ticker === "SPAXX")).toMatchObject({ type: "cash", isCash: true, unrealizedGain: null });
  });

  it("filters by ticker, case-insensitively", async () => {
    const { positions, totals } = await getHoldings(db, { ticker: "vti" });
    expect(positions).toHaveLength(2);
    expect(totals.value).toBe(4500);
  });

  it("is empty, not an error, with no positions", async () => {
    await db.delete(holdings);
    expect((await getHoldings(db)).totals).toMatchObject({ positions: 0, value: 0, unrealizedGainPct: null });
    expect(await getAllocation(db)).toMatchObject({ totalValue: 0, byType: [], topPositions: [], cash: { value: 0, percent: 0 } });
  });
});

describe("getAllocation", () => {
  it("totals by security type, with money-market funds counted as cash", async () => {
    const a = await getAllocation(db);
    expect(a.totalValue).toBe(10000);
    expect(a.byType).toEqual([
      { type: "etf", value: 4500, percent: 45, positions: 2 },
      { type: "equity", value: 2000, percent: 20, positions: 1 },
      { type: "mutual fund", value: 2000, percent: 20, positions: 1 },
      { type: "cash", value: 1500, percent: 15, positions: 2 },
    ]);
    expect(a.cash).toEqual({ value: 1500, percent: 15 });
    expect(a.byType.reduce((s, t) => s + t.percent, 0)).toBe(100);
  });

  it("combines one security across accounts in top positions and leaves cash out", async () => {
    const a = await getAllocation(db, { top: 2 });
    expect(a.topPositions).toEqual([
      { ticker: "VTI", name: "Vanguard Total Stock Market ETF", type: "etf", value: 4500, percent: 45 },
      { ticker: "AAPL", name: "Apple Inc", type: "equity", value: 2000, percent: 20 },
    ]);
  });
});

describe("investmentKind", () => {
  it("groups Plaid types and subtypes", () => {
    expect(investmentKind("buy", "dividend reinvestment")).toBe("buy");
    expect(investmentKind("sell", "sell")).toBe("sell");
    expect(investmentKind("cash", "dividend")).toBe("dividend");
    expect(investmentKind("fee", "non-qualified dividend")).toBe("dividend");
    expect(investmentKind("fee", "management fee")).toBe("fee");
    expect(investmentKind("fee", "margin expense")).toBe("fee");
    expect(investmentKind("fee", "interest")).toBe("other");
    expect(investmentKind("cash", "deposit")).toBe("other");
    expect(investmentKind("transfer", null)).toBe("other");
  });
});

describe("searchInvestmentTransactions", () => {
  const ids = async (f: Parameters<typeof searchInvestmentTransactions>[1]) => (await searchInvestmentTransactions(db, f)).items.map((t) => t.id);

  it("returns everything newest first with the ticker joined in", async () => {
    const res = await searchInvestmentTransactions(db, {});
    expect(res.total).toBe(8);
    expect(res.items[0]).toMatchObject({ id: "buy-vti", date: "2026-11-03", account: "Individual", ticker: "VTI", kind: "buy", type: "buy", subtype: "buy", quantity: 1, amount: 600, fees: 1.5 });
    expect(res.items.at(-1)?.id).toBe("old-buy");
  });

  it("filters by date range (inclusive)", async () => {
    expect(await ids({ from: "2026-09-28", to: "2026-10-15" })).toEqual(["sell-aapl", "drip-vti", "div-vti"]);
  });

  it("filters by ticker", async () => {
    expect(await ids({ ticker: "aapl" })).toEqual(["sell-aapl", "qdiv-aapl"]);
  });

  it("filters by type: buy, sell, dividend, fee", async () => {
    expect(await ids({ type: "buy" })).toEqual(["buy-vti", "drip-vti", "old-buy"]);
    expect(await ids({ type: "sell" })).toEqual(["sell-aapl"]);
    expect(await ids({ type: "dividend" })).toEqual(["div-vti", "qdiv-aapl"]);
    expect(await ids({ type: "fee" })).toEqual(["fee"]);
  });

  it("combines filters and totals every match", async () => {
    const res = await searchInvestmentTransactions(db, { ticker: "VTI", type: "buy", from: "2026-01-01" });
    expect(res.items.map((t) => t.id)).toEqual(["buy-vti", "drip-vti"]);
    expect(res.totals).toEqual({ amount: 612, fees: 1.5 });
  });

  it("paginates", async () => {
    const p1 = await searchInvestmentTransactions(db, { limit: 3 });
    expect(p1.items).toHaveLength(3);
    expect(p1.nextOffset).toBe(3);
    const p3 = await searchInvestmentTransactions(db, { limit: 3, offset: 6 });
    expect(p3.items).toHaveLength(2);
    expect(p3.nextOffset).toBeNull();
  });
});

describe("banking queries with a brokerage linked", () => {
  it("never treat a brokerage account as checking or the card", async () => {
    await seedItem(db);
    await seedAccounts(db);
    await db.insert(accounts).values({ plaidAccountId: "acc-brokerage-cash", itemId: INV_ITEM_ID, name: "Cash Management", mask: "9999", type: "depository", subtype: "cash management", currentBalance: "77.00" });
    const overview = await getOverview(db, new Date("2026-12-05T18:00:00Z"));
    expect(overview.checking?.name).toBe("Everyday Checking");
    expect((await searchTransactions(db, {})).total).toBe(0);
    expect(CARD).toBeTruthy();
  });
});
