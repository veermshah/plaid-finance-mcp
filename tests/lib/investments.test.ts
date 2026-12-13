import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import { accounts, holdings, investmentTransactions, items, securities, transactions } from "@/db/schema";
import type { Db } from "@/db/client";
import { holdingRow, investmentTransactionRow, securityRow, transactionWindow } from "@/lib/investments";
import { completeLinkSession, currentItem, fixConnection, startLink } from "@/lib/link";
import { PlaidFailure } from "@/lib/plaid";
import { syncItem } from "@/lib/sync";
import { handlePlaidWebhook } from "@/lib/webhook";
import { cronResponse } from "@/lib/cron";
import { createTestDb } from "../helpers/db";
import { createFakePlaid } from "../helpers/fakePlaid";
import { BROKERAGE, INV_ITEM_ID, ITEM_ID, KEY, KEYS, ROTH, seedAccounts, seedInvestmentsItem, seedItem } from "../helpers/fixtures";

const NOW = new Date("2026-12-05T18:00:00Z");
const OLD = new Date("2026-06-01T00:00:00Z");
const linkCfg = { publicBaseUrl: "https://x", key: KEY, keyVersion: 1 };

const plaidAccounts = [
  { account_id: BROKERAGE, name: "Individual", official_name: null, mask: "3333", type: "investment", subtype: "brokerage", balances: { current: 5200, available: null, limit: null, iso_currency_code: "USD" } },
  { account_id: ROTH, name: "Roth IRA", official_name: null, mask: "4444", type: "investment", subtype: "roth", balances: { current: 3000, available: null, limit: null, iso_currency_code: "USD" } },
];
const VTI = { security_id: "sec-vti", ticker_symbol: "VTI", name: "Vanguard Total Stock Market ETF", type: "etf", is_cash_equivalent: false, close_price: 300.123456, close_price_as_of: "2026-12-04", iso_currency_code: "USD" };
const SPAXX = { security_id: "sec-cash", ticker_symbol: "SPAXX", name: "Example Government Money Market", type: "mutual fund", is_cash_equivalent: true, close_price: 1, close_price_as_of: null, iso_currency_code: "USD" };
const AAPL = { security_id: "sec-aapl", ticker_symbol: "AAPL", name: "Apple Inc", type: "equity", is_cash_equivalent: false, close_price: 250, close_price_as_of: "2026-12-04", iso_currency_code: "USD" };
const hold = (account_id: string, security_id: string, p: Record<string, unknown> = {}) => ({
  account_id, security_id, quantity: 10, cost_basis: 2500, institution_value: 3001.23, institution_price: 300.123, institution_price_as_of: "2026-12-04", iso_currency_code: "USD", ...p,
});
let n = 0;
const itx = (p: Record<string, unknown> = {}) => {
  n += 1;
  return { investment_transaction_id: `itx-${n}`, account_id: BROKERAGE, security_id: "sec-vti", date: "2026-11-10", name: "BUY VTI", type: "buy", subtype: "buy", quantity: 2, price: 295.5, amount: 591, fees: 0, iso_currency_code: "USD", ...p };
};
const holdingsOk = (list: ReturnType<typeof hold>[] = [hold(BROKERAGE, "sec-vti")], secs: Array<Record<string, unknown>> = [VTI]) => () => ({ accounts: plaidAccounts, holdings: list, securities: secs });
const txOk = (list: ReturnType<typeof itx>[] = []) => () => ({ investment_transactions: list, securities: [], total_investment_transactions: list.length });

let db: Db;
beforeEach(async () => {
  db = await createTestDb();
});

describe("row mapping", () => {
  it("maps a security, including cash equivalents and missing fields", () => {
    expect(securityRow(SPAXX)).toMatchObject({ securityId: "sec-cash", ticker: "SPAXX", type: "mutual fund", isCashEquivalent: true, closePrice: "1.000000", closePriceAsOf: null });
    expect(securityRow({ security_id: "s" })).toMatchObject({ ticker: null, name: null, type: null, isCashEquivalent: false, closePrice: null });
  });

  it("maps a holding with fractional shares and falls back to today when the price has no date", () => {
    const row = holdingRow(hold(BROKERAGE, "sec-vti", { quantity: 1.23456789, cost_basis: null, institution_price_as_of: null }), "2026-12-05");
    expect(row).toMatchObject({ accountId: BROKERAGE, securityId: "sec-vti", quantity: "1.2345678900", costBasis: null, institutionValue: "3001.23", institutionPrice: "300.123000", asOf: "2026-12-05" });
    expect(holdingRow(hold(BROKERAGE, "sec-vti"), "2026-12-05").asOf).toBe("2026-12-04");
  });

  it("maps an investment transaction and keeps Plaid's sign", () => {
    const row = investmentTransactionRow(itx({ investment_transaction_id: "d1", type: "cash", subtype: "dividend", security_id: null, quantity: 0, price: 0, amount: -12.345, fees: null }));
    expect(row).toMatchObject({ investmentTransactionId: "d1", securityId: null, type: "cash", subtype: "dividend", quantity: "0.0000000000", price: "0.000000", amount: "-12.35", fees: null });
  });
});

