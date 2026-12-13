import type { Db } from "@/db/client";
import { isoWeek } from "../time";
import { classify, loadTransactions, round2 } from "./base";

export type SummaryFilter = {
  from: string;
  to: string;
  groupBy: "category" | "merchant" | "week" | "month";
  compareTo?: { from: string; to: string };
};

type Group = { key: string; total: number; count: number };
export type SummaryOut = { from: string; to: string; spending: Group[]; totalSpending: number; income: number; comparison?: { from: string; to: string; totalSpending: number; income: number; spending: Group[] } };

async function summarize(db: Db, from: string, to: string, groupBy: SummaryFilter["groupBy"]) {
  const rows = await loadTransactions(db, { from, to });
  const groups = new Map<string, Group>();
  let income = 0;
  for (const t of rows) {
    const kind = classify(t);
    if (kind === "income") income += -t.amount;
    if (kind !== "spending") continue;
    const key =
      groupBy === "category" ? (t.category ?? "UNCATEGORIZED")
      : groupBy === "merchant" ? (t.merchant ?? t.name)
      : groupBy === "week" ? isoWeek(t.date)
      : t.date.slice(0, 7);
    const g = groups.get(key) ?? { key, total: 0, count: 0 };
    g.total += t.amount;
    g.count += 1;
    groups.set(key, g);
  }
  const spending = [...groups.values()]
    .map((g) => ({ ...g, total: round2(g.total) }))
    .sort((a, b) => (groupBy === "week" || groupBy === "month" ? a.key.localeCompare(b.key) : b.total - a.total));
  return { spending, totalSpending: round2(spending.reduce((s, g) => s + g.total, 0)), income: round2(income) };
}

export async function spendingSummary(db: Db, f: SummaryFilter): Promise<SummaryOut> {
  const main = await summarize(db, f.from, f.to, f.groupBy);
  const out: SummaryOut = { from: f.from, to: f.to, ...main };
  if (f.compareTo) out.comparison = { ...f.compareTo, ...(await summarize(db, f.compareTo.from, f.compareTo.to, f.groupBy)) };
  return out;
}
