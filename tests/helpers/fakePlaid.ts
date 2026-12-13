import type { PlaidPort } from "@/lib/plaid";

type Handlers = { [M in keyof PlaidPort]?: (req: Parameters<PlaidPort[M]>[0]) => unknown };

/** A scripted PlaidPort. Calls to unscripted methods throw so tests notice unexpected Plaid use. */
export function createFakePlaid(handlers: Handlers): PlaidPort & { calls: { method: string; req: unknown }[] } {
  const calls: { method: string; req: unknown }[] = [];
  const proxy = new Proxy(
    {},
    {
      get(_t, prop: string) {
        if (prop === "calls") return calls;
        return async (req: unknown) => {
          calls.push({ method: prop, req });
          const h = (handlers as Record<string, ((r: unknown) => unknown) | undefined>)[prop];
          if (!h) throw new Error(`fake plaid: unexpected call to ${prop}`);
          return h(req);
        };
      },
    },
  );
  return proxy as PlaidPort & { calls: { method: string; req: unknown }[] };
}
