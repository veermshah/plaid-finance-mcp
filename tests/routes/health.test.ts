import { expect, it } from "vitest";
import { GET } from "../../app/api/health/route";

it("health returns ok without touching env or db", async () => {
  const res = await GET();
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual({ ok: true });
});
