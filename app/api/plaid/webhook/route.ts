import { getDeps } from "@/deps";
import { webhookResponse } from "@/lib/webhook";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

export function POST(req: Request): Promise<Response> {
  return webhookResponse(getDeps(), req);
}
