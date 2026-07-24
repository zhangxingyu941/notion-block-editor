import { expect, test } from "@playwright/test";
import {
  cleanupAcceptanceData,
  createAcceptanceIdentity,
  registerAndVerify,
  requestEncryptedAuthApi,
} from "./support";

test.beforeEach(() => {
  cleanupAcceptanceData();
});

test.afterAll(() => {
  cleanupAcceptanceData();
});

test("rejects a stale document save without replacing the local editor", async ({ browser, request }) => {
  const identity = createAcceptanceIdentity("e2e-m9-save");
  await registerAndVerify(request, identity);
  const contextA = await browser.newContext();
  const contextB = await browser.newContext();

  try {
    for (const context of [contextA, contextB]) {
      const login = await requestEncryptedAuthApi(context.request, {
        email: identity.email,
        purpose: "login",
        secrets: { password: identity.password },
      });
      expect(login.ok()).toBe(true);
    }

    const workspaceResponse = await contextA.request.get("/api/workspaces");
    expect(workspaceResponse.ok()).toBe(true);
    const { currentWorkspaceId: workspaceId } = await workspaceResponse.json() as {
      currentWorkspaceId: string;
    };
    const workspaceSnapshotResponse = await contextA.request.get(
      `/api/workspaces/${encodeURIComponent(workspaceId)}`,
    );
    expect(workspaceSnapshotResponse.ok()).toBe(true);
    const workspaceSnapshot = await workspaceSnapshotResponse.json() as {
      content: { activeDocumentId: string };
      documentPublicIds: Record<string, string>;
    };
    const documentId = workspaceSnapshot.content.activeDocumentId;
    const publicId = workspaceSnapshot.documentPublicIds[documentId];
    const initialResponse = await contextA.request.get(
      `/api/documents/${encodeURIComponent(publicId)}`,
    );
    expect(initialResponse.ok()).toBe(true);
    const initial = await initialResponse.json() as {
      document: {
        blocks: Array<Record<string, unknown>>;
        id: string;
        title: string;
        updatedAt: number;
      };
      revision: number;
    };

    const pageB = await contextB.newPage();
    await pageB.goto(`/documents/${encodeURIComponent(publicId)}`);
    const editorB = pageB.getByLabel("块内容").first();
    await expect(editorB).toBeVisible();

    const serverDocument = {
      ...initial.document,
      blocks: initial.document.blocks.map((block, index) => index === 0
        ? { ...block, content: "A server update", richText: null, updatedAt: Date.now() }
        : block),
      updatedAt: Date.now(),
    };
    const firstSave = await contextA.request.put(
      `/api/documents/${encodeURIComponent(publicId)}`,
      {
        data: {
          document: serverDocument,
          expectedRevision: initial.revision,
          requestId: `m9-a-${Date.now()}`,
        },
      },
    );
    expect(firstSave.ok()).toBe(true);
    const persistedAfterFirstSave = await contextB.request.get(
      `/api/documents/${encodeURIComponent(publicId)}`,
    );
    expect(await persistedAfterFirstSave.json()).toMatchObject({
      document: { blocks: [expect.objectContaining({ content: "A server update" })] },
    });

    const staleSave = pageB.waitForResponse((response) => (
      response.request().method() === "PUT"
      && new URL(response.url()).pathname === `/api/documents/${encodeURIComponent(publicId)}`
      && response.status() === 409
    ));
    await editorB.fill("B local unsaved update");
    await staleSave;
    await expect(editorB).toHaveText("B local unsaved update");
    const persistedAfterConflict = await contextB.request.get(
      `/api/documents/${encodeURIComponent(publicId)}`,
    );
    expect(await persistedAfterConflict.json()).toMatchObject({
      document: { blocks: [expect.objectContaining({ content: "A server update" })] },
    });

    const reloadDocument = pageB.waitForResponse((response) => (
      response.request().method() === "GET"
      && new URL(response.url()).pathname === `/api/documents/${encodeURIComponent(publicId)}`
    ));
    await pageB.goto(`/documents/${encodeURIComponent(publicId)}`, {
      timeout: 15_000,
      waitUntil: "domcontentloaded",
    });
    expect(await (await reloadDocument).json()).toMatchObject({
      document: { blocks: [expect.objectContaining({ content: "A server update" })] },
    });
    await expect(pageB.getByLabel("块内容").first()).toHaveText("A server update");
  } finally {
    await contextA.close();
    await contextB.close();
  }
});
