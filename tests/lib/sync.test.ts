import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import { accounts, creditCards, items, recurringStreams, tags, transactions } from "@/db/schema";
import type { Db } from "@/db/client";
import { PlaidFailure } from "@/lib/plaid";
import { isStale, syncItem } from "@/lib/sync";
import { createTestDb } from "../helpers/db";
import { createFakePlaid } from "../helpers/fakePlaid";
import { CARD, CHECKING, ITEM_ID, KEYS, ptx, seedAccounts, seedItem } from "../helpers/fixtures";

const plaidAccounts = [
  { account_id: CHECKING, name: "Everyday Checking", official_name: null, mask: "1111", type: "depository", subtype: "checking", balances: { current: 1500.25, available: 1400, limit: null, iso_currency_code: "USD" } },
  { account_id: CARD, name: "Rewards Card", official_name: null, mask: "2222", type: "credit", subtype: "credit card", balances: { current: 320.5, available: 9679.5, limit: 10000, iso_currency_code: "USD" } },
];

const extras = {
  liabilitiesGet: () => ({
    liabilities: {
      credit: [
        { account_id: CARD, last_statement_balance: 280, last_statement_issue_date: "2026-11-01", minimum_payment_amount: 35, next_payment_due_date: "2026-11-28", last_payment_amount: 500, last_payment_date: "2026-10-27", aprs: [{ apr_percentage: 21.49, apr_type: "purchase_apr" }] },
      ],
    },
  }),
  transactionsRecurringGet: () => ({
    inflow_streams: [],
    outflow_streams: [
      { stream_id: "s1", account_id: CARD, description: "SPOTIFY", merchant_name: "Spotify", frequency: "MONTHLY", average_amount: { amount: 11.99 }, last_amount: { amount: 12.99 }, last_date: "2026-11-05", status: "MATURE", is_active: true },
    ],
  }),
};

let db: Db;
beforeEach(async () => {
  db = await createTestDb();
  await seedItem(db);
  await seedAccounts(db);
});

