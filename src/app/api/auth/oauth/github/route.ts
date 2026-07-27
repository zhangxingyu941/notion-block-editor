import { NextResponse } from "next/server";
import { createGitHubOAuthService } from "../../../../../server/githubOAuth";
import { withApiObservability } from "../../../../../server/httpObservability";
import { createGitHubStartRouteHandler } from "./handlers";

export const GET = withApiObservability("/api/auth/oauth/github", async (request: Request) => {
  const oauth = createGitHubOAuthService();
  if (!oauth) {
    return NextResponse.json({ error: "GitHub 登录未配置" }, { status: 404 });
  }
  return createGitHubStartRouteHandler(oauth)(request);
});
