import { and, eq, isNull, lt, or, sql } from "drizzle-orm";
import type { Db } from "@/db/client";
import { accounts, creditCards, items, recurringStreams, tags, transactions } from "@/db/schema";
import { decryptToken } from "./crypto";
import { syncInvestments } from "./investments";
import { log } from "./log";
import { PlaidFailure, type PlaidPort } from "./plaid";

export type SyncDeps = { db: Db; plaid: PlaidPort; keys: Record<number, Buffer> };
export type SyncResult = { status: "synced" | "locked" | "partial" | "error"; errorCode?: string };

const LEASE_MS = 120_000;
const RELINK_CODES = new Set(["ITEM_LOGIN_REQUIRED", "PENDING_EXPIRATION", "PENDING_DISCONNECT", "ITEM_NOT_FOUND"]);

const money = (v: number | null | undefined) => (v === null || v === undefined ? null : v.toFixed(2));

export function isStale(item: { lastSyncedAt: Date | null }, now: Date, maxAgeMs = 3_600_000): boolean {
  return !item.lastSyncedAt || now.getTime() - item.lastSyncedAt.getTime() > maxAgeMs;
}

async function acquireLease(db: Db, itemId: string): Promise<boolean> {
  const now = new Date();
  const rows = await db
    .update(items)
    .set({ syncLockUntil: new Date(now.getTime() + LEASE_MS) })
    .where(and(eq(items.id, itemId), or(isNull(items.syncLockUntil), lt(items.syncLockUntil, now))))
    .returning({ id: items.id });
  return rows.length === 1;
}

async function releaseLease(db: Db, itemId: string) {
  await db.update(items).set({ syncLockUntil: null }).where(eq(items.id, itemId));
}

type PlaidAccount = {
  account_id: string;
  name: string;
  official_name?: string | null;
  mask?: string | null;
  type: string;
  subtype?: string | null;
  balances: { current?: number | null; available?: number | null; limit?: number | null; iso_currency_code?: string | null };
};

export async function upsertAccounts(db: Db, itemId: string, list: PlaidAccount[]) {
  for (const a of list) {
    const values = {
      plaidAccountId: a.account_id,
      itemId,
      name: a.name,
      officialName: a.official_name ?? null,
      mask: a.mask ?? null,
      type: String(a.type),
      subtype: a.subtype ? String(a.subtype) : null,
      currentBalance: money(a.balances.current),
      availableBalance: money(a.balances.available),
      creditLimit: money(a.balances.limit),
      currency: a.balances.iso_currency_code ?? null,
      balancesUpdatedAt: new Date(),
    };
    const { plaidAccountId: _id, ...update } = values;
    await db.insert(accounts).values(values).onConflictDoUpdate({ target: accounts.plaidAccountId, set: update });
  }
}

type PlaidTx = {
  transaction_id: string;
  account_id: string;
  amount: number;
  date: string;
  authorized_date?: string | null;
  name: string;
  merchant_name?: string | null;
  pending: boolean;
  pending_transaction_id?: string | null;
  personal_finance_category?: { primary?: string; detailed?: string } | null;
  payment_channel?: string | null;
};

async function upsertTransaction(db: Db, t: PlaidTx) {
  const values = {
    plaidTransactionId: t.transaction_id,
    accountId: t.account_id,
    date: t.date,
    authorizedDate: t.authorized_date ?? null,
    amount: t.amount.toFixed(2),
    name: t.name,
    merchantName: t.merchant_name ?? null,
    pending: t.pending,
    pendingTransactionId: t.pending_transaction_id ?? null,
    pfcPrimary: t.personal_finance_category?.primary ?? null,
    pfcDetailed: t.personal_finance_category?.detailed ?? null,
    paymentChannel: t.payment_channel ?? null,
    raw: t as unknown as Record<string, unknown>,
    removedAt: null,
  };
  const { plaidTransactionId: _id, ...update } = values;
  await db.insert(transactions).values(values).onConflictDoUpdate({ target: transactions.plaidTransactionId, set: update });
  if (t.pending_transaction_id) {
    await db.execute(sql`
      insert into tags (plaid_transaction_id, tag, note)
      select ${t.transaction_id}, tag, note from tags where plaid_transaction_id = ${t.pending_transaction_id}
      on conflict do nothing`);
  }
}

async function refreshLiabilities(deps: SyncDeps, accessToken: string) {
  try {
    const res = (await deps.plaid.liabilitiesGet({ access_token: accessToken })) as unknown as {
      liabilities?: { credit?: Array<Record<string, unknown>> | null };
    };
    for (const c of res.liabilities?.credit ?? []) {
      const values = {
        accountId: String(c.account_id),
        lastStatementBalance: money(c.last_statement_balance as number | null),
        lastStatementDate: (c.last_statement_issue_date as string | null) ?? null,
        minimumPayment: money(c.minimum_payment_amount as number | null),
        nextPaymentDueDate: (c.next_payment_due_date as string | null) ?? null,
        lastPaymentAmount: money(c.last_payment_amount as number | null),
        lastPaymentDate: (c.last_payment_date as string | null) ?? null,
        aprs: (c.aprs as unknown) ?? null,
      };
      const { accountId: _id, ...update } = values;
      await deps.db.insert(creditCards).values(values).onConflictDoUpdate({ target: creditCards.accountId, set: update });
    }
  } catch (err) {
    log.error("liabilities_failed", { code: err instanceof PlaidFailure ? (err.errorCode ?? "unknown") : "unknown" });
  }
}

