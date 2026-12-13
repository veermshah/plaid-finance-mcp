import { and, eq, inArray } from "drizzle-orm";
import type { Db } from "@/db/client";
import { accounts, holdings, investmentTransactions, items, securities } from "@/db/schema";
import { log } from "./log";
import { PlaidFailure } from "./plaid";
import { upsertAccounts, type SyncDeps } from "./sync";
import { todayLocal } from "./time";

/** How far back the first investment-transactions pull reaches (Plaid's maximum). */
const HISTORY_MONTHS = 24;
/** Incremental pulls re-read this many days before the last synced date, to pick up late or corrected rows. */
const OVERLAP_DAYS = 30;
/** Plaid keeps loading history for a while after linking, so a young Item always gets the full pull. */
const FULL_PULL_WINDOW_MS = 48 * 60 * 60 * 1000;
const PAGE = 500;

type PlaidSecurity = {
  security_id: string;
  ticker_symbol?: string | null;
  name?: string | null;
  type?: string | null;
  is_cash_equivalent?: boolean | null;
  close_price?: number | null;
  close_price_as_of?: string | null;
  iso_currency_code?: string | null;
};

type PlaidHolding = {
  account_id: string;
  security_id: string;
  quantity: number;
  cost_basis?: number | null;
  institution_value: number;
  institution_price: number;
  institution_price_as_of?: string | null;
  iso_currency_code?: string | null;
};

type PlaidInvestmentTx = {
  investment_transaction_id: string;
  account_id: string;
  security_id?: string | null;
  date: string;
  name: string;
  type: string;
  subtype?: string | null;
  quantity: number;
  price: number;
  amount: number;
  fees?: number | null;
  iso_currency_code?: string | null;
};

type PlaidAccounts = Parameters<typeof upsertAccounts>[2];

const dec = (v: number | null | undefined, digits: number) => (v === null || v === undefined ? null : v.toFixed(digits));

export function securityRow(s: PlaidSecurity) {
  return {
    securityId: s.security_id,
    ticker: s.ticker_symbol ?? null,
    name: s.name ?? null,
    type: s.type ?? null,
    isCashEquivalent: s.is_cash_equivalent === true,
    closePrice: dec(s.close_price, 6),
    closePriceAsOf: s.close_price_as_of ?? null,
    currency: s.iso_currency_code ?? null,
    updatedAt: new Date(),
  };
}

export function holdingRow(h: PlaidHolding, today: string) {
  return {
    accountId: h.account_id,
    securityId: h.security_id,
    quantity: h.quantity.toFixed(10),
    costBasis: dec(h.cost_basis, 2),
    institutionValue: h.institution_value.toFixed(2),
    institutionPrice: h.institution_price.toFixed(6),
    currency: h.iso_currency_code ?? null,
    asOf: h.institution_price_as_of ?? today,
    updatedAt: new Date(),
  };
}

export function investmentTransactionRow(t: PlaidInvestmentTx) {
  return {
    investmentTransactionId: t.investment_transaction_id,
    accountId: t.account_id,
    securityId: t.security_id ?? null,
    date: t.date,
    name: t.name,
    type: String(t.type),
    subtype: t.subtype ? String(t.subtype) : null,
    quantity: t.quantity.toFixed(10),
    price: t.price.toFixed(6),
    amount: t.amount.toFixed(2),
    fees: dec(t.fees, 2),
    currency: t.iso_currency_code ?? null,
  };
}

async function upsertSecurities(db: Db, list: PlaidSecurity[]) {
  for (const s of list) {
    const values = securityRow(s);
    const { securityId: _id, ...update } = values;
    await db.insert(securities).values(values).onConflictDoUpdate({ target: securities.securityId, set: update });
  }
}

