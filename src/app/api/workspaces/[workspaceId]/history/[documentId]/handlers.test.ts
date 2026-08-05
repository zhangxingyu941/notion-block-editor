import { describe, expect, it, vi } from "vitest";
import { createDocumentHistoryRouteHandlers } from "./handlers";
import type { DocumentSnapshot } from "@/server/postgresDocumentStore";

const access = {
  accessMode: "workspace" as const,
  canManage: true,
  canRead: true,
  canWrite: true,
  documentId: "document-1",
  publicId: "public-document-1",
  role: "owner" as const,
  source: "workspace-owner" as const,
  workspaceId: "workspace-1",
};

const restoredDocument = {
  blocks: [],
  id: "document-1",
  title: "已恢复版本",
  updatedAt: 1000,
};

function createHandlers(overrides: Partial<{
  documentWriter: { applyDocumentToRoom: ReturnType<typeof vi.fn> } | null;
  prepareRestoredDocument: ReturnType<typeof vi.fn>;
  restoreDocumentVersion: ReturnType<typeof vi.fn>;
}> = {}) {
  const documentAuthorization = {
    requireWorkspaceDocumentAction: vi.fn().mockResolvedValue(access),
  };
  const documentStore = {
    listDocumentVersions: vi.fn(),
    prepareRestoredDocument: overrides.prepareRestoredDocument ?? vi.fn().mockResolvedValue({
      access,
      document: restoredDocument,
    }),
    restoreDocumentVersion: overrides.restoreDocumentVersion ?? vi.fn(),
  };
  return {
    documentAuthorization,
    documentStore,
    handlers: createDocumentHistoryRouteHandlers({
      authStore: { getUserBySessionToken: vi.fn().mockResolvedValue({ id: "editor-1" }) },
      documentAuthorization,
      documentStore,
      documentWriter: overrides.documentWriter ?? null,
    }),
  };
}

describe("document history restore handlers", () => {
  it("routes through the collaboration writer when configured", async () => {
    const applyDocumentToRoom = vi.fn().mockResolvedValue({ revision: 9, updatedAt: 5000 });
    const { handlers, documentStore } = createHandlers({
      documentWriter: { applyDocumentToRoom },
    });

    const response = await handlers.POST(
      new Request("http://localhost/api/workspaces/workspace-1/history/document-1", {
        body: JSON.stringify({ versionId: "version-1" }),
        headers: { "content-type": "application/json" },
        method: "POST",
      }),
      "workspace-1",
      "document-1",
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      restored: true,
      document: { id: "document-1", updatedAt: 5000 },
    });
    expect(documentStore.prepareRestoredDocument).toHaveBeenCalledWith(
      "editor-1",
      "public-document-1",
      "version-1",
    );
    expect(applyDocumentToRoom).toHaveBeenCalledWith(
      "workspace:workspace-1:document:document-1",
      expect.objectContaining({ id: "document-1" }),
    );
    expect(documentStore.restoreDocumentVersion).not.toHaveBeenCalled();
  });

  it("falls back to restoreDocumentVersion when the writer returns nothing to flush", async () => {
    const applyDocumentToRoom = vi.fn().mockResolvedValue(null);
    const restoreDocumentVersion = vi.fn().mockResolvedValue({
      access,
      document: { ...restoredDocument, updatedAt: 6000 },
    } as unknown as DocumentSnapshot);
    const { handlers } = createHandlers({
      documentWriter: { applyDocumentToRoom },
      restoreDocumentVersion,
    });

    const response = await handlers.POST(
      new Request("http://localhost/api/workspaces/workspace-1/history/document-1", {
        body: JSON.stringify({ versionId: "version-1" }),
        headers: { "content-type": "application/json" },
        method: "POST",
      }),
      "workspace-1",
      "document-1",
    );

    expect(response.status).toBe(200);
    expect(restoreDocumentVersion).toHaveBeenCalledWith("editor-1", "public-document-1", "version-1");
  });

  it("uses restoreDocumentVersion when no writer is configured", async () => {
    const restoreDocumentVersion = vi.fn().mockResolvedValue({
      access,
      document: restoredDocument,
    } as unknown as DocumentSnapshot);
    const { handlers } = createHandlers({ restoreDocumentVersion });

    const response = await handlers.POST(
      new Request("http://localhost/api/workspaces/workspace-1/history/document-1", {
        body: JSON.stringify({ versionId: "version-1" }),
        headers: { "content-type": "application/json" },
        method: "POST",
      }),
      "workspace-1",
      "document-1",
    );

    expect(response.status).toBe(200);
    expect(restoreDocumentVersion).toHaveBeenCalledWith("editor-1", "public-document-1", "version-1");
  });
});
