import { NextResponse } from "next/server";
import { createPostgresServices } from "../../../../../server/applicationServices";
import { hasDatabaseConfiguration } from "../../../../../server/database/pool";
import { getAuthRequestSecurity } from "../../../../../server/authRequestSecurity";
import { resolveAuthMailer } from "../../authMailerResponse";
import { withApiObservability } from "../../../../../server/httpObservability";
import { createForgotPasswordRouteHandler } from "./handlers";

export const POST = withApiObservability("/api/auth/password/forgot", async (request: Request) => {
  if (!hasDatabaseConfiguration()) {
    return NextResponse.json({ error: "当前未启用 PostgreSQL 模式" }, { status: 503 });
  }
  const mailerResolution = resolveAuthMailer();
  if (!mailerResolution.ok) {
    return mailerResolution.response;
  }
  const { authStore } = createPostgresServices();
  return createForgotPasswordRouteHandler({
    authStore,
    mailer: mailerResolution.mailer,
    security: getAuthRequestSecurity(authStore),
  })(request);
});
