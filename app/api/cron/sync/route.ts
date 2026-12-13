import { getDeps } from "@/deps";
import { getEnv } from "@/env";
import { cronResponse } from "@/lib/cron";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

export const GET = (req: Request) => cronResponse(getDeps(), getEnv().CRON_SECRET, req);
