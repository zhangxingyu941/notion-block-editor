// @vitest-environment node
import { readdir, readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const routeTemplates = {
  "ai/capabilities/route.ts": "/api/ai/capabilities",
  "ai/runs/[runId]/route.ts": "/api/ai/runs/[runId]",
  "auth/credential-challenge/route.ts": "/api/auth/credential-challenge",
  "auth/oauth/config/route.ts": "/api/auth/oauth/config",
  "auth/oauth/github/callback/route.ts": "/api/auth/oauth/github/callback",
  "auth/oauth/github/route.ts": "/api/auth/oauth/github",
  "auth/password/forgot/route.ts": "/api/auth/password/forgot",
  "auth/password/reset/route.ts": "/api/auth/password/reset",
  "auth/register/route.ts": "/api/auth/register",
  "auth/session/route.ts": "/api/auth/session",
  "auth/verify-email/route.ts": "/api/auth/verify-email",
  "documents/[documentId]/permissions/route.ts": "/api/documents/[documentId]/permissions",
  "documents/[documentId]/route.ts": "/api/documents/[documentId]",
  "documents/[documentId]/share-links/route.ts": "/api/documents/[documentId]/share-links",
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
  "workspaces/[workspaceId]/deletion-summary/route.ts": "/api/workspaces/[workspaceId]/deletion-summary",
  "workspaces/[workspaceId]/documents/[documentId]/block-paste/route.ts": "/api/workspaces/[workspaceId]/documents/[documentId]/block-paste",
  "workspaces/[workspaceId]/documents/[documentId]/markdown-export/route.ts": "/api/workspaces/[workspaceId]/documents/[documentId]/markdown-export",
  "workspaces/[workspaceId]/documents/[documentId]/route.ts": "/api/workspaces/[workspaceId]/documents/[documentId]",
  "workspaces/[workspaceId]/documents/route.ts": "/api/workspaces/[workspaceId]/documents",
  "workspaces/[workspaceId]/history/[documentId]/route.ts": "/api/workspaces/[workspaceId]/history/[documentId]",
  "workspaces/[workspaceId]/invites/[inviteId]/resend/route.ts": "/api/workspaces/[workspaceId]/invites/[inviteId]/resend",
  "workspaces/[workspaceId]/invites/[inviteId]/route.ts": "/api/workspaces/[workspaceId]/invites/[inviteId]",
  "workspaces/[workspaceId]/invites/route.ts": "/api/workspaces/[workspaceId]/invites",
  "workspaces/[workspaceId]/leave/route.ts": "/api/workspaces/[workspaceId]/leave",
  "workspaces/[workspaceId]/markdown-import/route.ts": "/api/workspaces/[workspaceId]/markdown-import",
  "workspaces/[workspaceId]/members/[memberId]/route.ts": "/api/workspaces/[workspaceId]/members/[memberId]",
  "workspaces/[workspaceId]/members/route.ts": "/api/workspaces/[workspaceId]/members",
  "workspaces/[workspaceId]/ownership-transfer/route.ts": "/api/workspaces/[workspaceId]/ownership-transfer",
  "workspaces/[workspaceId]/restore/route.ts": "/api/workspaces/[workspaceId]/restore",
  "workspaces/[workspaceId]/route.ts": "/api/workspaces/[workspaceId]",
  "workspaces/[workspaceId]/select/route.ts": "/api/workspaces/[workspaceId]/select",
} as const;

describe("API observability coverage", () => {
  it("wraps every business route with its static metric template", async () => {
    for (const [path, template] of Object.entries(routeTemplates)) {
      const source = await readFile(resolve(import.meta.dirname, path), "utf8");

      expect(source, path).toContain(`withApiObservability("${template}",`);
      expect(source, path).toMatch(
        /export const (GET|POST|PUT|PATCH|DELETE) = withApiObservability\(/,
      );
    }

    await expect(listBusinessRoutePaths()).resolves.toEqual(
      Object.keys(routeTemplates).sort(),
    );
  });
});

async function listBusinessRoutePaths(directory = import.meta.dirname, prefix = ""): Promise<string[]> {
  const entries = await readdir(directory, { withFileTypes: true });
  const paths = await Promise.all(entries.map(async (entry) => {
    const relativePath = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      return listBusinessRoutePaths(resolve(directory, entry.name), relativePath);
    }
    return entry.name === "route.ts" && ![
      "health/route.ts",
      "metrics/route.ts",
      "ready/route.ts",
    ].includes(relativePath)
      ? [relativePath]
      : [];
  }));
  return paths.flat().sort();
}
