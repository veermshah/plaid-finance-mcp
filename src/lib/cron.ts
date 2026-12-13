import { timingSafeEqual } from "node:crypto";
import { items } from "@/db/schema";
import { syncItem, type SyncDeps } from "./sync";

function secretMatches(header: string | null, secret: string): boolean {
  const expected = Buffer.from(`Bearer ${secret}`);
  const got = Buffer.from(header ?? "");
  return got.length === expected.length && timingSafeEqual(got, expected);
}

/** GET /api/cron/sync: Vercel cron backstop in case a Plaid webhook was missed. */
export async function cronResponse(deps: SyncDeps, secret: string, req: Request): Promise<Response> {
  if (!secretMatches(req.headers.get("authorization"), secret)) return new Response("unauthorized", { status: 401 });
  const all = await deps.db.select({ id: items.id }).from(items);
  let synced = 0;
  for (const { id } of all) {
    const res = await syncItem(deps, id, { deadlineMs: Date.now() + 50_000 });
    if (res.status === "synced" || res.status === "partial") synced += 1;
  }
  return Response.json({ synced });
}
