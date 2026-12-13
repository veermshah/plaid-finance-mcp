import { consentRedirect } from "@/auth-flow";
import { getAuth } from "@/server-auth";

export const dynamic = "force-dynamic";
export const GET = (req: Request) => consentRedirect(getAuth(), req);
