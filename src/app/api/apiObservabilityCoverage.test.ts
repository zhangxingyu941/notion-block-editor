// @vitest-environment node
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const routeTemplates = {
  "auth/credential-challenge/route.ts": "/api/auth/credential-challenge",
  "auth/oauth/config/route.ts": "/api/auth/oauth/config",
  "auth/oauth/github/callback/route.ts": "/api/auth/oauth/github/callback",
  "auth/oauth/github/route.ts": "/api/auth/oauth/github",
  "auth/password/forgot/route.ts": "/api/auth/password/forgot",
  "auth/password/reset/route.ts": "/api/auth/password/reset",
  "auth/register/route.ts": "/api/auth/register",
  "auth/session/route.ts": "/api/auth/session",
  "auth/verify-email/route.ts": "/api/auth/verify-email",
  "files/[...key]/route.ts": "/api/files/[...key]",
  "files/route.ts": "/api/files",
  "shared-documents/[token]/route.ts": "/api/shared-documents/[token]",
  "shared-files/[shareId]/[keyToken]/route.ts": "/api/shared-files/[shareId]/[keyToken]",
  "workspace-invites/[inviteId]/accept/route.ts": "/api/workspace-invites/[inviteId]/accept",
  "workspace-invites/[inviteId]/decline/route.ts": "/api/workspace-invites/[inviteId]/decline",
  "workspace-invites/accept/route.ts": "/api/workspace-invites/accept",
  "workspace-invites/decline/route.ts": "/api/workspace-invites/decline",
  "workspace-invites/resolve/route.ts": "/api/workspace-invites/resolve",
  "workspace-invites/route.ts": "/api/workspace-invites",
  "workspaces/route.ts": "/api/workspaces",
  "workspaces/trash/route.ts": "/api/workspaces/trash",
} as const;

describe("API observability coverage", () => {
  it("wraps every first-batch route with its static metric template", async () => {
    for (const [path, template] of Object.entries(routeTemplates)) {
      const source = await readFile(resolve(import.meta.dirname, path), "utf8");

      expect(source, path).toContain(`withApiObservability("${template}",`);
      expect(source, path).toMatch(
        /export const (GET|POST|PUT|PATCH|DELETE) = withApiObservability\(/,
      );
    }
  });
});
