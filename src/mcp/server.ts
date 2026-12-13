import { McpServer } from "@modelcontextprotocol/server";
import { count, eq, inArray } from "drizzle-orm";
import { z } from "zod";
import { accounts, holdings, investmentTransactions, items, linkSessions } from "@/db/schema";
import { currentItem, fixConnection, resolvePendingSessions, startLink, type ItemKind, type LinkDeps } from "@/lib/link";
import { log } from "@/lib/log";
import { PlaidFailure } from "@/lib/plaid";
import { getCardDetails } from "@/lib/queries/card";
import { getAllocation, getHoldings, searchInvestmentTransactions } from "@/lib/queries/investments";
import { getOverview } from "@/lib/queries/overview";
import { getRecurring } from "@/lib/queries/recurring";
import { searchTransactions } from "@/lib/queries/search";
import { spendingSummary } from "@/lib/queries/summary";
import { listTags, tagTransaction, untagTransaction } from "@/lib/queries/tags";
import { flagUnusual } from "@/lib/queries/unusual";
import { isStale, refreshNow, syncItem } from "@/lib/sync";

export type ToolDeps = LinkDeps & { linkEnabled: boolean; now: () => Date };

const AUTO_SYNC_BUDGET_MS = 8_000;
const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "YYYY-MM-DD");
const SIGN_NOTE =
  "Amounts use Plaid's sign: positive = money out (a charge or payment), negative = money in (deposit, refund). Each transaction also has direction 'in' or 'out'. This server is read-only and cannot move money.";

const INVEST_NOTE =
  "Data comes from your brokerage through Plaid and is typically updated once a day after market close, so prices are not live. This server is read-only: it cannot place trades or move money.";
const connection = z
  .enum(["banking", "investments"])
  .describe("'banking' = your bank (checking + credit card), 'investments' = your brokerage. Default banking");
const LABEL: Record<ItemKind, string> = { banking: "banking", investments: "investments" };

type Json = Record<string, unknown>;
const text = (body: Json) => ({ content: [{ type: "text" as const, text: JSON.stringify(body) }] });

function errorCode(err: unknown): string {
  return err instanceof PlaidFailure ? err.message : "internal_error";
}

/** Loads the linked item, finishing any pending link session and syncing stale data first. */
async function prepare(deps: ToolDeps, kind: ItemKind = "banking"): Promise<{ meta: Json } | { notLinked: Json }> {
  const pending = await deps.db.select({ id: linkSessions.id }).from(linkSessions).where(eq(linkSessions.status, "pending"));
  if (pending.length) {
    await resolvePendingSessions(deps, deps.now()).catch((err) => log.error("resolve_sessions_failed", { code: errorCode(err) }));
  }
  let item = await currentItem(deps, kind);
  if (!item) {
    const how = kind === "investments" ? "start_link with connection 'investments'" : "start_link";
    return { notLinked: { status: "not_linked", hint: `The ${LABEL[kind]} connection is not linked yet. Ask the owner to set LINK_ENABLED=true and call ${how}.` } };
  }
  if (item.status === "ok" && isStale(item, deps.now())) {
    await syncItem(deps, item.id, { deadlineMs: Date.now() + AUTO_SYNC_BUDGET_MS });
    [item] = await deps.db.select().from(items).where(eq(items.id, item.id));
  }
  const meta: Json = {
    as_of: item?.lastSyncedAt?.toISOString() ?? null,
    historical_ready: item?.historicalReady ?? false,
  };
  if (item && item.status !== "ok") {
    meta.connection = "needs_fix";
    const how = kind === "investments" ? "fix_connection with connection 'investments'" : "fix_connection";
    meta.hint = `The ${LABEL[kind]} connection needs to be re-authenticated: call ${how} and open the link it returns. Data below may be stale.`;
  }
  return { meta };
}

function readTool<A>(deps: ToolDeps, run: (args: A) => Promise<unknown>, kind: ItemKind = "banking") {
  return async (args: A) => {
    try {
      const p = await prepare(deps, kind);
      if ("notLinked" in p) return text(p.notLinked);
      const data = await run(args);
      const body = data && typeof data === "object" && !Array.isArray(data) ? (data as Json) : { result: data };
      return text({ ...p.meta, ...body });
    } catch (err) {
      log.error("tool_failed", { code: errorCode(err) });
      return { ...text({ error: errorCode(err) }), isError: true };
    }
  };
}

