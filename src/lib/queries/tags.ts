import { and, eq, sql } from "drizzle-orm";
import type { Db } from "@/db/client";
import { tags, transactions } from "@/db/schema";

const norm = (t: string) => t.trim().toLowerCase();

export async function tagTransaction(db: Db, id: string, tag: string, note?: string) {
  const [exists] = await db.select({ id: transactions.plaidTransactionId }).from(transactions).where(eq(transactions.plaidTransactionId, id));
  if (!exists) throw new Error("unknown transaction id");
  const t = norm(tag);
  if (!t) throw new Error("tag must not be empty");
  await db
    .insert(tags)
    .values({ plaidTransactionId: id, tag: t, note: note ?? null })
    .onConflictDoUpdate({ target: [tags.plaidTransactionId, tags.tag], set: { note: note ?? null } });
  return { id, tag: t };
}

export async function untagTransaction(db: Db, id: string, tag: string) {
  await db.delete(tags).where(and(eq(tags.plaidTransactionId, id), eq(tags.tag, norm(tag))));
  return { id, tag: norm(tag) };
}

export async function listTags(db: Db) {
  const rows = await db
    .select({ tag: tags.tag, count: sql<number>`count(*)::int` })
    .from(tags)
    .groupBy(tags.tag)
    .orderBy(tags.tag);
  return rows.map((r) => ({ tag: r.tag, count: Number(r.count) }));
}
