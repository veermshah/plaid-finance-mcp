import { Configuration, PlaidApi, PlaidEnvironments } from "plaid/legacy";

/** The only Plaid methods this app may call. Nothing here can move money. */
const METHODS = [
  "linkTokenCreate",
  "linkTokenGet",
  "itemPublicTokenExchange",
  "transactionsSync",
  "transactionsRefresh",
  "transactionsRecurringGet",
  "accountsGet",
  "accountsBalanceGet",
  "liabilitiesGet",
  "investmentsHoldingsGet",
  "investmentsTransactionsGet",
  "webhookVerificationKeyGet",
] as const;

type Method = (typeof METHODS)[number];
type Req<M extends Method> = Parameters<PlaidApi[M]>[0];
type Res<M extends Method> = Awaited<ReturnType<PlaidApi[M]>>["data"];

/** Plaid client surface used by the app. Methods resolve to the response body. */
export type PlaidPort = { [M in Method]: (req: Req<M>) => Promise<Res<M>> };

/** Sanitized Plaid error: only type, code and request id survive. */
export class PlaidFailure extends Error {
  readonly errorType?: string;
  readonly errorCode?: string;
  readonly requestId?: string;
  constructor(fields: { errorType?: string; errorCode?: string; requestId?: string }) {
    super(`plaid:${fields.errorCode ?? "unknown"}`);
    this.name = "PlaidFailure";
    this.errorType = fields.errorType;
    this.errorCode = fields.errorCode;
    this.requestId = fields.requestId;
    // Rebuild the stack so it holds only our message, never the SDK error's text.
    this.stack = `${this.name}: ${this.message}`;
  }
}

function sanitize(err: unknown): PlaidFailure {
  const data = (err as { response?: { data?: Record<string, unknown> } })?.response?.data;
  const str = (v: unknown) => (typeof v === "string" ? v : undefined);
  return new PlaidFailure({
    errorType: str(data?.error_type),
    errorCode: str(data?.error_code),
    requestId: str(data?.request_id),
  });
}

/** Wraps a PlaidApi so every call returns response.data and every error is a PlaidFailure. */
export function wrapPlaid(api: PlaidApi): PlaidPort {
  const port = {} as Record<Method, (req: unknown) => Promise<unknown>>;
  for (const m of METHODS) {
    port[m] = async (req: unknown) => {
      try {
        const res = await (api[m] as (r: unknown) => Promise<{ data: unknown }>).call(api, req);
        return res.data;
      } catch (err) {
        throw sanitize(err);
      }
    };
  }
  return port as unknown as PlaidPort;
}

export function createPlaid(env: { PLAID_CLIENT_ID: string; PLAID_SECRET: string; PLAID_ENV: "sandbox" | "production" }): PlaidPort {
  const config = new Configuration({
    basePath: PlaidEnvironments[env.PLAID_ENV],
    baseOptions: { headers: { "PLAID-CLIENT-ID": env.PLAID_CLIENT_ID, "PLAID-SECRET": env.PLAID_SECRET } },
  });
  return wrapPlaid(new PlaidApi(config));
}
