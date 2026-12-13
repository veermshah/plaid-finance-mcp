import type { Db } from "@/db/client";
import { monthRange, sameDayLastMonth, todayLocal } from "../time";
import { getCardDetails } from "./card";
import { bankingAccounts, classify, loadTransactions, num, round2 } from "./base";

const spend = (rows: Awaited<ReturnType<typeof loadTransactions>>) =>
  round2(rows.filter((t) => classify(t) === "spending").reduce((s, t) => s + t.amount, 0));

export async function getOverview(db: Db, now: Date) {
  const today = todayLocal(now);
  const { start } = monthRange(today);
  const prevDay = sameDayLastMonth(today);
  const prevStart = monthRange(prevDay).start;
  const [accts, card, mtd, prev] = await Promise.all([
    bankingAccounts(db),
    getCardDetails(db),
    loadTransactions(db, { from: start, to: today }),
    loadTransactions(db, { from: prevStart, to: prevDay }),
  ]);
  const checking = accts.find((a) => a.type === "depository");
  return {
    checking: checking ? { name: checking.name, mask: checking.mask, current: num(checking.currentBalance), available: num(checking.availableBalance) } : null,
    card: card
      ? { name: card.name, mask: card.mask, current: card.currentBalance, availableCredit: card.availableCredit, creditLimit: card.creditLimit, statementBalance: card.statementBalance, minimumPayment: card.minimumPayment, dueDate: card.dueDate }
      : null,
    monthToDate: { from: start, to: today, spending: spend(mtd), sameDayLastMonth: spend(prev) },
    pending: mtd.concat(prev).filter((t) => t.pending),
  };
}
