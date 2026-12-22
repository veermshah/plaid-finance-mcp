# plaid-finance-mcp

[![plaid-finance-mcp demo](media/demo.gif)](media/demo.mp4)

[Watch the 24-second demo](media/demo.mp4)

A self-hosted, **read-only** personal finance [MCP](https://modelcontextprotocol.io) server. It connects one bank (a checking account and a credit card) and, optionally, one brokerage through [Plaid](https://plaid.com), keeps a synced copy in Postgres, and lets Claude (or any MCP client you allow) answer questions like "how am I doing this month?", "what subscriptions went up?" or "what is my allocation?".

It is a single-user app: you deploy your own instance, and only the one Google account you configure can sign in.

Stack: Next.js route handlers on Vercel, Postgres (Neon) with Drizzle, Better Auth (Google sign-in + OAuth for MCP), Plaid Node SDK.

## Read-only guarantees

- **No money movement, no trades.** The Plaid wrapper (`src/lib/plaid.ts`) allows only these methods: `linkTokenCreate`, `linkTokenGet`, `itemPublicTokenExchange`, `transactionsSync`, `transactionsRefresh`, `transactionsRecurringGet`, `accountsGet`, `accountsBalanceGet`, `liabilitiesGet`, `investmentsHoldingsGet`, `investmentsTransactionsGet`, `webhookVerificationKeyGet`. No Transfer, Payment Initiation, Auth or `/item/remove` calls exist.
- The only writes are to this app's own database (tags you add) and creating/repairing Plaid connections, which only happen when you open a Plaid link yourself.
- New connections can only be created while `LINK_ENABLED=true`.
- Plaid access tokens are encrypted at rest (AES-256-GCM, AAD = item id, versioned key).
- Logs never contain tokens, Plaid client id/secret, raw Plaid errors, amounts or merchant names.

## Tools

| Tool | What it does |
| --- | --- |
| `get_overview` | Checking balance, credit card balance, available credit, statement balance and due date, month-to-date spending vs last month, pending transactions. |
| `search_transactions` | Filter checking/card transactions by date, account, text, merchant, category, amount, direction, pending, tag; paginated. |
| `spending_summary` | Spending by category, merchant, week or month for a date range, income separately, optional comparison period. |
| `get_recurring` | Subscriptions and recurring charges/deposits detected by Plaid. |
| `flag_unusual` | Possible duplicates, new merchants, unusually large charges, subscription price increases. |
| `get_card_details` | Credit card balance, limit, statement, minimum payment, due date, last payment, APRs. |
| `get_holdings` | Brokerage positions with market value, cost basis and unrealized gain. |
| `get_allocation` | Portfolio split by security type, top positions, cash. |
| `search_investment_transactions` | Buys, sells, dividends and fees over the last 24 months. |
| `connection_status` | Whether the bank and brokerage are linked, last sync, history status, errors. |
| `sync_now` | Ask Plaid to refresh now. |
| `fix_connection` | Returns a Plaid update-mode link when a connection needs re-authentication. Never creates a new connection. |
| `tag_transaction` / `untag_transaction` / `list_tags` | Your own tags (stored only in this app's database). The tag `exclude` removes a transaction from spending totals. |
| `start_link` | Only registered when `LINK_ENABLED=true`. Returns a Plaid Hosted Link URL to connect a bank (`connection: "banking"`, default) or brokerage (`connection: "investments"`). |

## Prerequisites

- **Node.js 22+** and npm.
- **Plaid account** ([dashboard.plaid.com](https://dashboard.plaid.com)). Sandbox works immediately. For real accounts you need Production access (Plaid's free Trial plan is enough for personal use, but limits how many Items you can ever create, so link carefully). Products used:
  - Banking connection: **Transactions** (including Recurring Transactions and Refresh), **Liabilities** (requested as "required if supported", for credit card details) and **Balance**.
  - Brokerage connection (optional): **Investments** (holdings and investment transactions only).
  - **Hosted Link** must be available on your account (Link is opened from a URL that the `start_link` / `fix_connection` tools return).
- **Postgres.** [Neon](https://neon.tech) is the tested option: the runtime uses Neon's HTTP driver (`@neondatabase/serverless`), so `DATABASE_URL` must be a Neon connection string. Using another Postgres means swapping the driver in `src/db/client.ts` and `scripts/migrate.mjs`.
- **Vercel** account (Hobby is fine; the included cron runs once a day).
- **Google OAuth client** (Google Cloud Console > APIs & Services > Credentials > Create credentials > OAuth client ID > Web application), used to sign in as the owner.

## Install

```bash
git clone https://github.com/YOUR-USER/plaid-finance-mcp.git
cd plaid-finance-mcp
npm ci
cp .env.example .env.local   # fill in values, see below
```

## Environment variables

Every variable the code reads (`src/env.ts`, `scripts/migrate.mjs`, `drizzle.config.ts`). All are required unless marked optional.

| Variable | Description |
| --- | --- |
| `DATABASE_URL` | Neon Postgres connection string. |
| `PLAID_CLIENT_ID` | Plaid client id (Dashboard > Developers > Keys). |
| `PLAID_SECRET` | Plaid secret for the chosen environment. |
| `PLAID_ENV` | `sandbox` or `production`. |
| `TOKEN_ENCRYPTION_KEY` | Base64 of exactly 32 random bytes, used to encrypt Plaid access tokens: `openssl rand -base64 32`. Losing it means re-linking. |
| `TOKEN_KEY_VERSION` | Optional, default `1`. Version stored with each encrypted token. |
| `BETTER_AUTH_SECRET` | At least 32 random characters: `openssl rand -base64 32`. |
| `BETTER_AUTH_URL` | Public base URL of the deployment, e.g. `https://finance.example.com`. The MCP resource is `${BETTER_AUTH_URL}/api/mcp`. |
| `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET` | Google OAuth client credentials. |
| `ALLOWED_EMAIL` | The single Google account email allowed to sign in. No default: the app refuses to start without it. Every MCP request re-checks it. |
| `CRON_SECRET` | At least 16 characters. Vercel Cron sends it as `Authorization: Bearer ...` to `/api/cron/sync`. |
| `LINK_ENABLED` | Optional, default `false`. Set `true` only while linking accounts; it exposes the `start_link` tool. |
| `PUBLIC_BASE_URL` | Public base URL used to build the Plaid webhook URL (`/api/plaid/webhook`). Usually the same as `BETTER_AUTH_URL`. |
| `APP_TIMEZONE` | Optional IANA time zone (e.g. `America/New_York`) for "today" and month boundaries in overviews and investment sync windows. Default `UTC`. |
| `VERCEL_ENV` | Set by Vercel automatically. Migrations run during the build only when it is `production`. |

## Local development

Tests need no external services: they run against an in-memory Postgres ([PGlite](https://pglite.dev)) and a fake Plaid client.

```bash
npm test && npm run typecheck
```

To run the server itself locally against Plaid Sandbox:

1. Create a Neon project (or a separate Neon branch for development) and put its connection string in `DATABASE_URL` in `.env.local`. Set `PLAID_ENV=sandbox` with your sandbox secret.
2. Apply migrations: `npm run db:migrate` (drizzle-kit reads `DATABASE_URL`; load it into your shell first, e.g. `set -a; . ./.env.local; set +a`).
3. `npm run dev` and check `http://localhost:3000/api/health`.
4. Sign-in and MCP need a public HTTPS URL (Google redirect, Plaid webhooks and Claude all call back into the server). Use a tunnel (e.g. ngrok or Cloudflare Tunnel), set `BETTER_AUTH_URL` and `PUBLIC_BASE_URL` to the tunnel URL, and add `https://TUNNEL-URL/api/auth/callback/google` to the Google client's redirect URIs.
5. In Sandbox, link with the test credentials `user_good` / `pass_good`.

## Deploy to Vercel

1. Push your copy of this repo to GitHub (or GitLab/Bitbucket).
2. In Vercel, **Add New > Project** and import the repo. Framework preset: Next.js. The build command comes from `vercel-build` in `package.json` (runs migrations on production builds, then `next build`).
3. Create the database: in the Vercel project, **Storage > Create > Neon** (this sets `DATABASE_URL`), or create a Neon project yourself and add `DATABASE_URL` manually.
4. Decide your domain: the default `https://YOUR-PROJECT.vercel.app` or a custom domain (Project > Settings > Domains).
5. Google OAuth client: add the authorized redirect URI `https://YOUR-DOMAIN/api/auth/callback/google` (and `https://YOUR-DOMAIN` as an authorized JavaScript origin).
6. Plaid: in the Dashboard, add `https://YOUR-DOMAIN` to **Allowed redirect URIs** if prompted, and use your Production secret when you are ready for real accounts (`PLAID_ENV=production`).
7. Add every variable from the table above in **Project > Settings > Environment Variables** (Production). Set `BETTER_AUTH_URL` and `PUBLIC_BASE_URL` to `https://YOUR-DOMAIN`, and `LINK_ENABLED=true` for now.
8. Deploy (or redeploy after adding variables). The production build applies the Drizzle migrations in `drizzle/`.
9. Check `https://YOUR-DOMAIN/api/health`.

`vercel.json` registers a daily cron (`/api/cron/sync`) as a backstop in case a Plaid webhook is missed.

## Linking your accounts

1. Make sure `LINK_ENABLED=true` is set and deployed.
2. Connect Claude (next section) and ask it to link your bank. It calls `start_link` (default `connection: "banking"`) and gives you a Plaid Hosted Link URL that expires in 30 minutes. Open it and pick your bank; share the checking account and the credit card.
3. Optional: ask it to link your brokerage, which calls `start_link` with `connection: "investments"`.
4. Plaid notifies the server via webhook; the first sync loads up to 24 months of history in the background. `connection_status` shows progress.
5. `start_link` refuses if that kind of connection already exists, unless you explicitly confirm (`confirm_new_item`), so you do not burn Plaid Items by accident.
6. Set `LINK_ENABLED=false` and redeploy. If a connection later needs re-authentication, `fix_connection` returns an update-mode link; it never creates a new Item.

## Connect to Claude

The MCP endpoint is `https://YOUR-DOMAIN/api/mcp` (Streamable HTTP, OAuth). Sign in with the Google account in `ALLOWED_EMAIL`.

- **claude.ai / Claude apps:** Settings > Connectors > **Add custom connector**, URL `https://YOUR-DOMAIN/api/mcp`, then **Connect** and sign in with Google.
- **Claude Code:**

  ```bash
  claude mcp add --transport http finance https://YOUR-DOMAIN/api/mcp
  ```

  Then run `/mcp` in Claude Code to authenticate.

The consent step auto-approves only OAuth clients whose Client ID Metadata Document is served from `https://claude.ai` or `https://claude.com` and denies every other client. To allow another MCP client, extend `ALLOWED_CLIENT_HOSTS` in `src/auth.ts`.

## Project layout

- `app/` route handlers: `/api/mcp`, `/api/auth/*`, `/api/auth-flow/*` (login/consent redirects, no HTML), `/api/plaid/webhook`, `/api/cron/sync`, `/api/health`, OAuth discovery under `/.well-known/`.
- `src/mcp/server.ts` tool registrations; `src/lib/` sync, link, webhook, queries; `src/db/` Drizzle schema.
- `drizzle/` SQL migrations; `tests/` Vitest suites (PGlite + fake Plaid).

## License

MIT, see [LICENSE](LICENSE).
