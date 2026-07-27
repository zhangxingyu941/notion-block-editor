import { NextResponse } from "next/server";
import { createPostgresServices } from "../../../../../server/applicationServices";
import { getAuthCredentialDecryptor } from "../../../../../server/authCredentialServices";
import { hasDatabaseConfiguration } from "../../../../../server/database/pool";
import { withApiObservability } from "../../../../../server/httpObservability";
import { getAuthRequestSecurity } from "../../../../../server/authRequestSecurity";
import { createResetPasswordRouteHandler } from "./handlers";

export const POST = withApiObservability("/api/auth/password/reset", async (request: Request) => {
  if (!hasDatabaseConfiguration()) {
    return NextResponse.json({ error: "当前未启用 PostgreSQL 模式" }, { status: 503 });
  }
  const { authStore } = createPostgresServices();
  return createResetPasswordRouteHandler(
    authStore,
    getAuthRequestSecurity(authStore),
    getAuthCredentialDecryptor(),
  )(request);
});
