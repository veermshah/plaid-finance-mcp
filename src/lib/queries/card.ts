import { eq } from "drizzle-orm";
import type { Db } from "@/db/client";
import { accounts, creditCards } from "@/db/schema";
import { num } from "./base";

export async function getCardDetails(db: Db) {
  const [row] = await db
    .select()
    .from(creditCards)
    .innerJoin(accounts, eq(accounts.plaidAccountId, creditCards.accountId))
    .limit(1);
  if (!row) return null;
  const c = row.credit_cards;
  const a = row.accounts;
  return {
    name: a.name,
    mask: a.mask,
    currentBalance: num(a.currentBalance),
    availableCredit: num(a.availableBalance),
    creditLimit: num(a.creditLimit),
    statementBalance: num(c.lastStatementBalance),
    statementDate: c.lastStatementDate,
    minimumPayment: num(c.minimumPayment),
    dueDate: c.nextPaymentDueDate,
    lastPaymentAmount: num(c.lastPaymentAmount),
    lastPaymentDate: c.lastPaymentDate,
    aprs: c.aprs,
  };
}
