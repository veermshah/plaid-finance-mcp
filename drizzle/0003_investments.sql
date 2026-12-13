CREATE TABLE "holdings" (
	"account_id" text NOT NULL,
	"security_id" text NOT NULL,
	"quantity" numeric(28, 10) NOT NULL,
	"cost_basis" numeric(18, 2),
	"institution_value" numeric(18, 2) NOT NULL,
	"institution_price" numeric(18, 6) NOT NULL,
	"currency" text,
	"as_of" date NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "holdings_account_id_security_id_pk" PRIMARY KEY("account_id","security_id")
);
--> statement-breakpoint
CREATE TABLE "investment_transactions" (
	"investment_transaction_id" text PRIMARY KEY NOT NULL,
	"account_id" text NOT NULL,
	"security_id" text,
	"date" date NOT NULL,
	"name" text NOT NULL,
	"type" text NOT NULL,
	"subtype" text,
	"quantity" numeric(28, 10) NOT NULL,
	"price" numeric(18, 6) NOT NULL,
	"amount" numeric(18, 2) NOT NULL,
	"fees" numeric(18, 2),
	"currency" text
);
--> statement-breakpoint
CREATE TABLE "securities" (
	"security_id" text PRIMARY KEY NOT NULL,
	"ticker" text,
	"name" text,
	"type" text,
	"is_cash_equivalent" boolean DEFAULT false NOT NULL,
	"close_price" numeric(18, 6),
	"close_price_as_of" date,
	"currency" text,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "items" ADD COLUMN "kind" text DEFAULT 'banking' NOT NULL;--> statement-breakpoint
ALTER TABLE "items" ADD COLUMN "investments_synced_through" date;--> statement-breakpoint
ALTER TABLE "link_sessions" ADD COLUMN "kind" text DEFAULT 'banking' NOT NULL;--> statement-breakpoint
CREATE INDEX "investment_transactions_account_date_idx" ON "investment_transactions" USING btree ("account_id","date");--> statement-breakpoint
CREATE INDEX "investment_transactions_security_idx" ON "investment_transactions" USING btree ("security_id");