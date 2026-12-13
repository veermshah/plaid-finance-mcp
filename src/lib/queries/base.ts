import { and, eq, getTableColumns, gte, isNull, lte } from "drizzle-orm";
import type { Db } from "@/db/client";
import { accounts, items, tags, transactions } from "@/db/schema";

export type AccountKind = "checking" | "card" | "other";

export type TxOut = {
  id: string;
  date: string;
  account: AccountKind;
  name: string;
  merchant: string | null;
  amount: number;
  direction: "in" | "out";
  pending: boolean;
  category: string | null;
  categoryDetail: string | null;
  tags: string[];
};

export const num = (v: string | null | undefined): number | null => (v === null || v === undefined ? null : Number(v));

/** Accounts on the banking Item only, so an investments Item's accounts never pass for checking or the card. */
export async function bankingAccounts(db: Db) {
  return db
    .select(getTableColumns(accounts))
    .from(accounts)
    .innerJoin(items, eq(items.id, accounts.itemId))
    .where(eq(items.kind, "banking"));
}

export async function accountKinds(db: Db): Promise<Map<string, AccountKind>> {
  const rows = (await bankingAccounts(db)).map((a) => ({ id: a.plaidAccountId, type: a.type }));
  return new Map(
    rows.map((r) => [r.id, r.type === "credit" ? "card" : r.type === "depository" ? "checking" : "other"] as const),
  );
}

/**
 * Live transactions in a date range: removed rows are dropped, and a pending row is dropped
 * when a posted row already points at it, so nothing is counted twice.
 */
export async function loadTransactions(db: Db, range: { from?: string; to?: string } = {}): Promise<TxOut[]> {
  const conds = [isNull(transactions.removedAt)];
  if (range.from) conds.push(gte(transactions.date, range.from));
  if (range.to) conds.push(lte(transactions.date, range.to));
  const [rows, kinds, tagRows] = await Promise.all([
    db.select().from(transactions).where(and(...conds)),
    accountKinds(db),
    db.select({ id: tags.plaidTransactionId, tag: tags.tag }).from(tags),
  ]);
  const superseded = new Set(rows.map((r) => r.pendingTransactionId).filter((x): x is string => !!x));
  const tagMap = new Map<string, string[]>();
  for (const t of tagRows) tagMap.set(t.id, [...(tagMap.get(t.id) ?? []), t.tag]);
  return rows
    .filter((r) => !(r.pending && superseded.has(r.plaidTransactionId)))
    .map((r) => {
      const amount = Number(r.amount);
      return {
        id: r.plaidTransactionId,
        date: r.date,
        account: kinds.get(r.accountId) ?? "other",
        name: r.name,
        merchant: r.merchantName,
        amount,
        direction: amount > 0 ? "out" : "in",
        pending: r.pending,
        category: r.pfcPrimary,
        categoryDetail: r.pfcDetailed,
        tags: (tagMap.get(r.plaidTransactionId) ?? []).sort(),
      } satisfies TxOut;
    });
}

const TRANSFER_DETAILS = new Set(["LOAN_PAYMENTS_CREDIT_CARD_PAYMENT"]);

/** Moving money between the owner's own checking and card: not spending, not income. */
export function isInternalTransfer(t: TxOut): boolean {
  if (t.categoryDetail && TRANSFER_DETAILS.has(t.categoryDetail)) return true;
  return t.account === "card" && t.amount < 0 && (t.category === "TRANSFER_IN" || t.category === "LOAN_PAYMENTS");
}

export function isExcluded(t: TxOut): boolean {
  return t.tags.includes("exclude") || isInternalTransfer(t);
}

/** Spending rows: card charges and refunds, plus money out of checking. Income is checking inflow. */
export function classify(t: TxOut): "spending" | "income" | "ignore" {
  if (isExcluded(t)) return "ignore";
  if (t.account === "card") return "spending"; // refunds are negative and net against spending
  if (t.account === "checking") return t.amount > 0 ? "spending" : "income";
  return "ignore";
}

export const round2 = (n: number) => Math.round(n * 100) / 100;