/** Stores the positions Plaid returned and deletes this Item's positions that are no longer held. */
async function syncHoldings(deps: SyncDeps, itemId: string, accessToken: string, today: string) {
  const res = (await deps.plaid.investmentsHoldingsGet({ access_token: accessToken })) as unknown as {
    accounts: PlaidAccounts;
    holdings: PlaidHolding[];
    securities: PlaidSecurity[];
  };
  await upsertAccounts(deps.db, itemId, res.accounts);
  await upsertSecurities(deps.db, res.securities);
  const kept = new Set<string>();
  for (const h of res.holdings) {
    const values = holdingRow(h, today);
    kept.add(`${values.accountId}|${values.securityId}`);
    const { accountId: _a, securityId: _s, ...update } = values;
    await deps.db
      .insert(holdings)
      .values(values)
      .onConflictDoUpdate({ target: [holdings.accountId, holdings.securityId], set: update });
  }
  // Counts only: enough to tell "Plaid returned nothing" from "nothing was stored", with no financial data.
  log.info("holdings_fetched", { item: itemId, accts: res.accounts.length, positions: res.holdings.length, securities: res.securities.length });
  const own = await deps.db.select({ id: accounts.plaidAccountId }).from(accounts).where(eq(accounts.itemId, itemId));
  if (!own.length) return;
  const stored = await deps.db
    .select({ accountId: holdings.accountId, securityId: holdings.securityId })
    .from(holdings)
    .where(inArray(holdings.accountId, own.map((a) => a.id)));
  for (const row of stored) {
    if (kept.has(`${row.accountId}|${row.securityId}`)) continue;
    await deps.db.delete(holdings).where(and(eq(holdings.accountId, row.accountId), eq(holdings.securityId, row.securityId)));
  }
}

function shiftDate(date: string, opts: { months?: number; days?: number }): string {
  const d = new Date(`${date}T00:00:00Z`);
  if (opts.months) d.setUTCMonth(d.getUTCMonth() + opts.months);
  if (opts.days) d.setUTCDate(d.getUTCDate() + opts.days);
  return d.toISOString().slice(0, 10);
}

/** The date range to request: the full 24 months on a first (or young) sync, otherwise a short overlap. */
export function transactionWindow(
  item: { investmentsSyncedThrough: string | null; createdAt: Date },
  now: Date,
): { start: string; end: string; full: boolean } {
  const end = todayLocal(now);
  const full = !item.investmentsSyncedThrough || now.getTime() - item.createdAt.getTime() < FULL_PULL_WINDOW_MS;
  const start = full ? shiftDate(end, { months: -HISTORY_MONTHS }) : shiftDate(item.investmentsSyncedThrough!, { days: -OVERLAP_DAYS });
  return { start, end, full };
}

/** Pages through /investments/transactions/get. Returns false when it stopped at the deadline. */
async function syncInvestmentTransactions(
  deps: SyncDeps,
  item: typeof items.$inferSelect,
  accessToken: string,
  now: Date,
  deadlineMs?: number,
): Promise<boolean> {
  const { start, end } = transactionWindow(item, now);
  let offset = 0;
  let total = Infinity;
  while (offset < total) {
    if (deadlineMs !== undefined && Date.now() > deadlineMs) return false;
    const page = (await deps.plaid.investmentsTransactionsGet({
      access_token: accessToken,
      start_date: start,
      end_date: end,
      options: { count: PAGE, offset },
    })) as unknown as {
      investment_transactions: PlaidInvestmentTx[];
      securities: PlaidSecurity[];
      total_investment_transactions: number;
    };
    await upsertSecurities(deps.db, page.securities ?? []);
    for (const t of page.investment_transactions) {
      const values = investmentTransactionRow(t);
      const { investmentTransactionId: _id, ...update } = values;
      await deps.db
        .insert(investmentTransactions)
        .values(values)
        .onConflictDoUpdate({ target: investmentTransactions.investmentTransactionId, set: update });
    }
    total = page.total_investment_transactions;
    if (!page.investment_transactions.length) break;
    offset += page.investment_transactions.length;
  }
  log.info("investment_history_fetched", { item: item.id, rows: offset, total: Number.isFinite(total) ? total : 0 });
  await deps.db.update(items).set({ investmentsSyncedThrough: end, historicalReady: true }).where(eq(items.id, item.id));
  return true;
}

/**
 * Sync for an investments Item: holdings are replaced on every run; investment transactions cover the last
 * 24 months on the first run and a short overlap afterwards. Read-only: only the two /investments/*\/get calls.
 */
export async function syncInvestments(
  deps: SyncDeps,
  item: typeof items.$inferSelect,
  accessToken: string,
  opts: { deadlineMs?: number; now?: Date } = {},
): Promise<"synced" | "partial"> {
  const now = opts.now ?? new Date();
  await syncHoldings(deps, item.id, accessToken, todayLocal(now));
  try {
    if (!(await syncInvestmentTransactions(deps, item, accessToken, now, opts.deadlineMs))) return "partial";
  } catch (err) {
    // Right after linking Plaid is still loading history: holdings are stored, transactions follow on the webhook.
    if (err instanceof PlaidFailure && err.errorCode === "PRODUCT_NOT_READY") {
      log.info("investment_history_not_ready", { item: item.id });
      return "synced";
    }
    throw err;
  }
  return "synced";
}
