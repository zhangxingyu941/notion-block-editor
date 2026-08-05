import { describe, expect, it, vi } from "vitest";
import { DocumentNotFoundError } from "../../../server/documentAuthorization";
import { DocumentRevisionConflictError } from "../../../server/postgresDocumentStore";
import { createDocumentRouteHandlers } from "./handlers";
import type { DocumentSnapshot } from "../../../features/editor/persistence/documentRepository";

function createHandlers() {
  const authStore = {
    getUserBySessionToken: vi.fn(),
  };
  const documentAuthorization = {
    requireUserAction: vi.fn(),
  };
  const documentStore = {
    loadDocument: vi.fn(),
    loadDocumentPolicy: vi.fn(),
    replaceDocumentPolicy: vi.fn(),
    saveDocument: vi.fn(),
  };
  const flushClient = {
    flushRoom: vi.fn(),
  };

  return {
    authStore,
    documentAuthorization,
    documentStore,
    flushClient,
    handlers: createDocumentRouteHandlers({ authStore, documentAuthorization, documentStore }),
    handlersWithFlush: createDocumentRouteHandlers({
      authStore,
      documentAuthorization,
      documentStore,
      flushClient,
    }),
  };
}

describe("document route handlers", () => {
  it("requires an authenticated session to read a document", async () => {
    const { authStore, handlers } = createHandlers();
    authStore.getUserBySessionToken.mockResolvedValue(null);

    const response = await handlers.GET(new Request("http://localhost/api/documents/public-document-1"), "public-document-1");

    expect(response.status).toBe(401);
    await expect(response.json()).resolves.toEqual({ error: "请先进入工作区" });
  });

  it("hides an inaccessible document behind a generic not-found response", async () => {
    const { authStore, documentStore, handlers } = createHandlers();
    authStore.getUserBySessionToken.mockResolvedValue({ id: "editor-1" });
    documentStore.loadDocument.mockRejectedValue(new DocumentNotFoundError());

    const response = await handlers.GET(new Request("http://localhost/api/documents/public-document-1"), "public-document-1");

    expect(response.status).toBe(404);
    await expect(response.json()).resolves.toEqual({ error: "文档不存在或无权访问" });
  });

  it("returns the authorized document snapshot", async () => {
    const { authStore, documentStore, handlers } = createHandlers();
    authStore.getUserBySessionToken.mockResolvedValue({ id: "owner-1" });
    documentStore.loadDocument.mockResolvedValue({
      access: { canRead: true, documentId: "document-1", publicId: "public-document-1", workspaceId: "workspace-1" },
      document: { blocks: [], id: "document-1", title: "Private document", updatedAt: 1000 },
    });

    const response = await handlers.GET(new Request("http://localhost/api/documents/public-document-1"), "public-document-1");

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      access: { publicId: "public-document-1" },
      document: { id: "document-1", title: "Private document" },
    });
    expect(documentStore.loadDocument).toHaveBeenCalledWith("owner-1", "public-document-1");
  });

  it("requires an authenticated session to save a document", async () => {
    const { authStore, documentStore, handlers } = createHandlers();
    authStore.getUserBySessionToken.mockResolvedValue(null);

    const response = await handlers.PUT(
      jsonRequest(savePayload()),
      "public-document-1",
    );

    expect(response.status).toBe(401);
    expect(documentStore.saveDocument).not.toHaveBeenCalled();
  });

  it("rejects invalid JSON when saving a document", async () => {
    const { authStore, documentStore, handlers } = createHandlers();
    authStore.getUserBySessionToken.mockResolvedValue({ id: "editor-1" });

    const response = await handlers.PUT(
      new Request("http://localhost/api/documents/public-document-1", {
        body: "{",
        headers: { "content-type": "application/json" },
        method: "PUT",
      }),
      "public-document-1",
    );

    expect(response.status).toBe(400);
    expect(documentStore.saveDocument).not.toHaveBeenCalled();
  });

  it("rejects a malformed document snapshot", async () => {
    const { authStore, documentStore, handlers } = createHandlers();
    authStore.getUserBySessionToken.mockResolvedValue({ id: "editor-1" });

    const response = await handlers.PUT(
      jsonRequest({ document: { id: "document-1", title: "Private document" } }),
      "public-document-1",
    );

    expect(response.status).toBe(400);
    expect(documentStore.saveDocument).not.toHaveBeenCalled();
  });

  it("hides a denied document save behind a generic not-found response", async () => {
    const { authStore, documentStore, handlers } = createHandlers();
    authStore.getUserBySessionToken.mockResolvedValue({ id: "viewer-1" });
    documentStore.saveDocument.mockRejectedValue(new DocumentNotFoundError());

    const response = await handlers.PUT(
      jsonRequest(savePayload()),
      "public-document-1",
    );

    expect(response.status).toBe(404);
    expect(documentStore.saveDocument).toHaveBeenCalledWith(
      "viewer-1",
      "public-document-1",
      documentPayload(),
      1,
      "request-1",
    );
  });

  it("saves a valid document snapshot", async () => {
    const { authStore, documentStore, handlers } = createHandlers();
    authStore.getUserBySessionToken.mockResolvedValue({ id: "editor-1" });
    documentStore.saveDocument.mockResolvedValue({ saved: true });

    const response = await handlers.PUT(
      jsonRequest(savePayload()),
      "public-document-1",
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ saved: true });
    expect(documentStore.saveDocument).toHaveBeenCalledWith(
      "editor-1",
      "public-document-1",
      documentPayload(),
      1,
      "request-1",
    );
  });

  it("normalizes rich text and recomputes content before saving", async () => {
    const { authStore, documentStore, handlers } = createHandlers();
    authStore.getUserBySessionToken.mockResolvedValue({ id: "editor-1" });
    documentStore.saveDocument.mockResolvedValue({ saved: true });
    const document = documentPayload();
    document.blocks = [blockPayload({
      content: "forged",
      richText: {
        content: [{
          content: [{ marks: [{ type: "bold" }], text: "Trusted", type: "text" }],
          type: "paragraph",
        }],
        type: "doc",
      },
    })];

    const response = await handlers.PUT(jsonRequest(savePayload(document)), "public-document-1");

    expect(response.status).toBe(200);
    expect(documentStore.saveDocument).toHaveBeenCalledWith(
      "editor-1",
      "public-document-1",
      expect.objectContaining({
        blocks: [expect.objectContaining({ content: "Trusted", richText: document.blocks[0].richText })],
      }),
      1,
      "request-1",
    );
  });

  it("rejects a save without a revision or request id", async () => {
    const { authStore, documentStore, handlers } = createHandlers();
    authStore.getUserBySessionToken.mockResolvedValue({ id: "editor-1" });

    const response = await handlers.PUT(
      jsonRequest({ document: documentPayload() }),
      "public-document-1",
    );

    expect(response.status).toBe(400);
    expect(documentStore.saveDocument).not.toHaveBeenCalled();
  });

  it("maps a stale document revision to a conflict response", async () => {
    const { authStore, documentStore, handlers } = createHandlers();
    authStore.getUserBySessionToken.mockResolvedValue({ id: "editor-1" });
    const snapshot = {
      access: {
        accessMode: "workspace" as const,
        canManage: false,
        canRead: true,
        canWrite: true,
        documentId: "document-1",
        publicId: "public-document-1",
        role: "editor" as const,
        source: "workspace" as const,
        workspaceId: "workspace-1",
      },
      document: documentPayload(),
      revision: 2,
    };
    documentStore.saveDocument.mockRejectedValue(new DocumentRevisionConflictError(snapshot as never));

    const response = await handlers.PUT(
      jsonRequest(savePayload()),
      "public-document-1",
    );

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toEqual({
      code: "document_revision_conflict",
      error: "文档已被其他成员更新，请重新加载后再提交",
      revision: 2,
      snapshot,
    });
  });

  it("returns a stable rich text error for an unsafe link", async () => {
    const { authStore, documentStore, handlers } = createHandlers();
    authStore.getUserBySessionToken.mockResolvedValue({ id: "editor-1" });
    const document = documentPayload();
    document.blocks = [blockPayload({
      richText: {
        content: [{
          content: [{
            marks: [{ attrs: { href: "javascript:alert(1)" }, type: "link" }],
            text: "unsafe",
            type: "text",
          }],
          type: "paragraph",
        }],
        type: "doc",
      },
    })];

    const response = await handlers.PUT(jsonRequest(savePayload(document)), "public-document-1");

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({ error: "富文本链接不安全" });
    expect(documentStore.saveDocument).not.toHaveBeenCalled();
  });

  it("hides a policy from a document reader without manage access", async () => {
    const { authStore, documentStore, handlers } = createHandlers();
    authStore.getUserBySessionToken.mockResolvedValue({ id: "editor-1" });
    documentStore.loadDocumentPolicy.mockRejectedValue(new DocumentNotFoundError());

    const response = await handlers.GETPermissions(
      new Request("http://localhost/api/documents/public-document-1/permissions"),
      "public-document-1",
    );

    expect(response.status).toBe(404);
    expect(documentStore.loadDocumentPolicy).toHaveBeenCalledWith("editor-1", "public-document-1");
  });

  it("rejects an invalid document policy without replacing it", async () => {
    const { authStore, documentStore, handlers } = createHandlers();
    authStore.getUserBySessionToken.mockResolvedValue({ id: "owner-1" });

    const response = await handlers.PATCHPermissions(
      jsonRequest({ accessMode: "public", permissions: [] }, "PATCH"),
      "public-document-1",
    );

    expect(response.status).toBe(400);
    expect(documentStore.replaceDocumentPolicy).not.toHaveBeenCalled();
  });

  it("replaces a valid document policy for a manager", async () => {
    const { authStore, documentStore, handlers } = createHandlers();
    authStore.getUserBySessionToken.mockResolvedValue({ id: "owner-1" });
    documentStore.replaceDocumentPolicy.mockResolvedValue({
      access: { canManage: true, publicId: "public-document-1" },
      policy: policyPayload(),
    });

    const response = await handlers.PATCHPermissions(
      jsonRequest(policyPayload(), "PATCH"),
      "public-document-1",
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({ policy: policyPayload() });
    expect(documentStore.replaceDocumentPolicy).toHaveBeenCalledWith(
      "owner-1",
      "public-document-1",
      policyPayload(),
    );
  });

  describe("POST persist handler", () => {
    function accessPayload() {
      return {
        accessMode: "workspace" as const,
        canManage: true,
        canRead: true,
        canWrite: true,
        documentId: "document-1",
        publicId: "public-document-1",
        role: "editor" as const,
        source: "workspace" as const,
        workspaceId: "workspace-1",
      };
    }

    it("requires an authenticated session to persist a document", async () => {
      const { authStore, documentAuthorization, flushClient, handlersWithFlush } = createHandlers();
      authStore.getUserBySessionToken.mockResolvedValue(null);

      const response = await handlersWithFlush.POSTPersist(
        new Request("http://localhost/api/documents/public-document-1/persist", { method: "POST" }),
        "public-document-1",
      );

      expect(response.status).toBe(401);
      expect(documentAuthorization.requireUserAction).not.toHaveBeenCalled();
      expect(flushClient.flushRoom).not.toHaveBeenCalled();
    });

    it("requires write access before forwarding to the collaboration service", async () => {
      const { authStore, documentAuthorization, flushClient, handlersWithFlush } = createHandlers();
      authStore.getUserBySessionToken.mockResolvedValue({ id: "viewer-1" });
      documentAuthorization.requireUserAction.mockRejectedValue(new DocumentNotFoundError());

      const response = await handlersWithFlush.POSTPersist(
        new Request("http://localhost/api/documents/public-document-1/persist", { method: "POST" }),
        "public-document-1",
      );

      expect(response.status).toBe(404);
      expect(flushClient.flushRoom).not.toHaveBeenCalled();
    });

    it("forwards the flush result for an authorized editor", async () => {
      const { authStore, documentAuthorization, flushClient, handlersWithFlush } = createHandlers();
      authStore.getUserBySessionToken.mockResolvedValue({ id: "editor-1" });
      documentAuthorization.requireUserAction.mockResolvedValue(accessPayload());
      flushClient.flushRoom.mockResolvedValue({ revision: 7, updatedAt: 5000 });

      const response = await handlersWithFlush.POSTPersist(
        new Request("http://localhost/api/documents/public-document-1/persist", { method: "POST" }),
        "public-document-1",
      );

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toEqual({ revision: 7, updatedAt: 5000 });
      expect(documentAuthorization.requireUserAction).toHaveBeenCalledWith(
        "editor-1",
        "public-document-1",
        "write",
      );
      expect(flushClient.flushRoom).toHaveBeenCalledWith("workspace:workspace-1:document:document-1");
    });

    it("falls back to the current document snapshot when the room has nothing to flush", async () => {
      const { authStore, documentAuthorization, documentStore, flushClient, handlersWithFlush } = createHandlers();
      authStore.getUserBySessionToken.mockResolvedValue({ id: "editor-1" });
      documentAuthorization.requireUserAction.mockResolvedValue(accessPayload());
      flushClient.flushRoom.mockResolvedValue(null);
      const snapshot = {
        access: accessPayload(),
        document: { ...documentPayload(), updatedAt: 4321 },
        revision: 9,
      } as unknown as DocumentSnapshot;
      documentStore.loadDocument.mockResolvedValue(snapshot);

      const response = await handlersWithFlush.POSTPersist(
        new Request("http://localhost/api/documents/public-document-1/persist", { method: "POST" }),
        "public-document-1",
      );

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toEqual({ revision: 9, updatedAt: 4321 });
      expect(documentStore.loadDocument).toHaveBeenCalledWith("editor-1", "public-document-1");
    });

    it("returns a 502 when the collaboration service fails to flush", async () => {
      const { authStore, documentAuthorization, flushClient, handlersWithFlush } = createHandlers();
      authStore.getUserBySessionToken.mockResolvedValue({ id: "editor-1" });
      documentAuthorization.requireUserAction.mockResolvedValue(accessPayload());
      flushClient.flushRoom.mockRejectedValue(new Error("协同服务暂时不可用"));

      const response = await handlersWithFlush.POSTPersist(
        new Request("http://localhost/api/documents/public-document-1/persist", { method: "POST" }),
        "public-document-1",
      );

      expect(response.status).toBe(502);
      await expect(response.json()).resolves.toEqual({
        code: "collaboration_flush_failed",
        error: "协同服务暂时不可用",
      });
    });

    it("falls back to loadDocument when no flush client is configured", async () => {
      const { authStore, documentAuthorization, documentStore, handlers } = createHandlers();
      authStore.getUserBySessionToken.mockResolvedValue({ id: "editor-1" });
      documentAuthorization.requireUserAction.mockResolvedValue(accessPayload());
      const snapshot = {
        access: accessPayload(),
        document: { ...documentPayload(), updatedAt: 9999 },
        revision: 11,
      } as unknown as DocumentSnapshot;
      documentStore.loadDocument.mockResolvedValue(snapshot);

      const response = await handlers.POSTPersist(
        new Request("http://localhost/api/documents/public-document-1/persist", { method: "POST" }),
        "public-document-1",
      );

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toEqual({ revision: 11, updatedAt: 9999 });
    });
  });
});

function documentPayload(): {
  blocks: Array<Record<string, unknown>>;
  id: string;
  title: string;
  updatedAt: number;
} {
  return {
    blocks: [],
    id: "document-1",
    title: "Private document",
    updatedAt: 1000,
  };
}

function blockPayload(overrides: Record<string, unknown> = {}) {
  return {
    assignee: "",
    checked: false,
    children: [],
    comments: [],
    content: "Document body",
    createdAt: 1000,
    data: null,
    dueDate: "",
    headingLevel: 1,
    id: "block-1",
    parentId: null,
    status: "unset",
    type: "paragraph",
    updatedAt: 1000,
    ...overrides,
  };
}

function jsonRequest(body: unknown, method = "PUT") {
  return new Request("http://localhost/api/documents/public-document-1", {
    body: JSON.stringify(body),
    headers: { "content-type": "application/json" },
    method,
  });
}

function savePayload(document = documentPayload()) {
  return { document, expectedRevision: 1, requestId: "request-1" };
}

function policyPayload() {
  return {
    accessMode: "private",
    permissions: [{ role: "viewer", userId: "editor-1" }],
  };
}