async function refreshRecurring(deps: SyncDeps, accessToken: string) {
  try {
    const res = (await deps.plaid.transactionsRecurringGet({ access_token: accessToken })) as unknown as {
      inflow_streams?: Array<Record<string, unknown>>;
      outflow_streams?: Array<Record<string, unknown>>;
    };
    const all = [
      ...(res.inflow_streams ?? []).map((s) => ({ s, direction: "inflow" })),
      ...(res.outflow_streams ?? []).map((s) => ({ s, direction: "outflow" })),
    ];
    for (const { s, direction } of all) {
      const amt = (v: unknown) => money((v as { amount?: number } | null)?.amount ?? null);
      const values = {
        streamId: String(s.stream_id),
        accountId: String(s.account_id),
        direction,
        merchant: (s.merchant_name as string | null) ?? null,
        description: (s.description as string | null) ?? null,
        frequency: (s.frequency as string | null) ?? null,
        averageAmount: amt(s.average_amount),
        lastAmount: amt(s.last_amount),
        lastDate: (s.last_date as string | null) ?? null,
        status: (s.status as string | null) ?? null,
        isActive: s.is_active !== false,
        raw: s,
      };
      const { streamId: _id, ...update } = values;
      await deps.db.insert(recurringStreams).values(values).onConflictDoUpdate({ target: recurringStreams.streamId, set: update });
    }
  } catch (err) {
    log.error("recurring_failed", { code: err instanceof PlaidFailure ? (err.errorCode ?? "unknown") : "unknown" });
  }
}

async function loadToken(deps: SyncDeps, itemId: string) {
  const [item] = await deps.db.select().from(items).where(eq(items.id, itemId));
  if (!item) throw new Error("item not found");
  return { item, accessToken: decryptToken(item.accessTokenEnc, item.id, deps.keys) };
}

/**
 * Pulls changes from Plaid. An investments Item is handled by syncInvestments; a banking Item uses /transactions/sync. Each page is applied with idempotent upserts
 * and the cursor advances only after the page is stored, so a failure never loses data.
 */
export async function syncItem(deps: SyncDeps, itemId: string, opts: { deadlineMs?: number } = {}): Promise<SyncResult> {
  if (!(await acquireLease(deps.db, itemId))) return { status: "locked" };
  try {
    const { item, accessToken } = await loadToken(deps, itemId);
    if (item.kind === "investments") {
      const outcome = await syncInvestments(deps, item, accessToken, opts);
      if (outcome === "partial") {
        log.info("sync_partial", { item: itemId });
        return { status: "partial" };
      }
      await deps.db.update(items).set({ lastSyncedAt: new Date(), status: "ok", lastErrorCode: null }).where(eq(items.id, itemId));
      log.info("sync_done", { item: itemId });
      return { status: "synced" };
    }
    let cursor = item.syncCursor ?? undefined;
    let hasMore = true;
    while (hasMore) {
      if (opts.deadlineMs !== undefined && Date.now() > opts.deadlineMs) {
        log.info("sync_partial", { item: itemId });
        return { status: "partial" };
      }
      const page = (await deps.plaid.transactionsSync({ access_token: accessToken, cursor, count: 500 })) as unknown as {
        added: PlaidTx[];
        modified: PlaidTx[];
        removed: { transaction_id: string }[];
        next_cursor: string;
        has_more: boolean;
        accounts?: PlaidAccount[];
      };
      if (page.accounts?.length) await upsertAccounts(deps.db, itemId, page.accounts);
      for (const t of [...page.added, ...page.modified]) await upsertTransaction(deps.db, t);
      for (const r of page.removed) {
        await deps.db.update(transactions).set({ removedAt: new Date() }).where(eq(transactions.plaidTransactionId, r.transaction_id));
      }
      cursor = page.next_cursor;
      hasMore = page.has_more;
      await deps.db.update(items).set({ syncCursor: cursor }).where(eq(items.id, itemId));
    }
    await refreshLiabilities(deps, accessToken);
    await refreshRecurring(deps, accessToken);
    await deps.db
      .update(items)
      .set({ lastSyncedAt: new Date(), status: "ok", lastErrorCode: null })
      .where(eq(items.id, itemId));
    log.info("sync_done", { item: itemId });
    return { status: "synced" };
  } catch (err) {
    const code = err instanceof PlaidFailure ? (err.errorCode ?? "unknown") : "internal";
    await deps.db
      .update(items)
      .set({ lastErrorCode: code, ...(RELINK_CODES.has(code) ? { status: "login_required" } : {}) })
      .where(eq(items.id, itemId));
    log.error("sync_failed", { item: itemId, code });
    return { status: "error", errorCode: code };
  } finally {
    await releaseLease(deps.db, itemId);
  }
}

/** Forces Plaid to fetch fresh data from the bank, stores real-time balances, then syncs. */
export async function refreshNow(deps: SyncDeps, itemId: string): Promise<SyncResult> {
  const { item, accessToken } = await loadToken(deps, itemId);
  // Investments has no free on-demand refresh; a sync reads what Plaid already has.
  if (item.kind === "investments") return syncItem(deps, itemId);
  try {
    await deps.plaid.transactionsRefresh({ access_token: accessToken });
    const bal = (await deps.plaid.accountsBalanceGet({ access_token: accessToken })) as unknown as { accounts: PlaidAccount[] };
    await upsertAccounts(deps.db, itemId, bal.accounts);
  } catch (err) {
    const code = err instanceof PlaidFailure ? (err.errorCode ?? "unknown") : "internal";
    log.error("refresh_failed", { item: itemId, code });
  }
  return syncItem(deps, itemId);
}
