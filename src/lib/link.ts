import { and, desc, eq, inArray } from "drizzle-orm";
import { items, linkSessions } from "@/db/schema";
import { decryptToken, encryptToken } from "./crypto";
import { log } from "./log";
import { syncItem, type SyncDeps } from "./sync";

export type LinkDeps = SyncDeps & { publicBaseUrl: string; key: Buffer; keyVersion: number };

const SESSION_TTL_MS = 6 * 60 * 60 * 1000;
const EXCHANGING_TTL_MS = 10 * 60 * 1000;
const CLIENT = { client_name: "Finance MCP", language: "en", country_codes: ["US"], user: { client_user_id: "owner" } };

export type ItemKind = "banking" | "investments";
/** Generic label stored on the Item; Plaid's institution name is not needed for anything. */
const INSTITUTION: Record<ItemKind, string> = { banking: "Bank", investments: "Brokerage" };
/** Link products per kind. Investments is read-only holdings and investment transactions (24 months by default). */
const PRODUCTS: Record<ItemKind, Record<string, unknown>> = {
  banking: { products: ["transactions"], required_if_supported_products: ["liabilities"], transactions: { days_requested: 730 } },
  investments: { products: ["investments"] },
};

function webhookUrl(base: string) {
  return `${base.replace(/\/$/, "")}/api/plaid/webhook`;
}

/**
 * Starts a Plaid Hosted Link session for a NEW Item of the given kind (banking = a bank with checking + credit card, investments = a brokerage).
 * Guarded so Items (limited on Plaid's Trial plan) are never wasted.
 */
export async function startLink(
  deps: LinkDeps,
  opts: { confirmNewItem?: boolean; kind?: ItemKind },
): Promise<{ url: string; expiresInMinutes: 30 } | { refused: "item_exists" | "session_pending" }> {
  const pending = await deps.db
    .select({ id: linkSessions.id })
    .from(linkSessions)
    .where(and(eq(linkSessions.status, "pending"), eq(linkSessions.updateMode, false)));
  if (pending.length) return { refused: "session_pending" };
  const kind = opts.kind ?? "banking";
  const existing = await deps.db.select({ id: items.id }).from(items).where(eq(items.kind, kind));
  if (existing.length && !opts.confirmNewItem) return { refused: "item_exists" };

  const res = (await deps.plaid.linkTokenCreate({
    ...CLIENT,
    ...PRODUCTS[kind],
    hosted_link: {},
    webhook: webhookUrl(deps.publicBaseUrl),
  } as never)) as unknown as { link_token: string; hosted_link_url?: string };
  if (!res.hosted_link_url) throw new Error("Plaid did not return a Hosted Link URL");
  await deps.db.insert(linkSessions).values({ linkToken: res.link_token, status: "pending", kind });
  log.info("link_started", { kind });
  return { url: res.hosted_link_url, expiresInMinutes: 30 };
}

/** Exchanges the public token from a finished session exactly once and stores the encrypted access token. */
export async function completeLinkSession(deps: LinkDeps, linkToken: string, publicToken: string): Promise<{ itemId: string }> {
  const claimed = await deps.db
    .update(linkSessions)
    .set({ status: "exchanging" })
    .where(and(eq(linkSessions.linkToken, linkToken), eq(linkSessions.status, "pending"), eq(linkSessions.updateMode, false)))
    .returning({ id: linkSessions.id, kind: linkSessions.kind });
  if (!claimed.length) {
    const [s] = await deps.db.select().from(linkSessions).where(eq(linkSessions.linkToken, linkToken));
    if (s?.status === "completed" && s.itemId) return { itemId: s.itemId };
    throw new Error("unknown or already-handled link session");
  }
  const kind: ItemKind = claimed[0]?.kind === "investments" ? "investments" : "banking";
  let ex: { access_token: string; item_id: string };
  try {
    ex = (await deps.plaid.itemPublicTokenExchange({ public_token: publicToken })) as unknown as {
      access_token: string;
      item_id: string;
    };
  } catch (err) {
    // The exchange itself failed, so the public token is unused: let the webhook or safety net retry.
    await deps.db.update(linkSessions).set({ status: "pending" }).where(eq(linkSessions.linkToken, linkToken));
    throw err;
  }
  try {
    const enc = encryptToken(ex.access_token, ex.item_id, deps.key, deps.keyVersion);
    await deps.db
      .insert(items)
      .values({ id: ex.item_id, plaidItemId: ex.item_id, institutionName: INSTITUTION[kind], kind, accessTokenEnc: enc, keyVersion: deps.keyVersion })
      .onConflictDoUpdate({ target: items.id, set: { accessTokenEnc: enc, keyVersion: deps.keyVersion, status: "ok", lastErrorCode: null } });
    await deps.db
      .update(linkSessions)
      .set({ status: "completed", itemId: ex.item_id, resolvedAt: new Date() })
      .where(eq(linkSessions.linkToken, linkToken));
  } catch (err) {
    // The public token is spent; never retry the exchange. Mark failed so linking is not blocked.
    await deps.db.update(linkSessions).set({ status: "failed", resolvedAt: new Date() }).where(eq(linkSessions.linkToken, linkToken));
    log.error("link_store_failed");
    throw err;
  }
  log.info("link_completed", { item: ex.item_id });
  await syncItem(deps, ex.item_id).catch(() => log.error("initial_sync_failed"));
  return { itemId: ex.item_id };
}

