import { NextResponse } from "next/server";
import { withApiObservability } from "../../../../../server/httpObservability";
import { getOAuthProviderConfiguration } from "./handlers";

export const GET = withApiObservability("/api/auth/oauth/config", async () => {
  return NextResponse.json(getOAuthProviderConfiguration());
});