/**
 * One server per request. The tool list never changes mid-request, so `listChanged` is off: otherwise clients open
 * `subscriptions/listen` streams that stay open until Vercel kills the function at maxDuration (and reconnect,
 * forever). With nothing to honor, the SDK acks the listen and completes it immediately.
 */
export function createMcpServer(deps: ToolDeps, version = "1.0.0"): McpServer {
  const server = new McpServer({ name: "finance-mcp", version }, { capabilities: { tools: { listChanged: false } } });
  registerTools(server, deps);
  return server;
}

export function registerTools(server: McpServer, deps: ToolDeps): void {
  const { db } = deps;
  const readOnly = { readOnlyHint: true, destructiveHint: false, openWorldHint: false };

  server.registerTool(
    "get_overview",
    {
      title: "Money overview",
      description: `Checking balance, credit card balance, available credit, statement balance and due date, month-to-date spending vs the same point last month, and pending transactions. Start here for "how am I doing". ${SIGN_NOTE}`,
      inputSchema: z.object({}),
      annotations: readOnly,
    },
    readTool(deps, async () => getOverview(db, deps.now())),
  );

  server.registerTool(
    "search_transactions",
    {
      title: "Search transactions",
      description: `Find transactions on checking and/or the credit card. All filters optional. Text matches the description and merchant (case-insensitive). Newest first by default; paginate with offset/nextOffset. ${SIGN_NOTE}`,
      inputSchema: z.object({
        from: date.optional(),
        to: date.optional(),
        account: z.enum(["checking", "card"]).optional(),
        text: z.string().optional(),
        merchant: z.string().optional(),
        category: z.string().optional().describe("Plaid primary category, e.g. FOOD_AND_DRINK, TRAVEL, GENERAL_MERCHANDISE"),
        minAmount: z.number().nonnegative().optional().describe("Absolute amount"),
        maxAmount: z.number().nonnegative().optional().describe("Absolute amount"),
        direction: z.enum(["in", "out"]).optional(),
        pendingOnly: z.boolean().optional(),
        tag: z.string().optional(),
        sort: z.enum(["date_desc", "date_asc", "amount_desc"]).optional(),
        limit: z.number().int().positive().optional().describe("Default 50, max 200"),
        offset: z.number().int().nonnegative().optional(),
      }),
      annotations: readOnly,
    },
    readTool(deps, (args) => searchTransactions(db, args)),
  );

  server.registerTool(
    "spending_summary",
    {
      title: "Spending summary",
      description: `Total spending grouped by category, merchant, week or month for a date range, with income reported separately. Paying the credit card from checking and transactions tagged 'exclude' are not counted; card refunds reduce spending. Optionally compare with another period. Dates are YYYY-MM-DD in the server's APP_TIMEZONE (default UTC).`,
      inputSchema: z.object({
        from: date,
        to: date,
        groupBy: z.enum(["category", "merchant", "week", "month"]).default("category"),
        compareTo: z.object({ from: date, to: date }).optional(),
      }),
      annotations: readOnly,
    },
    readTool(deps, (args) => spendingSummary(db, args)),
  );

  server.registerTool(
    "get_recurring",
    {
      title: "Recurring charges and deposits",
      description: "Active subscriptions and recurring charges or deposits detected by Plaid, with frequency, average and latest amount.",
      inputSchema: z.object({}),
      annotations: readOnly,
    },
    readTool(deps, async () => ({ streams: await getRecurring(db) })),
  );

  server.registerTool(
    "flag_unusual",
    {
      title: "Flag unusual charges",
      description:
        "Candidate suspicious charges in a date range, each with reasons: possible_duplicate (same merchant and amount within 3 days), new_merchant (first charge from a merchant, $100+), unusually_large (over 3x that merchant's median), price_increase (a subscription now costs 10%+ more). These are leads to review, not verdicts.",
      inputSchema: z.object({ from: date, to: date }),
      annotations: readOnly,
    },
    readTool(deps, async (args) => ({ flags: await flagUnusual(db, args) })),
  );

  server.registerTool(
    "get_card_details",
    {
      title: "Credit card details",
      description: "The linked credit card: current balance, available credit, limit, last statement balance and date, minimum payment, due date, last payment, APRs.",
      inputSchema: z.object({}),
      annotations: readOnly,
    },
    readTool(deps, async () => ({ card: await getCardDetails(db) })),
  );

  server.registerTool(
    "get_holdings",
    {
      title: "Investment holdings",
      description: `Current brokerage positions, largest first: ticker, name, security type, account, quantity, price, market value, total cost basis, unrealized gain and gain %. Includes portfolio totals. Cash and money-market positions have no gain; cost basis can be missing for some positions. Optionally filter to one ticker. ${INVEST_NOTE}`,
      inputSchema: z.object({ ticker: z.string().optional().describe("Only this ticker, e.g. VTI") }),
      annotations: readOnly,
    },
    readTool(deps, (args) => getHoldings(db, args), "investments"),
  );

  server.registerTool(
    "get_allocation",
    {
      title: "Portfolio allocation",
      description: `How the investment portfolio is split: total value, value and % by security type (equity, etf, mutual fund, fixed income, cash, ...), the largest positions as % of the portfolio (the same security in several accounts is combined), and cash including money-market funds. ${INVEST_NOTE}`,
      inputSchema: z.object({ top: z.number().int().positive().optional().describe("How many top positions to return. Default 10, max 50") }),
      annotations: readOnly,
    },
    readTool(deps, (args) => getAllocation(db, args), "investments"),
  );

  server.registerTool(
    "search_investment_transactions",
    {
      title: "Search investment transactions",
      description: `Find brokerage investment activity over the last 24 months: buys, sells, dividends and fees. All filters optional. Each row has kind (buy, sell, dividend, fee or other; a reinvested dividend is a buy) plus Plaid's raw type and subtype. Amounts use Plaid's sign: positive = cash out of the account (a buy, a fee), negative = cash in (a sale, a dividend). Totals cover every match, not just the page. Newest first; paginate with offset/nextOffset. ${INVEST_NOTE}`,
      inputSchema: z.object({
        from: date.optional(),
        to: date.optional(),
        ticker: z.string().optional().describe("Ticker symbol, e.g. VTI"),
        type: z.enum(["buy", "sell", "dividend", "fee"]).optional(),
        limit: z.number().int().positive().optional().describe("Default 50, max 200"),
        offset: z.number().int().nonnegative().optional(),
      }),
      annotations: readOnly,
    },
    readTool(deps, (args) => searchInvestmentTransactions(db, args), "investments"),
  );

  server.registerTool(
    "connection_status",
    {
      title: "Connection status",
      description: "Whether the bank (banking connection) is linked, which accounts are shared, when data last synced, whether the 24-month history has finished loading, and any connection error. The investments field reports the same for the brokerage connection, with the shared accounts (name, last four, type) and how many positions and investment transactions are stored.",
      inputSchema: z.object({}),
      annotations: readOnly,
    },
    async () => {
      const item = await currentItem(deps);
      const inv = await currentItem(deps, "investments");
      const invAccounts = inv
        ? await db
            .select({ id: accounts.plaidAccountId, name: accounts.name, mask: accounts.mask, type: accounts.type, subtype: accounts.subtype })
            .from(accounts)
            .where(eq(accounts.itemId, inv.id))
        : [];
      const ids = invAccounts.map((a) => a.id);
      const [pos] = ids.length ? await db.select({ n: count() }).from(holdings).where(inArray(holdings.accountId, ids)) : [{ n: 0 }];
      const [txs] = ids.length
        ? await db.select({ n: count() }).from(investmentTransactions).where(inArray(investmentTransactions.accountId, ids))
        : [{ n: 0 }];
      const investments = inv
        ? {
            status: inv.status,
            accounts: invAccounts.map(({ id: _id, ...a }) => a),
            positions: pos?.n ?? 0,
            investment_transactions: txs?.n ?? 0,
            institution: inv.institutionName,
            last_synced_at: inv.lastSyncedAt?.toISOString() ?? null,
            historical_ready: inv.historicalReady,
            last_error: inv.lastErrorCode,
          }
        : { status: "not_linked" };
      const sessions = await db.select({ status: linkSessions.status, createdAt: linkSessions.createdAt }).from(linkSessions);
      if (!item) return text({ status: "not_linked", link_sessions: sessions, linking_enabled: deps.linkEnabled, investments });
      return text({
        status: item.status,
        institution: item.institutionName,
        last_synced_at: item.lastSyncedAt?.toISOString() ?? null,
        historical_ready: item.historicalReady,
        last_error: item.lastErrorCode,
        linking_enabled: deps.linkEnabled,
        investments,
      });
    },
  );

  server.registerTool(
    "tag_transaction",
    {
      title: "Tag a transaction",
      description: "Add a free-form tag (and optional note) to a transaction by id, e.g. 'work trip' or 'reimbursable'. The tag 'exclude' removes it from spending totals. Only writes to this app's own database, never to the bank.",
      inputSchema: z.object({ id: z.string(), tag: z.string().min(1).max(60), note: z.string().max(500).optional() }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ id, tag, note }) => {
      try {
        return text(await tagTransaction(db, id, tag, note));
      } catch (err) {
        return { ...text({ error: err instanceof Error ? err.message : "internal_error" }), isError: true };
      }
    },
  );

  server.registerTool(
    "untag_transaction",
    {
      title: "Remove a tag",
      description: "Remove a tag from a transaction.",
      inputSchema: z.object({ id: z.string(), tag: z.string() }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ id, tag }) => text(await untagTransaction(db, id, tag)),
  );

  server.registerTool(
    "list_tags",
    { title: "List tags", description: "All tags in use with counts.", inputSchema: z.object({}), annotations: readOnly },
    async () => text({ tags: await listTags(db) }),
  );

  server.registerTool(
    "sync_now",
    {
      title: "Refresh from the bank",
      description: "Ask Plaid to pull the latest data from your bank now and refresh real-time balances. Plaid may take a few minutes to return new transactions. If a brokerage is linked, also re-reads its holdings and investment transactions from Plaid (Plaid itself updates those about once a day).",
      inputSchema: z.object({}),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async () => {
      const item = await currentItem(deps);
      const inv = await currentItem(deps, "investments");
      if (!item && !inv) return text({ status: "not_linked" });
      const out: Json = {};
      if (item) {
        const res = await refreshNow(deps, item.id);
        const [after] = await db.select().from(items).where(eq(items.id, item.id));
        out.sync = res.status;
        if (res.errorCode) out.error = `plaid:${res.errorCode}`;
        out.as_of = after?.lastSyncedAt?.toISOString() ?? null;
      }
      if (inv) {
        const res = await syncItem(deps, inv.id, { deadlineMs: Date.now() + 40_000 });
        const [after] = await db.select().from(items).where(eq(items.id, inv.id));
        out.investments = {
          sync: res.status,
          ...(res.errorCode ? { error: `plaid:${res.errorCode}` } : {}),
          as_of: after?.lastSyncedAt?.toISOString() ?? null,
        };
      }
      return text(out);
    },
  );

  server.registerTool(
    "fix_connection",
    {
      title: "Fix a bank connection",
      description: "When a connection needs re-authentication, returns a Plaid link for the owner to open and sign in again. Defaults to the banking connection; pass connection 'investments' for the brokerage. Reuses the existing connection; never creates a new one.",
      inputSchema: z.object({ connection: connection.optional() }),
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    },
    async ({ connection: kind }) => {
      try {
        return text(await fixConnection(deps, kind ?? "banking"));
      } catch (err) {
        return { ...text({ error: errorCode(err) }), isError: true };
      }
    },
  );

  if (deps.linkEnabled) {
    server.registerTool(
      "start_link",
      {
        title: "Link an institution (one-time)",
        description:
          "One-time setup: returns a Plaid link for the owner to connect an institution. connection 'banking' (default) connects a bank's checking account and credit card (transactions, balances, card liabilities); 'investments' connects a brokerage for read-only holdings and investment transactions. The link expires in 30 minutes. Plaid limits how many Items you can create (on the Trial plan, 10 for the lifetime of the account), so this refuses if that connection is already linked unless confirm_new_item is true. Only call when the owner explicitly asks to link.",
        inputSchema: z.object({ connection: connection.optional(), confirm_new_item: z.boolean().optional() }),
        annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
      },
      async ({ connection: kind, confirm_new_item }) => {
        try {
          return text(await startLink(deps, { confirmNewItem: confirm_new_item, kind: kind ?? "banking" }));
        } catch (err) {
          return { ...text({ error: errorCode(err) }), isError: true };
        }
      },
    );
  }
}
