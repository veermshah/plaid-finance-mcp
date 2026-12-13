import { eq } from "drizzle-orm";
import type { Db } from "@/db/client";
import { recurringStreams } from "@/db/schema";
import { classify, loadTransactions, num, type TxOut } from "./base";

const DUPLICATE_DAYS = 3;
const NEW_MERCHANT_MIN = 100;
const LARGE_MULTIPLE = 3;
const LARGE_MIN_HISTORY = 3;
const PRICE_INCREASE = 0.1;

const days = (a: string, b: string) => Math.abs(Date.parse(`${a}T00:00:00Z`) - Date.parse(`${b}T00:00:00Z`)) / 86_400_000;
const median = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
};

/** Cheap heuristics that point Claude at charges worth a look. Each flag carries its reasons. */
export async function flagUnusual(db: Db, f: { from: string; to: string }): Promise<{ transaction: TxOut; reasons: string[] }[]> {
  const all = (await loadTransactions(db)).filter((t) => classify(t) === "spending" && t.amount > 0);
  const key = (t: TxOut) => (t.merchant ?? t.name).toLowerCase();
  const streams = await db.select().from(recurringStreams).where(eq(recurringStreams.isActive, true));
  const flags: { transaction: TxOut; reasons: string[] }[] = [];

  for (const t of all.filter((x) => x.date >= f.from && x.date <= f.to)) {
    const reasons: string[] = [];
    const sameMerchant = all.filter((o) => o.id !== t.id && key(o) === key(t));
    const earlier = sameMerchant.filter((o) => o.date < t.date || (o.date === t.date && o.id < t.id));

    if (earlier.some((o) => o.amount === t.amount && days(o.date, t.date) <= DUPLICATE_DAYS)) reasons.push("possible_duplicate");
    if (earlier.length === 0 && t.amount >= NEW_MERCHANT_MIN) reasons.push("new_merchant");
    const prior = earlier.filter((o) => o.date < t.date).map((o) => o.amount);
    if (prior.length >= LARGE_MIN_HISTORY && t.amount > LARGE_MULTIPLE * median(prior)) reasons.push("unusually_large");
    const stream = streams.find(
      (s) => s.direction === "outflow" && (s.merchant ?? s.description ?? "").toLowerCase() === key(t) && s.lastDate === t.date,
    );
    const avg = num(stream?.averageAmount);
    const last = num(stream?.lastAmount);
    if (avg && last && last >= avg * (1 + PRICE_INCREASE)) reasons.push("price_increase");

    if (reasons.length) flags.push({ transaction: t, reasons });
  }
  return flags;
}