describe("transactionWindow", () => {
  it("asks for 24 months on the first sync", () => {
    expect(transactionWindow({ investmentsSyncedThrough: null, createdAt: OLD }, NOW)).toEqual({ start: "2024-12-05", end: "2026-12-05", full: true });
  });
  it("asks for a 30-day overlap afterwards", () => {
    expect(transactionWindow({ investmentsSyncedThrough: "2026-12-01", createdAt: OLD }, NOW)).toEqual({ start: "2026-11-01", end: "2026-12-05", full: false });
  });
  it("keeps asking for everything while the Item is under 48 hours old", () => {
    expect(transactionWindow({ investmentsSyncedThrough: "2026-12-04", createdAt: new Date("2026-12-04T20:00:00Z") }, NOW).full).toBe(true);
  });
});

describe("syncItem for an investments Item", () => {
  beforeEach(async () => {
    await seedInvestmentsItem(db, { createdAt: OLD });
  });

  it("stores securities, holdings, balances and paginated transactions, and never calls the banking endpoints", async () => {
    const all = Array.from({ length: 3 }, () => itx());
    const plaid = createFakePlaid({
      investmentsHoldingsGet: holdingsOk([hold(BROKERAGE, "sec-vti"), hold(ROTH, "sec-vti", { quantity: 5 }), hold(BROKERAGE, "sec-cash", { quantity: 200, institution_value: 200, institution_price: 1, cost_basis: null })], [VTI, SPAXX]),
      investmentsTransactionsGet: (req) => {
        const offset = (req as { options: { offset: number } }).options.offset;
        return { investment_transactions: all.slice(offset, offset + 2), securities: [AAPL], total_investment_transactions: 3 };
      },
    });
    const res = await syncItem({ db, plaid, keys: KEYS }, INV_ITEM_ID);
    expect(res.status).toBe("synced");
    expect(plaid.calls.map((c) => c.method)).toEqual(["investmentsHoldingsGet", "investmentsTransactionsGet", "investmentsTransactionsGet"]);
    expect((plaid.calls[2]?.req as { options: unknown }).options).toEqual({ count: 500, offset: 2 });
    expect(await db.select().from(holdings)).toHaveLength(3);
    expect((await db.select().from(securities)).map((s) => s.ticker).sort()).toEqual(["AAPL", "SPAXX", "VTI"]);
    expect(await db.select().from(investmentTransactions)).toHaveLength(3);
    expect((await db.select().from(accounts).where(eq(accounts.plaidAccountId, BROKERAGE)))[0]?.currentBalance).toBe("5200.00");
    const [item] = await db.select().from(items);
    expect(item?.investmentsSyncedThrough).not.toBeNull();
    expect(item?.historicalReady).toBe(true);
    expect(item?.lastSyncedAt).not.toBeNull();
    expect(item?.syncLockUntil).toBeNull();
  });

  it("updates a changed position and removes one that is no longer returned", async () => {
    const deps = { db, keys: KEYS };
    await syncItem({ ...deps, plaid: createFakePlaid({ investmentsHoldingsGet: holdingsOk([hold(BROKERAGE, "sec-vti"), hold(BROKERAGE, "sec-aapl")], [VTI, AAPL]), investmentsTransactionsGet: txOk() }) }, INV_ITEM_ID);
    await syncItem({ ...deps, plaid: createFakePlaid({ investmentsHoldingsGet: holdingsOk([hold(BROKERAGE, "sec-vti", { quantity: 12, institution_value: 3601.48 })], [VTI]), investmentsTransactionsGet: txOk() }) }, INV_ITEM_ID);
    const rows = await db.select().from(holdings);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ securityId: "sec-vti", quantity: "12.0000000000", institutionValue: "3601.48" });
  });

  it("only removes positions on its own accounts", async () => {
    await db.insert(holdings).values({ accountId: "someone-else", securityId: "sec-vti", quantity: "1", institutionValue: "1", institutionPrice: "1", asOf: "2026-12-01" });
    await syncItem({ db, keys: KEYS, plaid: createFakePlaid({ investmentsHoldingsGet: holdingsOk([], []), investmentsTransactionsGet: txOk() }) }, INV_ITEM_ID);
    expect((await db.select().from(holdings)).map((h) => h.accountId)).toEqual(["someone-else"]);
  });

  it("requests 24 months first, then only the overlap, and upserts corrected rows without duplicates", async () => {
    const t = itx({ investment_transaction_id: "same" });
    const first = createFakePlaid({ investmentsHoldingsGet: holdingsOk(), investmentsTransactionsGet: txOk([t]) });
    await syncItem({ db, plaid: first, keys: KEYS }, INV_ITEM_ID);
    const r1 = first.calls[1]?.req as { start_date: string; end_date: string };
    expect(Date.parse(r1.end_date) - Date.parse(r1.start_date)).toBeGreaterThan(725 * 86_400_000);
    const second = createFakePlaid({ investmentsHoldingsGet: holdingsOk(), investmentsTransactionsGet: txOk([{ ...t, amount: 600 }]) });
    await syncItem({ db, plaid: second, keys: KEYS }, INV_ITEM_ID);
    const r2 = second.calls[1]?.req as { start_date: string; end_date: string };
    expect(Math.round((Date.parse(r2.end_date) - Date.parse(r2.start_date)) / 86_400_000)).toBe(30);
    const rows = await db.select().from(investmentTransactions);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.amount).toBe("600.00");
  });

  it("keeps holdings and stays unsynced-through when history is not ready yet", async () => {
    const plaid = createFakePlaid({
      investmentsHoldingsGet: holdingsOk(),
      investmentsTransactionsGet: () => {
        throw new PlaidFailure({ errorCode: "PRODUCT_NOT_READY" });
      },
    });
    expect((await syncItem({ db, plaid, keys: KEYS }, INV_ITEM_ID)).status).toBe("synced");
    expect(await db.select().from(holdings)).toHaveLength(1);
    const [item] = await db.select().from(items);
    expect(item?.investmentsSyncedThrough).toBeNull();
    expect(item?.historicalReady).toBe(false);
  });

  it("does not advance the marker when a later page fails", async () => {
    let call = 0;
    const plaid = createFakePlaid({
      investmentsHoldingsGet: holdingsOk(),
      investmentsTransactionsGet: () => {
        call += 1;
        if (call === 1) return { investment_transactions: [itx()], securities: [], total_investment_transactions: 2 };
        throw new PlaidFailure({ errorCode: "INTERNAL_SERVER_ERROR" });
      },
    });
    expect(await syncItem({ db, plaid, keys: KEYS }, INV_ITEM_ID)).toEqual({ status: "error", errorCode: "INTERNAL_SERVER_ERROR" });
    expect(await db.select().from(investmentTransactions)).toHaveLength(1);
    expect((await db.select().from(items))[0]?.investmentsSyncedThrough).toBeNull();
  });

  it("marks the Item login_required and keeps existing positions", async () => {
    await db.insert(holdings).values({ accountId: BROKERAGE, securityId: "sec-vti", quantity: "1", institutionValue: "1", institutionPrice: "1", asOf: "2026-12-01" });
    const plaid = createFakePlaid({
      investmentsHoldingsGet: () => {
        throw new PlaidFailure({ errorCode: "ITEM_LOGIN_REQUIRED" });
      },
    });
    expect((await syncItem({ db, plaid, keys: KEYS }, INV_ITEM_ID)).errorCode).toBe("ITEM_LOGIN_REQUIRED");
    expect((await db.select().from(items))[0]?.status).toBe("login_required");
    expect(await db.select().from(holdings)).toHaveLength(1);
  });
});

