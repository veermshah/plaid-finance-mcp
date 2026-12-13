import type { Db } from "@/db/client";
import { loadTransactions, type TxOut } from "./base";

export type SearchFilter = {
  from?: string;
  to?: string;
  account?: "checking" | "card";
  text?: string;
  merchant?: string;
  category?: string;
  minAmount?: number;
  maxAmount?: number;
  direction?: "in" | "out";
  pendingOnly?: boolean;
  tag?: string;
  sort?: "date_desc" | "date_asc" | "amount_desc";
  limit?: number;
  offset?: number;
};

export async function searchTransactions(db: Db, f: SearchFilter): Promise<{ items: TxOut[]; total: number; limit: number; nextOffset: number | null }> {
  const limit = Math.min(Math.max(f.limit ?? 50, 1), 200);
  const offset = Math.max(f.offset ?? 0, 0);
  const text = f.text?.toLowerCase();
  const rows = (await loadTransactions(db, { from: f.from, to: f.to })).filter(
    (t) =>
      (!f.account || t.account === f.account) &&
      (!text || t.name.toLowerCase().includes(text) || (t.merchant ?? "").toLowerCase().includes(text)) &&
      (!f.merchant || (t.merchant ?? "").toLowerCase() === f.merchant.toLowerCase()) &&
      (!f.category || t.category === f.category.toUpperCase()) &&
      (f.minAmount === undefined || Math.abs(t.amount) >= f.minAmount) &&
      (f.maxAmount === undefined || Math.abs(t.amount) <= f.maxAmount) &&
      (!f.direction || t.direction === f.direction) &&
      (!f.pendingOnly || t.pending) &&
      (!f.tag || t.tags.includes(f.tag.toLowerCase())),
  );
  const sort = f.sort ?? "date_desc";
  rows.sort((a, b) =>
    sort === "amount_desc" ? Math.abs(b.amount) - Math.abs(a.amount)
    : sort === "date_asc" ? a.date.localeCompare(b.date) || a.id.localeCompare(b.id)
    : b.date.localeCompare(a.date) || b.id.localeCompare(a.id),
  );
  const items = rows.slice(offset, offset + limit);
  return { items, total: rows.length, limit, nextOffset: offset + limit < rows.length ? offset + limit : null };
}
