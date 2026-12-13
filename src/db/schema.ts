import {
  boolean,
  date,
  index,
  integer,
  jsonb,
  numeric,
  pgTable,
  primaryKey,
  serial,
  text,
  timestamp,
  uniqueIndex,
} from "drizzle-orm/pg-core";

const createdAt = () => timestamp("created_at", { withTimezone: true }).notNull().defaultNow();

export const linkSessions = pgTable("link_sessions", {
  id: serial("id").primaryKey(),
  linkToken: text("link_token").notNull().unique(),
  /** pending | completed | expired | failed */
  status: text("status").notNull().default("pending"),
  updateMode: boolean("update_mode").notNull().default(false),
  createdAt: createdAt(),
  resolvedAt: timestamp("resolved_at", { withTimezone: true }),
  itemId: text("item_id"),
  /** banking | investments: which kind of Item this session links. */
  kind: text("kind").notNull().default("banking"),
});

export const items = pgTable("items", {
  /** Plaid item_id; also the AAD for the encrypted access token. */
  id: text("id").primaryKey(),
  plaidItemId: text("plaid_item_id").notNull().unique(),
  institutionName: text("institution_name"),
  accessTokenEnc: text("access_token_enc").notNull(),
  keyVersion: integer("key_version").notNull(),
  syncCursor: text("sync_cursor"),
  /** ok | login_required | error */
  status: text("status").notNull().default("ok"),
  historicalReady: boolean("historical_ready").notNull().default(false),
  lastSyncedAt: timestamp("last_synced_at", { withTimezone: true }),
  lastErrorCode: text("last_error_code"),
  /** Sync lease: a sync may run only when this is null or in the past. */
  syncLockUntil: timestamp("sync_lock_until", { withTimezone: true }),
  /** banking: transactions + liabilities. investments: holdings + investment transactions. */
  kind: text("kind").notNull().default("banking"),
  /** Investments Items only: investment transactions are stored up to and including this date. */
  investmentsSyncedThrough: date("investments_synced_through", { mode: "string" }),
  createdAt: createdAt(),
});

export const accounts = pgTable("accounts", {
  plaidAccountId: text("plaid_account_id").primaryKey(),
  itemId: text("item_id")
    .notNull()
    .references(() => items.id),
  name: text("name").notNull(),
  officialName: text("official_name"),
  mask: text("mask"),
  type: text("type").notNull(),
  subtype: text("subtype"),
  currentBalance: numeric("current_balance", { precision: 14, scale: 2 }),
  availableBalance: numeric("available_balance", { precision: 14, scale: 2 }),
  creditLimit: numeric("credit_limit", { precision: 14, scale: 2 }),
  currency: text("currency"),
  balancesUpdatedAt: timestamp("balances_updated_at", { withTimezone: true }),
});

export const transactions = pgTable(
  "transactions",
  {
    plaidTransactionId: text("plaid_transaction_id").primaryKey(),
    accountId: text("account_id").notNull(),
    date: date("date", { mode: "string" }).notNull(),
    authorizedDate: date("authorized_date", { mode: "string" }),
    /** Plaid sign: positive = money out of the account. */
    amount: numeric("amount", { precision: 14, scale: 2 }).notNull(),
    name: text("name").notNull(),
    merchantName: text("merchant_name"),
    pending: boolean("pending").notNull(),
    pendingTransactionId: text("pending_transaction_id"),
    pfcPrimary: text("pfc_primary"),
    pfcDetailed: text("pfc_detailed"),
    paymentChannel: text("payment_channel"),
    raw: jsonb("raw"),
    removedAt: timestamp("removed_at", { withTimezone: true }),
  },
  (t) => [
    index("transactions_account_date_idx").on(t.accountId, t.date),
    index("transactions_pending_tx_idx").on(t.pendingTransactionId),
  ],
);

