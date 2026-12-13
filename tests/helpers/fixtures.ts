import { randomBytes } from "node:crypto";
import { encryptToken } from "@/lib/crypto";
import { accounts, items } from "@/db/schema";
import type { Db } from "@/db/client";

export const KEY = randomBytes(32);
export const KEYS = { 1: KEY };
export const ITEM_ID = "item-1";
export const CHECKING = "acc-checking";
export const CARD = "acc-card";

export async function seedItem(db: Db, overrides: Partial<typeof items.$inferInsert> = {}) {
  await db.insert(items).values({
    id: ITEM_ID,
    plaidItemId: ITEM_ID,
    institutionName: "Bank",
    accessTokenEnc: encryptToken("access-sandbox-xyz", ITEM_ID, KEY, 1),
    keyVersion: 1,
    ...overrides,
  });
}

export async function seedAccounts(db: Db) {
  await db.insert(accounts).values([
    { plaidAccountId: CHECKING, itemId: ITEM_ID, name: "Everyday Checking", mask: "1111", type: "depository", subtype: "checking" },
    { plaidAccountId: CARD, itemId: ITEM_ID, name: "Rewards Card", mask: "2222", type: "credit", subtype: "credit card" },
  ]);
}

let n = 0;
/** A Plaid-shaped transaction. */
export function ptx(p: Partial<Record<string, unknown>> = {}) {
  n += 1;
  return {
    transaction_id: `tx-${n}`,
    account_id: CARD,
    amount: 10,
    date: "2026-11-10",
    authorized_date: null,
    name: `Merchant ${n}`,
    merchant_name: `Merchant ${n}`,
    pending: false,
    pending_transaction_id: null,
    personal_finance_category: { primary: "FOOD_AND_DRINK", detailed: "FOOD_AND_DRINK_COFFEE" },
    payment_channel: "in store",
    ...p,
  };
}

export const INV_ITEM_ID = "item-investments";
export const BROKERAGE = "acc-brokerage";
export const ROTH = "acc-roth";

/** A linked brokerage (investments) Item with two accounts. */
export async function seedInvestmentsItem(db: Db, overrides: Partial<typeof items.$inferInsert> = {}) {
  await db.insert(items).values({
    id: INV_ITEM_ID,
    plaidItemId: INV_ITEM_ID,
    institutionName: "Brokerage",
    kind: "investments",
    accessTokenEnc: encryptToken("access-sandbox-inv", INV_ITEM_ID, KEY, 1),
    keyVersion: 1,
    ...overrides,
  });
  await db.insert(accounts).values([
    { plaidAccountId: BROKERAGE, itemId: INV_ITEM_ID, name: "Individual", mask: "3333", type: "investment", subtype: "brokerage" },
    { plaidAccountId: ROTH, itemId: INV_ITEM_ID, name: "Roth IRA", mask: "4444", type: "investment", subtype: "roth" },
  ]);
}
