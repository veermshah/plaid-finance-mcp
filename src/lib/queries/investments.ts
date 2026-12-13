import { and, eq, gte, lte } from "drizzle-orm";
import type { Db } from "@/db/client";
import { accounts, holdings, investmentTransactions, items, securities } from "@/db/schema";
import { num, round2 } from "./base";

export type Position = {
  account: string;
  accountMask: string | null;
  ticker: string | null;
  name: string | null;
  type: string;
  isCash: boolean;
  quantity: number;
  price: number;
  value: number;
  costBasis: number | null;
  unrealizedGain: number | null;
  unrealizedGainPct: number | null;
  currency: string | null;
  asOf: string;
};

const pct = (part: number, whole: number) => (whole > 0 ? round2((part / whole) * 100) : 0);

/** Positions on the investments Item, joined with their securities. Largest first. */
export async function loadPositions(db: Db): Promise<Position[]> {
  const rows = await db
    .select({ h: holdings, s: securities, accountName: accounts.name, accountMask: accounts.mask })
    .from(holdings)
    .innerJoin(accounts, eq(accounts.plaidAccountId, holdings.accountId))
    .innerJoin(items, eq(items.id, accounts.itemId))
    .leftJoin(securities, eq(securities.securityId, holdings.securityId))
    .where(eq(items.kind, "investments"));
  return rows
    .map(({ h, s, accountName, accountMask }) => {
      const value = Number(h.institutionValue);
      const costBasis = num(h.costBasis);
      const isCash = s?.type === "cash" || s?.isCashEquivalent === true;
      // Cash has no meaningful gain, and a missing or zero cost basis cannot give one.
      const gain = isCash || costBasis === null ? null : round2(value - costBasis);
      return {
        account: accountName,
        accountMask,
        ticker: s?.ticker ?? null,
        name: s?.name ?? null,
        type: isCash ? "cash" : (s?.type ?? "other"),
        isCash,
        quantity: Number(h.quantity),
        price: Number(h.institutionPrice),
        value,
        costBasis,
        unrealizedGain: gain,
        unrealizedGainPct: gain !== null && costBasis !== null && costBasis > 0 ? round2((gain / costBasis) * 100) : null,
        currency: h.currency,
        asOf: h.asOf,
      } satisfies Position;
    })
    .sort((a, b) => b.value - a.value || (a.ticker ?? "").localeCompare(b.ticker ?? ""));
}

export async function getHoldings(db: Db, f: { ticker?: string } = {}) {
  const all = await loadPositions(db);
  const ticker = f.ticker?.toUpperCase();
  const positions = ticker ? all.filter((p) => p.ticker?.toUpperCase() === ticker) : all;
  const withBasis = positions.filter((p) => p.unrealizedGain !== null);
  const basis = withBasis.reduce((s, p) => s + (p.costBasis ?? 0), 0);
  const gain = withBasis.reduce((s, p) => s + (p.unrealizedGain ?? 0), 0);
  return {
    positions,
    totals: {
      positions: positions.length,
      value: round2(positions.reduce((s, p) => s + p.value, 0)),
      costBasis: round2(basis),
      unrealizedGain: round2(gain),
      unrealizedGainPct: basis > 0 ? round2((gain / basis) * 100) : null,
      positionsWithoutCostBasis: positions.filter((p) => !p.isCash && p.costBasis === null).length,
    },
  };
}

export async function getAllocation(db: Db, f: { top?: number } = {}) {
  const top = Math.min(Math.max(f.top ?? 10, 1), 50);
  const positions = await loadPositions(db);
  const total = round2(positions.reduce((s, p) => s + p.value, 0));
  const byType = new Map<string, { value: number; positions: number }>();
  for (const p of positions) {
    const cur = byType.get(p.type) ?? { value: 0, positions: 0 };
    byType.set(p.type, { value: cur.value + p.value, positions: cur.positions + 1 });
  }
  // The same security held in two accounts is one position for concentration purposes.
  const merged = new Map<string, { ticker: string | null; name: string | null; type: string; value: number }>();
  for (const p of positions.filter((x) => !x.isCash)) {
    const key = p.ticker ?? p.name ?? "unknown";
    const cur = merged.get(key);
    merged.set(key, { ticker: p.ticker, name: p.name, type: p.type, value: (cur?.value ?? 0) + p.value });
  }
  const cash = round2(positions.filter((p) => p.isCash).reduce((s, p) => s + p.value, 0));
  return {
    totalValue: total,
    byType: [...byType.entries()]
      .map(([type, v]) => ({ type, value: round2(v.value), percent: pct(v.value, total), positions: v.positions }))
      .sort((a, b) => b.value - a.value),
    topPositions: [...merged.values()]
      .sort((a, b) => b.value - a.value)
      .slice(0, top)
      .map((p) => ({ ...p, value: round2(p.value), percent: pct(p.value, total) })),
    cash: { value: cash, percent: pct(cash, total) },
  };
}

export type InvestmentKind = "buy" | "sell" | "dividend" | "fee" | "other";

/** Groups Plaid's type/subtype pairs into the four kinds people ask about. A reinvested dividend is a buy. */
export function investmentKind(type: string, subtype: string | null): InvestmentKind {
  const sub = (subtype ?? "").toLowerCase();
  if (type === "buy") return "buy";
  if (type === "sell") return "sell";
  if (sub.includes("dividend")) return "dividend";
  if (sub.includes("fee") || sub === "margin expense") return "fee";
  return "other";
}

export type InvestmentTxFilter = {
  from?: string;
  to?: string;
  ticker?: string;
  type?: "buy" | "sell" | "dividend" | "fee";
  limit?: number;
  offset?: number;
};

export async function searchInvestmentTransactions(db: Db, f: InvestmentTxFilter) {
  const limit = Math.min(Math.max(f.limit ?? 50, 1), 200);
  const offset = Math.max(f.offset ?? 0, 0);
  const conds = [eq(items.kind, "investments")];
  if (f.from) conds.push(gte(investmentTransactions.date, f.from));
  if (f.to) conds.push(lte(investmentTransactions.date, f.to));
  const rows = await db
    .select({ t: investmentTransactions, ticker: securities.ticker, security: securities.name, accountName: accounts.name })
    .from(investmentTransactions)
    .innerJoin(accounts, eq(accounts.plaidAccountId, investmentTransactions.accountId))
    .innerJoin(items, eq(items.id, accounts.itemId))
    .leftJoin(securities, eq(securities.securityId, investmentTransactions.securityId))
    .where(and(...conds));
  const ticker = f.ticker?.toUpperCase();
  const all = rows
    .map(({ t, ticker: tk, security, accountName }) => ({
      id: t.investmentTransactionId,
      date: t.date,
      account: accountName,
      ticker: tk,
      security,
      name: t.name,
      kind: investmentKind(t.type, t.subtype),
      type: t.type,
      subtype: t.subtype,
      quantity: Number(t.quantity),
      price: Number(t.price),
      amount: Number(t.amount),
      fees: num(t.fees),
    }))
    .filter((t) => (!ticker || t.ticker?.toUpperCase() === ticker) && (!f.type || t.kind === f.type))
    .sort((a, b) => b.date.localeCompare(a.date) || b.id.localeCompare(a.id));
  return {
    items: all.slice(offset, offset + limit),
    total: all.length,
    totals: { amount: round2(all.reduce((s, t) => s + t.amount, 0)), fees: round2(all.reduce((s, t) => s + (t.fees ?? 0), 0)) },
    limit,
    nextOffset: offset + limit < all.length ? offset + limit : null,
  };
}