export const recurringStreams = pgTable("recurring_streams", {
  streamId: text("stream_id").primaryKey(),
  accountId: text("account_id").notNull(),
  /** inflow | outflow */
  direction: text("direction").notNull(),
  merchant: text("merchant"),
  description: text("description"),
  frequency: text("frequency"),
  averageAmount: numeric("average_amount", { precision: 14, scale: 2 }),
  lastAmount: numeric("last_amount", { precision: 14, scale: 2 }),
  lastDate: date("last_date", { mode: "string" }),
  status: text("status"),
  isActive: boolean("is_active").notNull().default(true),
  raw: jsonb("raw"),
});

export const creditCards = pgTable("credit_cards", {
  accountId: text("account_id").primaryKey(),
  lastStatementBalance: numeric("last_statement_balance", { precision: 14, scale: 2 }),
  lastStatementDate: date("last_statement_date", { mode: "string" }),
  minimumPayment: numeric("minimum_payment", { precision: 14, scale: 2 }),
  nextPaymentDueDate: date("next_payment_due_date", { mode: "string" }),
  lastPaymentAmount: numeric("last_payment_amount", { precision: 14, scale: 2 }),
  lastPaymentDate: date("last_payment_date", { mode: "string" }),
  aprs: jsonb("aprs"),
});

export const tags = pgTable(
  "tags",
  {
    id: serial("id").primaryKey(),
    plaidTransactionId: text("plaid_transaction_id").notNull(),
    tag: text("tag").notNull(),
    note: text("note"),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex("tags_tx_tag_uq").on(t.plaidTransactionId, t.tag)],
);

export const securities = pgTable("securities", {
  securityId: text("security_id").primaryKey(),
  ticker: text("ticker"),
  name: text("name"),
  /** Plaid security type: equity, etf, mutual fund, fixed income, cash, derivative, cryptocurrency, loan, other. */
  type: text("type"),
  isCashEquivalent: boolean("is_cash_equivalent").notNull().default(false),
  closePrice: numeric("close_price", { precision: 18, scale: 6 }),
  closePriceAsOf: date("close_price_as_of", { mode: "string" }),
  currency: text("currency"),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

export const holdings = pgTable(
  "holdings",
  {
    accountId: text("account_id").notNull(),
    securityId: text("security_id").notNull(),
    quantity: numeric("quantity", { precision: 28, scale: 10 }).notNull(),
    /** Total cost of the position, not per share. Null when the institution does not report it. */
    costBasis: numeric("cost_basis", { precision: 18, scale: 2 }),
    institutionValue: numeric("institution_value", { precision: 18, scale: 2 }).notNull(),
    institutionPrice: numeric("institution_price", { precision: 18, scale: 6 }).notNull(),
    currency: text("currency"),
    /** Date of the institution's price; the sync date when the institution does not report one. */
    asOf: date("as_of", { mode: "string" }).notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.accountId, t.securityId] })],
);

export const investmentTransactions = pgTable(
  "investment_transactions",
  {
    investmentTransactionId: text("investment_transaction_id").primaryKey(),
    accountId: text("account_id").notNull(),
    securityId: text("security_id"),
    date: date("date", { mode: "string" }).notNull(),
    name: text("name").notNull(),
    /** Plaid type: buy, sell, cancel, cash, fee, transfer. */
    type: text("type").notNull(),
    subtype: text("subtype"),
    quantity: numeric("quantity", { precision: 28, scale: 10 }).notNull(),
    price: numeric("price", { precision: 18, scale: 6 }).notNull(),
    /** Plaid sign: positive = cash leaves the account (a buy, a fee), negative = cash comes in (a sale, a dividend). */
    amount: numeric("amount", { precision: 18, scale: 2 }).notNull(),
    fees: numeric("fees", { precision: 18, scale: 2 }),
    currency: text("currency"),
  },
  (t) => [
    index("investment_transactions_account_date_idx").on(t.accountId, t.date),
    index("investment_transactions_security_idx").on(t.securityId),
  ],
);
export * from "./auth-schema";