describe("linking a brokerage next to the bank", () => {
  beforeEach(async () => {
    await seedItem(db);
    await seedAccounts(db);
  });

  it("creates an investments-only Hosted Link token even though the bank is linked", async () => {
    const plaid = createFakePlaid({ linkTokenCreate: () => ({ link_token: "lt-f", hosted_link_url: "https://secure.plaid.com/hl/f" }) });
    const res = await startLink({ db, plaid, keys: KEYS, ...linkCfg }, { kind: "investments" });
    expect(res).toEqual({ url: "https://secure.plaid.com/hl/f", expiresInMinutes: 30 });
    const req = plaid.calls[0]?.req as Record<string, unknown>;
    expect(req.products).toEqual(["investments"]);
    expect(req).not.toHaveProperty("transactions");
    expect(req).not.toHaveProperty("required_if_supported_products");
    expect(req).not.toHaveProperty("access_token");
    expect(req.hosted_link).toEqual({});
  });

  it("refuses a second investments Item unless confirmed", async () => {
    await seedInvestmentsItem(db);
    const plaid = createFakePlaid({});
    expect(await startLink({ db, plaid, keys: KEYS, ...linkCfg }, { kind: "investments" })).toEqual({ refused: "item_exists" });
    expect(plaid.calls).toHaveLength(0);
  });

  it("stores the brokerage Item as investments, runs the investments sync, and leaves the bank as the banking Item", async () => {
    const plaid = createFakePlaid({
      linkTokenCreate: () => ({ link_token: "lt-f", hosted_link_url: "u" }),
      itemPublicTokenExchange: () => ({ access_token: "access-investments", item_id: INV_ITEM_ID }),
      investmentsHoldingsGet: holdingsOk(),
      investmentsTransactionsGet: txOk([itx()]),
    });
    const deps = { db, plaid, keys: KEYS, ...linkCfg };
    await startLink(deps, { kind: "investments" });
    await completeLinkSession(deps, "lt-f", "public-1");
    const inv = await currentItem(deps, "investments");
    expect(inv).toMatchObject({ id: INV_ITEM_ID, kind: "investments", institutionName: "Brokerage" });
    expect(inv?.accessTokenEnc).not.toContain("access-investments");
    expect((await currentItem(deps))?.id).toBe(ITEM_ID);
    expect(await db.select().from(holdings)).toHaveLength(1);
    expect(await db.select().from(transactions)).toHaveLength(0);
    expect(plaid.calls.map((c) => c.method)).not.toContain("transactionsSync");
  });

  it("repairs the investments Item in update mode without touching the bank", async () => {
    await seedInvestmentsItem(db);
    const plaid = createFakePlaid({ linkTokenCreate: () => ({ link_token: "lt-u", hosted_link_url: "u" }) });
    await fixConnection({ db, plaid, keys: KEYS, ...linkCfg }, "investments");
    expect((plaid.calls[0]?.req as { access_token: string }).access_token).toBe("access-sandbox-inv");
  });
});

