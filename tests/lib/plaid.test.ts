import { describe, expect, it, vi } from "vitest";
import { PlaidFailure, wrapPlaid } from "@/lib/plaid";
import { log } from "@/lib/log";

function axiosError() {
  const err = new Error("Request failed with status code 400") as Error & Record<string, unknown>;
  err.config = { data: JSON.stringify({ client_id: "CID", secret: "S3CR3T", access_token: "access-prod-TOKEN" }) };
  err.response = { data: { error_type: "ITEM_ERROR", error_code: "ITEM_LOGIN_REQUIRED", request_id: "req-1" } };
  return err;
}

describe("wrapPlaid", () => {
  it("turns SDK errors into sanitized PlaidFailure", async () => {
    const api = { transactionsSync: vi.fn().mockRejectedValue(axiosError()) };
    const plaid = wrapPlaid(api as never);
    const err = await plaid.transactionsSync({ access_token: "access-prod-TOKEN" } as never).catch((e) => e);
    expect(err).toBeInstanceOf(PlaidFailure);
    expect(err.errorCode).toBe("ITEM_LOGIN_REQUIRED");
    expect(err.requestId).toBe("req-1");
    expect(err.message).toBe("plaid:ITEM_LOGIN_REQUIRED");
    const dump = JSON.stringify(err) + String(err) + String(err.stack) + JSON.stringify(Object.getOwnPropertyNames(err).map((k) => err[k]));
    expect(dump).not.toContain("S3CR3T");
    expect(dump).not.toContain("access-prod-TOKEN");
    expect(dump).not.toContain("CID");
  });

  it("maps unknown errors to plaid:unknown", async () => {
    const api = { accountsGet: vi.fn().mockRejectedValue(new Error("socket hang up access-prod-TOKEN")) };
    const err = await wrapPlaid(api as never).accountsGet({} as never).catch((e) => e);
    expect(err.message).toBe("plaid:unknown");
    expect(String(err.stack)).not.toContain("access-prod-TOKEN");
  });

  it("returns response data on success", async () => {
    const api = { accountsGet: vi.fn().mockResolvedValue({ data: { accounts: [] } }) };
    expect(await wrapPlaid(api as never).accountsGet({} as never)).toEqual({ accounts: [] });
  });
});

describe("log", () => {
  it("drops sensitive meta keys", () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    log.error("x", { access_token: "t", amount: 5, merchant_name: "m", accountId: "a", count: 2 });
    const line = String(spy.mock.calls[0]?.[0]);
    expect(line).toContain('"count":2');
    for (const bad of ['"t"', "amount", "merchant", "accountId"]) expect(line).not.toContain(bad);
    spy.mockRestore();
  });
});
