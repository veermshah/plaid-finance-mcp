# plaid-finance-mcp

Single-user, read-only personal finance MCP server: one bank (checking + credit card) and one brokerage via Plaid, as Next.js route handlers on Vercel with Postgres (Neon) and Drizzle. Setup and env vars: README.md.

Hard rules:
- Nothing may move money or place trades. Plaid products: transactions, liabilities (required_if_supported), plus Balance/Recurring/Refresh endpoints for the banking Item; investments (holdings/get and transactions/get only) for the investments Item.
- Two Item kinds: `items.kind` = banking | investments. Banking queries must only read banking accounts; investments tools only read the investments Item.
- Banking link tokens always use transactions.days_requested = 730; investments link tokens request only `investments`. Only start_link (gated by LINK_ENABLED=true) may create an Item. No /item/remove.
- Never log or return raw Plaid errors, tokens, client id/secret, amounts or merchant names. Use src/lib/log.ts and the Plaid wrapper.
- Access tokens: AES-256-GCM, AAD = item_id, with key_version.
- Only ALLOWED_EMAIL (required, no default) may sign in; every MCP request re-checks it.
- No pages, only route handlers.
- Secrets live only in the deployment's env (e.g. Vercel). Never read, print or commit them. Tests use PGlite and a fake Plaid.
- Dates: Plaid `date` strings are already local; "today" and month math use APP_TIMEZONE (default UTC), see src/lib/time.ts.
- Run `npm test && npm run typecheck` before committing.
