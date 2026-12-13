import { getDeps } from "@/deps";
import { getEnv } from "@/env";
import { mcpRouteHandler } from "@/mcp/route";
import { getAuth, getMcpResource } from "@/server-auth";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

let handler: ((req: Request) => Promise<Response>) | undefined;

function get() {
  handler ??= mcpRouteHandler(getAuth(), {
    allowedEmail: getEnv().ALLOWED_EMAIL,
    resource: getMcpResource(),
    buildDeps: () => ({ ...getDeps(), linkEnabled: getEnv().LINK_ENABLED, now: () => new Date() }),
  });
  return handler;
}

export const POST = (req: Request) => get()(req);
export const GET = (req: Request) => get()(req);
export const DELETE = (req: Request) => get()(req);
