CREATE TABLE "accounts" (
	"plaid_account_id" text PRIMARY KEY NOT NULL,
	"item_id" text NOT NULL,
	"name" text NOT NULL,
	"official_name" text,
	"mask" text,
	"type" text NOT NULL,
	"subtype" text,
	"current_balance" numeric(14, 2),
	"available_balance" numeric(14, 2),
	"credit_limit" numeric(14, 2),
	"currency" text,
	"balances_updated_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "credit_cards" (
	"account_id" text PRIMARY KEY NOT NULL,
	"last_statement_balance" numeric(14, 2),
	"last_statement_date" date,
	"minimum_payment" numeric(14, 2),
	"next_payment_due_date" date,
	"last_payment_amount" numeric(14, 2),
	"last_payment_date" date,
	"aprs" jsonb
);
--> statement-breakpoint
CREATE TABLE "items" (
	"id" text PRIMARY KEY NOT NULL,
	"plaid_item_id" text NOT NULL,
	"institution_name" text,
	"access_token_enc" text NOT NULL,
	"key_version" integer NOT NULL,
	"sync_cursor" text,
	"status" text DEFAULT 'ok' NOT NULL,
	"historical_ready" boolean DEFAULT false NOT NULL,
	"last_synced_at" timestamp with time zone,
	"last_error_code" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "items_plaid_item_id_unique" UNIQUE("plaid_item_id")
);
--> statement-breakpoint
CREATE TABLE "link_sessions" (
	"id" serial PRIMARY KEY NOT NULL,
	"link_token" text NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"update_mode" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"resolved_at" timestamp with time zone,
	"item_id" text,
	CONSTRAINT "link_sessions_link_token_unique" UNIQUE("link_token")
);
--> statement-breakpoint
CREATE TABLE "recurring_streams" (
	"stream_id" text PRIMARY KEY NOT NULL,
	"account_id" text NOT NULL,
	"direction" text NOT NULL,
	"merchant" text,
	"description" text,
	"frequency" text,
	"average_amount" numeric(14, 2),
	"last_amount" numeric(14, 2),
	"last_date" date,
	"status" text,
	"is_active" boolean DEFAULT true NOT NULL,
	"raw" jsonb
);
--> statement-breakpoint
CREATE TABLE "tags" (
	"id" serial PRIMARY KEY NOT NULL,
	"plaid_transaction_id" text NOT NULL,
	"tag" text NOT NULL,
	"note" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "transactions" (
	"plaid_transaction_id" text PRIMARY KEY NOT NULL,
	"account_id" text NOT NULL,
	"date" date NOT NULL,
	"authorized_date" date,
	"amount" numeric(14, 2) NOT NULL,
	"name" text NOT NULL,
	"merchant_name" text,
	"pending" boolean NOT NULL,
	"pending_transaction_id" text,
	"pfc_primary" text,
	"pfc_detailed" text,
	"payment_channel" text,
	"raw" jsonb,
	"removed_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "accounts" ADD CONSTRAINT "accounts_item_id_items_id_fk" FOREIGN KEY ("item_id") REFERENCES "public"."items"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "tags_tx_tag_uq" ON "tags" USING btree ("plaid_transaction_id","tag");--> statement-breakpoint
CREATE INDEX "transactions_account_date_idx" ON "transactions" USING btree ("account_id","date");--> statement-breakpoint
CREATE INDEX "transactions_pending_tx_idx" ON "transactions" USING btree ("pending_transaction_id");