describe("syncItem", () => {
  it("applies added, modified and removed across pages and stores the final cursor", async () => {
    const a = ptx({ transaction_id: "a" });
    const b = ptx({ transaction_id: "b" });
    const pages = [
      { added: [a, b], modified: [], removed: [], next_cursor: "c1", has_more: true, accounts: plaidAccounts },
      { added: [], modified: [{ ...a, amount: 99 }], removed: [{ transaction_id: "b" }], next_cursor: "c2", has_more: false, accounts: plaidAccounts },
    ];
    const plaid = createFakePlaid({ transactionsSync: () => pages.shift(), ...extras });
    const res = await syncItem({ db, plaid, keys: KEYS }, ITEM_ID);
    expect(res.status).toBe("synced");
    const rows = await db.select().from(transactions);
    expect(rows.find((r) => r.plaidTransactionId === "a")?.amount).toBe("99.00");
    expect(rows.find((r) => r.plaidTransactionId === "b")?.removedAt).not.toBeNull();
    const [item] = await db.select().from(items);
    expect(item?.syncCursor).toBe("c2");
    expect(item?.lastSyncedAt).not.toBeNull();
    expect(item?.syncLockUntil).toBeNull();
  });

  it("keeps page 1 and its cursor when page 2 fails", async () => {
    let call = 0;
    const plaid = createFakePlaid({
      transactionsSync: () => {
        call += 1;
        if (call === 1) return { added: [ptx({ transaction_id: "p1" })], modified: [], removed: [], next_cursor: "c1", has_more: true, accounts: plaidAccounts };
        throw new PlaidFailure({ errorCode: "INTERNAL_SERVER_ERROR" });
      },
      ...extras,
    });
    const res = await syncItem({ db, plaid, keys: KEYS }, ITEM_ID);
    expect(res.status).toBe("error");
    expect((await db.select().from(transactions)).map((r) => r.plaidTransactionId)).toEqual(["p1"]);
    expect((await db.select().from(items))[0]?.syncCursor).toBe("c1");
  });

  it("moves tags from a pending transaction to the posted one", async () => {
    const pending = ptx({ transaction_id: "pend", pending: true });
    await db.insert(transactions).values({ plaidTransactionId: "pend", accountId: CARD, date: "2026-11-09", amount: "10.00", name: "X", pending: true });
    await db.insert(tags).values({ plaidTransactionId: "pend", tag: "work trip", note: "NYC" });
    const posted = ptx({ transaction_id: "posted", pending_transaction_id: "pend" });
    const plaid = createFakePlaid({
      transactionsSync: () => ({ added: [posted], modified: [], removed: [{ transaction_id: pending.transaction_id }], next_cursor: "c1", has_more: false, accounts: plaidAccounts }),
      ...extras,
    });
    await syncItem({ db, plaid, keys: KEYS }, ITEM_ID);
    const t = await db.select().from(tags).where(eq(tags.plaidTransactionId, "posted"));
    expect(t.map((x) => [x.tag, x.note])).toEqual([["work trip", "NYC"]]);
  });

  it("records ITEM_LOGIN_REQUIRED and keeps existing data", async () => {
    await db.insert(transactions).values({ plaidTransactionId: "old", accountId: CARD, date: "2026-11-01", amount: "5.00", name: "Old", pending: false });
    const plaid = createFakePlaid({
      transactionsSync: () => {
        throw new PlaidFailure({ errorType: "ITEM_ERROR", errorCode: "ITEM_LOGIN_REQUIRED" });
      },
    });
    const res = await syncItem({ db, plaid, keys: KEYS }, ITEM_ID);
    expect(res).toEqual({ status: "error", errorCode: "ITEM_LOGIN_REQUIRED" });
    const [item] = await db.select().from(items);
    expect(item?.status).toBe("login_required");
    expect(item?.lastErrorCode).toBe("ITEM_LOGIN_REQUIRED");
    expect(item?.syncLockUntil).toBeNull();
    expect(await db.select().from(transactions)).toHaveLength(1);
  });

  it("returns locked without calling Plaid while another sync holds the lease", async () => {
    await db.update(items).set({ syncLockUntil: new Date(Date.now() + 60_000) });
    const plaid = createFakePlaid({});
    expect((await syncItem({ db, plaid, keys: KEYS }, ITEM_ID)).status).toBe("locked");
    expect(plaid.calls).toHaveLength(0);
  });

  it("takes over an expired lease", async () => {
    await db.update(items).set({ syncLockUntil: new Date(Date.now() - 1000) });
    const plaid = createFakePlaid({
      transactionsSync: () => ({ added: [], modified: [], removed: [], next_cursor: "c", has_more: false, accounts: plaidAccounts }),
      ...extras,
    });
    expect((await syncItem({ db, plaid, keys: KEYS }, ITEM_ID)).status).toBe("synced");
  });

  it("stores balances, card liabilities and recurring streams, and clears an old error", async () => {
    await db.update(items).set({ status: "login_required", lastErrorCode: "ITEM_LOGIN_REQUIRED" });
    const plaid = createFakePlaid({
      transactionsSync: () => ({ added: [], modified: [], removed: [], next_cursor: "c", has_more: false, accounts: plaidAccounts }),
      ...extras,
    });
    await syncItem({ db, plaid, keys: KEYS }, ITEM_ID);
    const card = (await db.select().from(accounts).where(eq(accounts.plaidAccountId, CARD)))[0];
    expect(card?.currentBalance).toBe("320.50");
    expect(card?.creditLimit).toBe("10000.00");
    const cc = (await db.select().from(creditCards))[0];
    expect(cc?.nextPaymentDueDate).toBe("2026-11-28");
    expect(cc?.minimumPayment).toBe("35.00");
    const rs = await db.select().from(recurringStreams);
    expect(rs[0]?.lastAmount).toBe("12.99");
    expect(rs[0]?.direction).toBe("outflow");
    expect((await db.select().from(items))[0]?.status).toBe("ok");
  });

  it("stops at the deadline and reports partial", async () => {
    const plaid = createFakePlaid({
      transactionsSync: () => ({ added: [ptx()], modified: [], removed: [], next_cursor: `c${Math.random()}`, has_more: true, accounts: plaidAccounts }),
      ...extras,
    });
    const res = await syncItem({ db, plaid, keys: KEYS }, ITEM_ID, { deadlineMs: Date.now() + 50 });
    expect(res.status).toBe("partial");
    expect((await db.select().from(items))[0]?.syncLockUntil).toBeNull();
  });
});

describe("isStale", () => {
  const now = new Date("2026-11-24T18:00:00Z");
  it("is stale when never synced or older than an hour", () => {
    expect(isStale({ lastSyncedAt: null }, now)).toBe(true);
    expect(isStale({ lastSyncedAt: new Date("2026-11-24T16:59:00Z") }, now)).toBe(true);
    expect(isStale({ lastSyncedAt: new Date("2026-11-24T17:30:00Z") }, now)).toBe(false);
  });
});

describe("refreshNow", () => {
  it("forces a Plaid refresh, stores real-time balances, then syncs", async () => {
    const { refreshNow } = await import("@/lib/sync");
    const live = plaidAccounts.map((a) => (a.account_id === CHECKING ? { ...a, balances: { ...a.balances, current: 2000 } } : a));
    const plaid = createFakePlaid({
      transactionsRefresh: () => ({}),
      accountsBalanceGet: () => ({ accounts: live }),
      transactionsSync: () => ({ added: [], modified: [], removed: [], next_cursor: "c", has_more: false }),
      ...extras,
    });
    const res = await refreshNow({ db, plaid, keys: KEYS }, ITEM_ID);
    expect(res.status).toBe("synced");
    expect(plaid.calls.map((c) => c.method).slice(0, 3)).toEqual(["transactionsRefresh", "accountsBalanceGet", "transactionsSync"]);
    const checking = (await db.select().from(accounts).where(eq(accounts.plaidAccountId, CHECKING)))[0];
    expect(checking?.currentBalance).toBe("2000.00");
  });
});
