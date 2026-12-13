import { createHash, timingSafeEqual } from "node:crypto";
import { eq } from "drizzle-orm";
import { decodeProtectedHeader, importJWK, jwtVerify, type JWK } from "jose";
import { items } from "@/db/schema";
import { completeLinkSession, completeUpdateSession, type LinkDeps } from "./link";
import { log } from "./log";
import type { PlaidPort } from "./plaid";
import { syncItem } from "./sync";

const MAX_AGE_S = 5 * 60;
const RELINK_CODES = new Set(["ITEM_LOGIN_REQUIRED", "PENDING_EXPIRATION", "PENDING_DISCONNECT"]);

/** Verifies the Plaid-Verification JWT: ES256, signed by Plaid's key, fresh, and bound to this exact body. */
export async function verifyPlaidWebhook(plaid: PlaidPort, rawBody: string, jwt: string | null, now: Date): Promise<boolean> {
  if (!jwt) return false;
  try {
    const header = decodeProtectedHeader(jwt);
    if (header.alg !== "ES256" || !header.kid) return false;
    const res = (await plaid.webhookVerificationKeyGet({ key_id: header.kid })) as unknown as { key: JWK & { expired_at?: number | null } };
    if (res.key.expired_at) return false;
    const { created_at: _c, expired_at: _e, ...jwk } = res.key as Record<string, unknown>;
    const key = await importJWK(jwk as JWK, "ES256");
    const { payload } = await jwtVerify(jwt, key, { algorithms: ["ES256"], currentDate: now, maxTokenAge: MAX_AGE_S });
    const expected = createHash("sha256").update(rawBody).digest("hex");
    const claimed = String(payload.request_body_sha256 ?? "");
    return claimed.length === expected.length && timingSafeEqual(Buffer.from(claimed), Buffer.from(expected));
  } catch {
    return false;
  }
}

type Webhook = {
  webhook_type?: string;
  webhook_code?: string;
  item_id?: string;
  link_token?: string;
  public_tokens?: string[];
  error?: { error_code?: string } | null;
  historical_update_complete?: boolean;
};

async function knownItem(deps: LinkDeps, itemId?: string) {
  if (!itemId) return undefined;
  const [item] = await deps.db.select({ id: items.id }).from(items).where(eq(items.id, itemId));
  return item;
}

export async function handlePlaidWebhook(deps: LinkDeps, body: unknown): Promise<void> {
  const w = (body ?? {}) as Webhook;
  const kind = `${w.webhook_type}/${w.webhook_code}`;
  log.info("plaid_webhook", { kind });
  switch (kind) {
    case "LINK/SESSION_FINISHED": {
      if (!w.link_token) return;
      if (await completeUpdateSession(deps, w.link_token)) return;
      const publicToken = w.public_tokens?.[0];
      if (publicToken) await completeLinkSession(deps, w.link_token, publicToken);
      return;
    }
    case "TRANSACTIONS/SYNC_UPDATES_AVAILABLE": {
      if (!(await knownItem(deps, w.item_id))) return;
      if (w.historical_update_complete) {
        await deps.db.update(items).set({ historicalReady: true }).where(eq(items.id, w.item_id!));
      }
      await syncItem(deps, w.item_id!);
      return;
    }
    case "TRANSACTIONS/HISTORICAL_UPDATE": {
      if (!(await knownItem(deps, w.item_id))) return;
      await deps.db.update(items).set({ historicalReady: true }).where(eq(items.id, w.item_id!));
      await syncItem(deps, w.item_id!);
      return;
    }
    case "INVESTMENTS_TRANSACTIONS/HISTORICAL_UPDATE": {
      if (!(await knownItem(deps, w.item_id))) return;
      // The full history is now available: forget the incremental marker so the next pull covers all 24 months.
      await deps.db.update(items).set({ investmentsSyncedThrough: null }).where(eq(items.id, w.item_id!));
      await syncItem(deps, w.item_id!);
      return;
    }
    case "HOLDINGS/DEFAULT_UPDATE":
    case "INVESTMENTS_TRANSACTIONS/DEFAULT_UPDATE": {
      if (!(await knownItem(deps, w.item_id))) return;
      await syncItem(deps, w.item_id!);
      return;
    }
    case "ITEM/ERROR":
    case "ITEM/PENDING_EXPIRATION":
    case "ITEM/PENDING_DISCONNECT": {
      if (!(await knownItem(deps, w.item_id))) return;
      const code = w.error?.error_code ?? w.webhook_code ?? "unknown";
      await deps.db
        .update(items)
        .set({ lastErrorCode: code, ...(RELINK_CODES.has(code) ? { status: "login_required" } : {}) })
        .where(eq(items.id, w.item_id!));
      return;
    }
    case "ITEM/LOGIN_REPAIRED": {
      if (!(await knownItem(deps, w.item_id))) return;
      await deps.db.update(items).set({ status: "ok", lastErrorCode: null }).where(eq(items.id, w.item_id!));
      return;
    }
    default:
      return;
  }
}

/** Route body for POST /api/plaid/webhook. Unverified requests get 401 and no side effects. */
export async function webhookResponse(deps: LinkDeps, req: Request): Promise<Response> {
  const raw = await req.text();
  if (!(await verifyPlaidWebhook(deps.plaid, raw, req.headers.get("plaid-verification"), new Date()))) {
    return new Response("unauthorized", { status: 401 });
  }
  try {
    await handlePlaidWebhook(deps, JSON.parse(raw));
  } catch {
    log.error("plaid_webhook_failed");
  }
  return Response.json({ ok: true });
}