/** An update-mode session finished: the existing Item is re-authenticated, so clear the error and sync. */
export async function completeUpdateSession(deps: LinkDeps, linkToken: string): Promise<boolean> {
  const [s] = await deps.db.select().from(linkSessions).where(eq(linkSessions.linkToken, linkToken));
  if (!s?.updateMode || s.status !== "pending" || !s.itemId) return false;
  await deps.db.update(linkSessions).set({ status: "completed", resolvedAt: new Date() }).where(eq(linkSessions.id, s.id));
  await deps.db.update(items).set({ status: "ok", lastErrorCode: null }).where(eq(items.id, s.itemId));
  await syncItem(deps, s.itemId).catch(() => log.error("post_repair_sync_failed"));
  return true;
}

/** The most recently linked Item of a kind (after a re-link, older Items are ignored). */
export async function currentItem(deps: Pick<LinkDeps, "db">, kind: ItemKind = "banking") {
  const [item] = await deps.db.select().from(items).where(eq(items.kind, kind)).orderBy(desc(items.createdAt)).limit(1);
  return item;
}

/** Safety net for a missed webhook: finishes recent sessions via /link/token/get and expires old ones. */
export async function resolvePendingSessions(deps: LinkDeps, now: Date): Promise<void> {
  const pending = await deps.db.select().from(linkSessions).where(inArray(linkSessions.status, ["pending", "exchanging"]));
  for (const s of pending) {
    if (s.status === "exchanging") {
      if (now.getTime() - s.createdAt.getTime() > EXCHANGING_TTL_MS) {
        await deps.db.update(linkSessions).set({ status: "failed", resolvedAt: now }).where(eq(linkSessions.id, s.id));
      }
      continue;
    }
    if (now.getTime() - s.createdAt.getTime() > SESSION_TTL_MS) {
      await deps.db.update(linkSessions).set({ status: "expired", resolvedAt: now }).where(eq(linkSessions.id, s.id));
      continue;
    }
    // Update-mode sessions re-authenticate an existing Item; there is no public token to exchange.
    if (s.updateMode) continue;
    const res = (await deps.plaid.linkTokenGet({ link_token: s.linkToken })) as unknown as {
      link_sessions?: Array<{ results?: { item_add_results?: Array<{ public_token?: string }> } }>;
    };
    const publicToken = res.link_sessions?.flatMap((x) => x.results?.item_add_results ?? [])[0]?.public_token;
    if (publicToken) await completeLinkSession(deps, s.linkToken, publicToken);
  }
}

/** Hosted Link in update mode for the existing Item of a kind. Never creates a new Item. */
export async function fixConnection(deps: LinkDeps, kind: ItemKind = "banking"): Promise<{ url: string } | { refused: "not_linked" }> {
  const item = await currentItem(deps, kind);
  if (!item) return { refused: "not_linked" };
  const accessToken = decryptToken(item.accessTokenEnc, item.id, deps.keys);
  const res = (await deps.plaid.linkTokenCreate({
    ...CLIENT,
    access_token: accessToken,
    hosted_link: {},
    webhook: webhookUrl(deps.publicBaseUrl),
  } as never)) as unknown as { link_token: string; hosted_link_url?: string };
  if (!res.hosted_link_url) throw new Error("Plaid did not return a Hosted Link URL");
  await deps.db.insert(linkSessions).values({ linkToken: res.link_token, status: "pending", updateMode: true, itemId: item.id, kind });
  return { url: res.hosted_link_url };
}