describe("webhooks and cron", () => {
  beforeEach(async () => {
    await seedInvestmentsItem(db, { createdAt: OLD, investmentsSyncedThrough: "2026-12-01" });
  });

  it("syncs on HOLDINGS and INVESTMENTS_TRANSACTIONS updates", async () => {
    for (const [webhook_type, webhook_code] of [["HOLDINGS", "DEFAULT_UPDATE"], ["INVESTMENTS_TRANSACTIONS", "DEFAULT_UPDATE"]]) {
      const plaid = createFakePlaid({ investmentsHoldingsGet: holdingsOk(), investmentsTransactionsGet: txOk() });
      await handlePlaidWebhook({ db, plaid, keys: KEYS, ...linkCfg }, { webhook_type, webhook_code, item_id: INV_ITEM_ID });
      expect(plaid.calls.map((c) => c.method)).toEqual(["investmentsHoldingsGet", "investmentsTransactionsGet"]);
    }
  });

  it("re-pulls the full 24 months when Plaid says history is complete", async () => {
    const plaid = createFakePlaid({ investmentsHoldingsGet: holdingsOk(), investmentsTransactionsGet: txOk() });
    await handlePlaidWebhook({ db, plaid, keys: KEYS, ...linkCfg }, { webhook_type: "INVESTMENTS_TRANSACTIONS", webhook_code: "HISTORICAL_UPDATE", item_id: INV_ITEM_ID });
    const req = plaid.calls[1]?.req as { start_date: string; end_date: string };
    expect(Date.parse(req.end_date) - Date.parse(req.start_date)).toBeGreaterThan(725 * 86_400_000);
  });

  it("ignores investment webhooks for an unknown Item", async () => {
    const plaid = createFakePlaid({});
    await handlePlaidWebhook({ db, plaid, keys: KEYS, ...linkCfg }, { webhook_type: "HOLDINGS", webhook_code: "DEFAULT_UPDATE", item_id: "nope" });
    expect(plaid.calls).toHaveLength(0);
  });

  it("the daily cron syncs both Items, each with its own endpoints", async () => {
    await seedItem(db);
    const plaid = createFakePlaid({
      transactionsSync: () => ({ added: [], modified: [], removed: [], next_cursor: "c", has_more: false, accounts: [] }),
      liabilitiesGet: () => ({ liabilities: { credit: [] } }),
      transactionsRecurringGet: () => ({ inflow_streams: [], outflow_streams: [] }),
      investmentsHoldingsGet: holdingsOk(),
      investmentsTransactionsGet: txOk(),
    });
    const res = await cronResponse({ db, plaid, keys: KEYS }, "s".repeat(20), new Request("https://x/api/cron/sync", { headers: { authorization: `Bearer ${"s".repeat(20)}` } }));
    expect(await res.json()).toEqual({ synced: 2 });
    expect(plaid.calls.map((c) => c.method).sort()).toEqual(["investmentsHoldingsGet", "investmentsTransactionsGet", "liabilitiesGet", "transactionsRecurringGet", "transactionsSync"]);
  });
});
