import type { Db } from "@/db/client";
import { recurringStreams } from "@/db/schema";
import { accountKinds, num } from "./base";

export async function getRecurring(db: Db) {
  const [rows, kinds] = await Promise.all([db.select().from(recurringStreams), accountKinds(db)]);
  return rows
    .filter((r) => r.isActive)
    .map((r) => ({
      merchant: r.merchant ?? r.description,
      account: kinds.get(r.accountId) ?? "other",
      direction: r.direction === "inflow" ? "in" : "out",
      frequency: r.frequency,
      averageAmount: num(r.averageAmount),
      lastAmount: num(r.lastAmount),
      lastDate: r.lastDate,
      status: r.status,
    }))
    .sort((a, b) => (b.averageAmount ?? 0) - (a.averageAmount ?? 0));
}
