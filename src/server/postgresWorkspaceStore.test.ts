import type { Pool } from "pg";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createRichTextFromPlainText, type RichTextDocument } from "../shared/richText";
import { changeBlockType, updateBlockRichText } from "../features/editor/model/documentOperations";
import { createDefaultWorkspace, createWorkspaceDocument } from "../features/editor/model/workspaceOperations";
import { createPgMemPool } from "../test/pgMemDatabase";
import { migrateDatabase } from "./database/migrations";
import {
  PostgresWorkspaceStore,
  WorkspaceNotFoundError,
  WorkspacePermissionError,
} from "./postgresWorkspaceStore";

describe("PostgresWorkspaceStore", () => {
  let pool: Pool;
  let store: PostgresWorkspaceStore;

  beforeEach(async () => {
    pool = createPgMemPool();
    await migrateDatabase(pool);
    store = new PostgresWorkspaceStore(pool, {
      idFactory: () => "workspace-test",
      now: () => 3000,
    });
  });

  afterEach(async () => {
    await pool.end();
  });

  it("provisions one persisted blank document for a new personal workspace", async () => {
    await seedUser(pool, "owner-1", "owner@example.com", "林夏");

    await store.ensurePersonalWorkspace("owner-1", "林夏的工作区");
    await store.ensurePersonalWorkspace("owner-1", "林夏的工作区");

    await expect(store.loadWorkspace("owner-1", "workspace-test")).resolves.toMatchObject({
      summary: { role: "owner" },
      content: {
        documents: [
          {
            blocks: [expect.objectContaining({ content: "", type: "paragraph" })],
            title: "未命名文档",
          },
        ],
      },
    });
    expect(await countRows(pool, "editor_documents")).toBe(1);
    expect(await countRows(pool, "editor_blocks")).toBe(1);
    await expect(pool.query(
      "SELECT rich_text FROM editor_blocks WHERE workspace_id = $1",
      ["workspace-test"],
    )).resolves.toMatchObject({
      rows: [{ rich_text: createRichTextFromPlainText("") }],
    });
    await expect(pool.query(
      `SELECT created_by, public_id
       FROM editor_documents
       WHERE workspace_id = $1`,
      ["workspace-test"],
    )).resolves.toMatchObject({
      rows: [{
        created_by: "owner-1",
        public_id: expect.stringMatching(/^document-/),
      }],
    });
  });

  it("round-trips structured rich text through a workspace save", async () => {
    await seedUser(pool, "owner-1", "owner@example.com", "Owner");
    await store.ensurePersonalWorkspace("owner-1", "Owner workspace");
    const loaded = await store.loadWorkspace("owner-1", "workspace-test");
    const document = loaded.content.documents[0];
    const richText: RichTextDocument = {
      content: [{
        content: [{ marks: [{ type: "italic" as const }], text: "Workspace rich text", type: "text" as const }],
        type: "paragraph" as const,
      }],
      type: "doc" as const,
    };
    const updatedDocument = updateBlockRichText(document, document.blocks[0].id, {
      content: "Workspace rich text",
      richText,
    }, 4000);

    await store.saveWorkspace("owner-1", "workspace-test", {
      ...loaded.content,
      documents: [updatedDocument],
      updatedAt: 4000,
    });

    await expect(store.loadWorkspace("owner-1", "workspace-test")).resolves.toMatchObject({
      content: { documents: [{ blocks: [expect.objectContaining({ richText })] }] },
    });
  });

  it("round-trips heading levels through PostgreSQL", async () => {
    await seedUser(pool, "owner-1", "owner@example.com", "林夏");
    await store.ensurePersonalWorkspace("owner-1", "林夏的工作区");
    const workspace = createDefaultWorkspace(1000);
    const document = workspace.documents[0];
    const headingDocument = changeBlockType(document, document.blocks[0].id, "heading", 2000, { headingLevel: 4 });

    await store.saveWorkspace("owner-1", "workspace-test", {
      ...workspace,
      documents: [headingDocument],
      updatedAt: 2000,
    });

    await expect(store.loadWorkspace("owner-1", "workspace-test")).resolves.toMatchObject({
      content: {
        documents: [
          {
            blocks: [expect.objectContaining({ headingLevel: 4, type: "heading" })],
          },
        ],
      },
    });
  });

  it("preserves a document author when another editor saves the workspace", async () => {
    await seedUser(pool, "owner-1", "owner@example.com", "Owner");
    await seedUser(pool, "editor-1", "editor@example.com", "Editor");
    await store.ensurePersonalWorkspace("owner-1", "Owner workspace");
    await seedMembership(pool, "workspace-test", "editor-1", "editor", 2000);
    const workspace = await store.loadWorkspace("owner-1", "workspace-test");

    await store.saveWorkspace("editor-1", "workspace-test", {
      ...workspace.content,
      documents: workspace.content.documents.map((document) => ({
        ...document,
        title: "Edited by another member",
        updatedAt: 4000,
      })),
      updatedAt: 4000,
    });

    await expect(pool.query(
      `SELECT created_by, public_id
       FROM editor_documents
       WHERE workspace_id = $1`,
      ["workspace-test"],
    )).resolves.toMatchObject({
      rows: [{
        created_by: "owner-1",
        public_id: expect.stringMatching(/^document-/),
      }],
    });
  });

  it("preserves an existing document revision during a legacy workspace save", async () => {
    await seedUser(pool, "owner-1", "owner@example.com", "Owner");
    await store.ensurePersonalWorkspace("owner-1", "Owner workspace");
    const workspace = await store.loadWorkspace("owner-1", "workspace-test");
    const documentId = workspace.content.documents[0].id;

    await pool.query(
      `UPDATE editor_documents
       SET revision = 7
       WHERE workspace_id = $1 AND id = $2`,
      ["workspace-test", documentId],
    );

    await store.saveWorkspace("owner-1", "workspace-test", workspace.content);

    await expect(pool.query(
      `SELECT revision
       FROM editor_documents
       WHERE workspace_id = $1 AND id = $2`,
      ["workspace-test", documentId],
    )).resolves.toMatchObject({ rows: [{ revision: 7 }] });
  });

  it("omits an ungranted private document from a workspace member snapshot", async () => {
    await seedUser(pool, "owner-1", "owner@example.com", "Owner");
    await seedUser(pool, "editor-1", "editor@example.com", "Editor");
    await store.ensurePersonalWorkspace("owner-1", "Owner workspace");
    await seedMembership(pool, "workspace-test", "editor-1", "editor", 2000);
    const workspace = await store.loadWorkspace("owner-1", "workspace-test");
    const privateDocument = createWorkspaceDocument(
      workspace.content,
      2000,
      "Private budget",
    );

    await store.saveWorkspace("owner-1", "workspace-test", privateDocument);
    const privateDocumentId = privateDocument.documents.find(
      (document) => document.title === "Private budget",
    )!.id;
    await pool.query(
      `UPDATE editor_documents
       SET access_mode = 'private'
       WHERE workspace_id = $1 AND id = $2`,
      ["workspace-test", privateDocumentId],
    );

    const editorWorkspace = await store.loadWorkspace("editor-1", "workspace-test");
    expect(editorWorkspace.content.documents).not.toEqual(
      expect.arrayContaining([expect.objectContaining({ title: "Private budget" })]),
    );
    expect(editorWorkspace.documentPublicIds).not.toHaveProperty(privateDocumentId);
  });

  it("returns public ids for documents that are visible in a workspace snapshot", async () => {
    await seedUser(pool, "owner-1", "owner@example.com", "Owner");
    await store.ensurePersonalWorkspace("owner-1", "Owner workspace");

    const workspace = await store.loadWorkspace("owner-1", "workspace-test");
    const documentId = workspace.content.activeDocumentId;

    expect(workspace.documentPublicIds).toEqual({
      [documentId]: expect.stringMatching(/^document-/),
    });
  });

  it("lists every accessible workspace with the selected workspace first", async () => {
    await seedUser(pool, "owner-1", "owner@example.com", "Owner");
    await seedUser(pool, "owner-2", "second@example.com", "Second owner");
    let workspaceSequence = 0;
    const multiWorkspaceStore = new PostgresWorkspaceStore(pool, {
      idFactory: () => `workspace-${++workspaceSequence}`,
      now: () => 3000 + workspaceSequence,
    });
    await multiWorkspaceStore.ensurePersonalWorkspace("owner-1", "Owner workspace");
    await multiWorkspaceStore.ensurePersonalWorkspace("owner-2", "Second workspace");
    await seedMembership(pool, "workspace-2", "owner-1", "editor", 3000);

    await expect(multiWorkspaceStore.listWorkspaces("owner-1")).resolves.toEqual({
      currentWorkspaceId: "workspace-1",
      workspaces: [
        expect.objectContaining({ id: "workspace-1", name: "Owner workspace", role: "owner" }),
        expect.objectContaining({ id: "workspace-2", name: "Second workspace", role: "editor" }),
      ],
    });
  });

  it("excludes deleted workspaces from the catalog and access lookups", async () => {
    await seedUser(pool, "owner-1", "owner@example.com", "Owner");
    await seedUser(pool, "owner-2", "second@example.com", "Second owner");
    let workspaceSequence = 0;
    const multiWorkspaceStore = new PostgresWorkspaceStore(pool, {
      idFactory: () => `workspace-${++workspaceSequence}`,
      now: () => 3000 + workspaceSequence,
    });
    await multiWorkspaceStore.ensurePersonalWorkspace("owner-1", "Owner workspace");
    await multiWorkspaceStore.ensurePersonalWorkspace("owner-2", "Second workspace");
    await seedMembership(pool, "workspace-2", "owner-1", "editor", 3000);
    await pool.query(
      `UPDATE editor_workspaces
       SET deleted_at = $1, deleted_by = $2, purge_after = $3
       WHERE id = $4`,
      [1000, "owner-1", 604_801_000, "workspace-1"],
    );

    await expect(multiWorkspaceStore.listWorkspaces("owner-1")).resolves.toMatchObject({
      currentWorkspaceId: "workspace-2",
      workspaces: [expect.objectContaining({ id: "workspace-2" })],
    });
    await expect(
      multiWorkspaceStore.getWorkspaceAccess("owner-1", "workspace-1"),
    ).resolves.toBeNull();
  });

  it("reports a deleted workspace only to a retained member", async () => {
    await seedUser(pool, "owner-1", "owner@example.com", "Owner");
    await seedUser(pool, "stranger-1", "stranger@example.com", "Stranger");
    await store.ensurePersonalWorkspace("owner-1", "Owner workspace");
    await pool.query(
      `UPDATE editor_workspaces
       SET deleted_at = $1, deleted_by = $2, purge_after = $3
       WHERE id = $4`,
      [1000, "owner-1", 604_801_000, "workspace-test"],
    );

    await expect(store.loadWorkspace("owner-1", "workspace-test"))
      .rejects.toMatchObject({ code: "workspace_deleted" });
    await expect(store.loadWorkspace("stranger-1", "workspace-test"))
      .rejects.toBeInstanceOf(WorkspaceNotFoundError);
  });

  it("creates, selects, and renames explicitly scoped workspaces", async () => {
    await seedUser(pool, "owner-1", "owner@example.com", "Owner");
    await seedUser(pool, "editor-1", "editor@example.com", "Editor");
    let workspaceSequence = 0;
    const multiWorkspaceStore = new PostgresWorkspaceStore(pool, {
      idFactory: () => `workspace-${++workspaceSequence}`,
      now: () => 3000 + workspaceSequence,
    });
    await multiWorkspaceStore.ensurePersonalWorkspace("owner-1", "Owner workspace");
    await multiWorkspaceStore.ensurePersonalWorkspace("editor-1", "Editor workspace");

    const created = await multiWorkspaceStore.createWorkspace("owner-1", "  产品团队  ");
    expect(created.summary).toMatchObject({
      id: "workspace-3",
      name: "产品团队",
      role: "owner",
    });
    expect(created.content.documents).toHaveLength(1);
    expect((await multiWorkspaceStore.listWorkspaces("owner-1")).currentWorkspaceId).toBe("workspace-3");

    await seedMembership(pool, "workspace-3", "editor-1", "editor", 3000);
    await expect(
      multiWorkspaceStore.renameWorkspace("editor-1", "workspace-3", "越权名称"),
    ).rejects.toBeInstanceOf(WorkspacePermissionError);

    await expect(
      multiWorkspaceStore.renameWorkspace("owner-1", "workspace-3", "研发中心"),
    ).resolves.toMatchObject({ id: "workspace-3", name: "研发中心", role: "owner" });
    await expect(
      multiWorkspaceStore.selectWorkspace("owner-1", "workspace-1"),
    ).resolves.toMatchObject({ summary: { id: "workspace-1" } });
    expect((await multiWorkspaceStore.listWorkspaces("owner-1")).currentWorkspaceId).toBe("workspace-1");
    await expect(
      multiWorkspaceStore.loadWorkspace("owner-1", "missing-workspace"),
    ).rejects.toBeInstanceOf(WorkspaceNotFoundError);
  });

  it("loads a separate active document preference for each workspace member", async () => {
    await seedUser(pool, "owner-1", "owner@example.com", "Owner");
    await seedUser(pool, "editor-1", "editor@example.com", "Editor");
    await store.ensurePersonalWorkspace("owner-1", "Shared workspace");
    const workspace = createWorkspaceDocument(
      createDefaultWorkspace(1000),
      2000,
      "Second document",
    );
    workspace.activeDocumentId = workspace.documents[0].id;
    await store.saveWorkspace("owner-1", "workspace-test", workspace);
    await seedMembership(pool, "workspace-test", "editor-1", "editor", 3000);
    await store.loadWorkspace("editor-1", "workspace-test");
    await pool.query(
      `UPDATE workspace_document_preferences
       SET active_document_id = $1
       WHERE user_id = $2 AND workspace_id = $3`,
      [workspace.documents[1].id, "editor-1", "workspace-test"],
    );

    await expect(store.loadWorkspace("owner-1", "workspace-test")).resolves.toMatchObject({
      content: { activeDocumentId: workspace.documents[0].id },
      summary: { id: "workspace-test", role: "owner" },
    });
    await expect(store.loadWorkspace("editor-1", "workspace-test")).resolves.toMatchObject({
      content: { activeDocumentId: workspace.documents[1].id },
      summary: { id: "workspace-test", role: "editor" },
    });
  });

  it("saves only the explicitly requested workspace without changing the selection", async () => {
    await seedUser(pool, "owner-1", "owner@example.com", "Owner");
    await seedUser(pool, "owner-2", "second@example.com", "Second owner");
    let workspaceSequence = 0;
    const multiWorkspaceStore = new PostgresWorkspaceStore(pool, {
      idFactory: () => `workspace-${++workspaceSequence}`,
      now: () => 3000 + workspaceSequence,
    });
    await multiWorkspaceStore.ensurePersonalWorkspace("owner-1", "Owner workspace");
    await multiWorkspaceStore.ensurePersonalWorkspace("owner-2", "Second workspace");
    await seedMembership(pool, "workspace-2", "owner-1", "editor", 3000);
    const secondWorkspace = await multiWorkspaceStore.loadWorkspace("owner-1", "workspace-2");
    const updatedContent = {
      ...secondWorkspace.content,
      documents: secondWorkspace.content.documents.map((document) => ({
        ...document,
        title: "Updated second workspace",
      })),
      updatedAt: 5000,
    };

    await multiWorkspaceStore.saveWorkspace("owner-1", "workspace-2", updatedContent);

    await expect(multiWorkspaceStore.loadWorkspace("owner-1", "workspace-1")).resolves.toMatchObject({
      content: { documents: [expect.objectContaining({ title: "未命名文档" })] },
    });
    await expect(multiWorkspaceStore.loadWorkspace("owner-1", "workspace-2")).resolves.toMatchObject({
      content: { documents: [expect.objectContaining({ title: "Updated second workspace" })] },
    });
    expect((await multiWorkspaceStore.listWorkspaces("owner-1")).currentWorkspaceId).toBe("workspace-1");
  });

  it("resolves access only when the explicit workspace and document both match", async () => {
    await seedUser(pool, "owner-1", "owner@example.com", "Owner");
    await seedUser(pool, "owner-2", "second@example.com", "Second owner");
    let workspaceSequence = 0;
    const multiWorkspaceStore = new PostgresWorkspaceStore(pool, {
      idFactory: () => `workspace-${++workspaceSequence}`,
      now: () => 3000 + workspaceSequence,
    });
    await multiWorkspaceStore.ensurePersonalWorkspace("owner-1", "Owner workspace");
    await multiWorkspaceStore.ensurePersonalWorkspace("owner-2", "Second workspace");
    await seedMembership(pool, "workspace-2", "owner-1", "editor", 3000);
    const secondWorkspace = await multiWorkspaceStore.loadWorkspace("owner-1", "workspace-2");
    const secondDocumentId = secondWorkspace.content.activeDocumentId;

    await expect(multiWorkspaceStore.getWorkspaceAccess("owner-1", "workspace-1")).resolves.toEqual({
      role: "owner",
      workspaceId: "workspace-1",
    });
    await expect(multiWorkspaceStore.getWorkspaceAccess("owner-1", "workspace-2")).resolves.toEqual({
      role: "editor",
      workspaceId: "workspace-2",
    });
    await expect(multiWorkspaceStore.getWorkspaceAccess("owner-1", "missing-workspace")).resolves.toBeNull();
    await expect(
      multiWorkspaceStore.getDocumentAccess("owner-1", "workspace-2", secondDocumentId),
    ).resolves.toEqual({ role: "editor", workspaceId: "workspace-2" });
    await expect(
      multiWorkspaceStore.getDocumentAccess("owner-1", "workspace-1", secondDocumentId),
    ).resolves.toBeNull();
  });

  it("persists and restores a normalized workspace without losing block data", async () => {
    await seedUser(pool, "owner-1", "owner@example.com", "林夏");
    await store.ensurePersonalWorkspace("owner-1", "林夏的工作区");
    const workspace = createWorkspaceDocument(createDefaultWorkspace(1000), 2000, "数据库文档");
    workspace.documents[0].blocks[0] = {
      ...workspace.documents[0].blocks[0],
      content: "```vega\n{\"mark\": \"bar\"}\n```",
      data: { flavor: "unknownExtension", kind: "markdown", language: "vega" },
      richText: null,
      type: "markdown",
    };
    workspace.documents[0].blocks[0].comments = [
      {
        author: "林夏",
        body: "数据库评论",
        createdAt: 1500,
        id: "comment-database-test",
        resolved: false,
        time: "刚刚",
      },
    ];

    const saved = await store.saveWorkspace("owner-1", "workspace-test", workspace);
    const loaded = await store.loadWorkspace("owner-1", "workspace-test");

    expect(saved).toEqual(workspace);
    expect(loaded).toMatchObject({
      content: workspace,
      summary: { id: "workspace-test", role: "owner" },
    });
    expect(loaded.content.documents[0].blocks[0]).toMatchObject({
      content: workspace.documents[0].blocks[0].content,
      data: workspace.documents[0].blocks[0].data,
      richText: null,
      type: "markdown",
    });

    const tableCounts = await Promise.all([
      countRows(pool, "editor_documents"),
      countRows(pool, "editor_blocks"),
      countRows(pool, "block_comments"),
    ]);
    expect(tableCounts[0]).toBe(workspace.documents.length);
    expect(tableCounts[1]).toBe(workspace.documents.reduce((total, document) => total + document.blocks.length, 0));
    expect(tableCounts[2]).toBeGreaterThan(0);
  });

  it("replaces removed documents and blocks in the same transaction", async () => {
    await seedUser(pool, "owner-1", "owner@example.com", "林夏");
    await store.ensurePersonalWorkspace("owner-1", "林夏的工作区");
    const initialWorkspace = createWorkspaceDocument(createDefaultWorkspace(1000), 2000, "待删除文档");
    await store.saveWorkspace("owner-1", "workspace-test", initialWorkspace);

    const remainingDocument = initialWorkspace.documents[0];
    const nextWorkspace = {
      activeDocumentId: remainingDocument.id,
      documents: [{ ...remainingDocument, blocks: remainingDocument.blocks.slice(0, 2) }],
      updatedAt: 4000,
    };

    await store.saveWorkspace("owner-1", "workspace-test", nextWorkspace);

    expect(await store.loadWorkspace("owner-1", "workspace-test")).toMatchObject({
      content: nextWorkspace,
    });
    expect(await countRows(pool, "editor_documents")).toBe(1);
    expect(await countRows(pool, "editor_blocks")).toBe(nextWorkspace.documents[0].blocks.length);
  });

  it("allows viewers to read but rejects workspace writes", async () => {
    await seedUser(pool, "owner-1", "owner@example.com", "林夏");
    await seedUser(pool, "viewer-1", "viewer@example.com", "访客");
    await store.ensurePersonalWorkspace("owner-1", "林夏的工作区");
    const workspace = createDefaultWorkspace(1000);
    await store.saveWorkspace("owner-1", "workspace-test", workspace);
    await seedMembership(pool, "workspace-test", "viewer-1", "viewer", 3000);

    await expect(store.loadWorkspace("viewer-1", "workspace-test")).resolves.toMatchObject({
      content: workspace,
      summary: { role: "viewer" },
    });
    await expect(
      store.saveWorkspace("viewer-1", "workspace-test", workspace),
    ).rejects.toBeInstanceOf(WorkspacePermissionError);
  });

  it("lets editors write shared workspaces", async () => {
    await seedUser(pool, "owner-1", "owner@example.com", "林夏");
    await seedUser(pool, "editor-1", "editor@example.com", "周宁");
    await store.ensurePersonalWorkspace("owner-1", "团队知识库");

    await seedMembership(pool, "workspace-test", "editor-1", "editor", 3000);
    await expect(
      store.saveWorkspace("editor-1", "workspace-test", createDefaultWorkspace(5000)),
    ).resolves.toBeDefined();
  });

  it("rejects history access when workspace and resource ids do not match", async () => {
    await seedUser(pool, "owner-1", "owner@example.com", "Owner");
    let workspaceSequence = 0;
    const scopedStore = new PostgresWorkspaceStore(pool, {
      idFactory: () => `workspace-${++workspaceSequence}`,
      now: () => 3000 + workspaceSequence,
    });
    await scopedStore.ensurePersonalWorkspace("owner-1", "Workspace A");
    const workspaceA = createDefaultWorkspace(1000);
    await scopedStore.saveWorkspace("owner-1", "workspace-1", workspaceA);
    await scopedStore.createWorkspace("owner-1", "Workspace B");

    await expect(
      scopedStore.listDocumentVersions("owner-1", "workspace-2", workspaceA.activeDocumentId),
    ).rejects.toBeInstanceOf(WorkspaceNotFoundError);
  });

  it("preserves another member's active document until the document is removed", async () => {
    await seedUser(pool, "owner-1", "owner@example.com", "Owner");
    await seedUser(pool, "editor-1", "editor@example.com", "Editor");
    await store.ensurePersonalWorkspace("owner-1", "Shared workspace");
    const workspace = createWorkspaceDocument(
      createDefaultWorkspace(1000),
      2000,
      "Second document",
    );
    await store.saveWorkspace("owner-1", "workspace-test", workspace);
    await seedMembership(pool, "workspace-test", "editor-1", "editor", 3000);
    await store.loadWorkspace("editor-1", "workspace-test");
    const memberActiveDocumentId = workspace.documents[1].id;
    await pool.query(
      `UPDATE workspace_document_preferences
       SET active_document_id = $1
       WHERE user_id = $2 AND workspace_id = $3`,
      [memberActiveDocumentId, "editor-1", "workspace-test"],
    );

    await store.saveWorkspace("owner-1", "workspace-test", {
      ...workspace,
      updatedAt: 3000,
    });

    const memberPreference = await pool.query(
      `SELECT active_document_id
       FROM workspace_document_preferences
       WHERE user_id = $1 AND workspace_id = $2`,
      ["editor-1", "workspace-test"],
    );
    expect(memberPreference.rows).toEqual([{
      active_document_id: memberActiveDocumentId,
    }]);

    await store.saveWorkspace("owner-1", "workspace-test", {
      activeDocumentId: workspace.documents[0].id,
      documents: [workspace.documents[0]],
      updatedAt: 4000,
    });

    const preferenceAfterRemoval = await pool.query(
      `SELECT active_document_id
       FROM workspace_document_preferences
       WHERE user_id = $1 AND workspace_id = $2`,
      ["editor-1", "workspace-test"],
    );
    expect(preferenceAfterRemoval.rows).toEqual([{
      active_document_id: null,
    }]);
  });

  it("resolves document-specific workspace access for collaboration", async () => {
    await seedUser(pool, "owner-1", "owner@example.com", "林夏");
    await seedUser(pool, "editor-1", "editor@example.com", "周宁");
    await store.ensurePersonalWorkspace("owner-1", "团队知识库");
    const workspace = createDefaultWorkspace(1000);
    await store.saveWorkspace("owner-1", "workspace-test", workspace);
    await seedMembership(pool, "workspace-test", "editor-1", "editor", 3000);

    await expect(
      store.getDocumentAccess("editor-1", "workspace-test", workspace.activeDocumentId),
    ).resolves.toEqual({
      role: "editor",
      workspaceId: "workspace-test",
    });
    await expect(
      store.getDocumentAccess("editor-1", "workspace-test", "missing-document"),
    ).resolves.toBeNull();
  });

  it("isolates identical document and block ids across different workspaces", async () => {
    await seedUser(pool, "owner-1", "owner@example.com", "林夏");
    await seedUser(pool, "owner-2", "second@example.com", "周宁");
    let workspaceSequence = 0;
    const isolatedStore = new PostgresWorkspaceStore(pool, {
      idFactory: () => `isolated-workspace-${++workspaceSequence}`,
      now: () => 3000 + workspaceSequence,
    });
    await isolatedStore.ensurePersonalWorkspace("owner-1", "工作区一");
    await isolatedStore.ensurePersonalWorkspace("owner-2", "工作区二");
    const sharedIdsWorkspace = createDefaultWorkspace(1000);

    await isolatedStore.saveWorkspace("owner-1", "isolated-workspace-1", sharedIdsWorkspace);
    await isolatedStore.saveWorkspace("owner-2", "isolated-workspace-2", {
      ...sharedIdsWorkspace,
      documents: sharedIdsWorkspace.documents.map((document) => ({ ...document, title: "第二个工作区" })),
      updatedAt: 2000,
    });

    await expect(
      isolatedStore.loadWorkspace("owner-1", "isolated-workspace-1"),
    ).resolves.toMatchObject({
      content: { documents: [expect.objectContaining({ title: "未命名文档" })] },
    });
    await expect(
      isolatedStore.loadWorkspace("owner-2", "isolated-workspace-2"),
    ).resolves.toMatchObject({
      content: { documents: [expect.objectContaining({ title: "第二个工作区" })] },
    });
  });

  it("stores deduplicated document versions and restores an earlier snapshot", async () => {
    await seedUser(pool, "owner-1", "owner@example.com", "林夏");
    await store.ensurePersonalWorkspace("owner-1", "林夏的工作区");
    const initialWorkspace = createDefaultWorkspace(1000);
    const documentId = initialWorkspace.activeDocumentId;

    await store.saveWorkspace("owner-1", "workspace-test", initialWorkspace);
    await store.saveWorkspace("owner-1", "workspace-test", initialWorkspace);

    const changedWorkspace = {
      ...initialWorkspace,
      documents: initialWorkspace.documents.map((document) => ({
        ...document,
        blocks: document.blocks.map((block, index) =>
          index === 0 ? { ...block, content: "第二版正文", updatedAt: 2000 } : block,
        ),
        title: "第二版标题",
        updatedAt: 2000,
      })),
      updatedAt: 2000,
    };
    await store.saveWorkspace("owner-1", "workspace-test", changedWorkspace);

    const versions = await store.listDocumentVersions("owner-1", "workspace-test", documentId);

    expect(versions).toHaveLength(2);
    expect(versions.map((version) => version.title)).toEqual(["第二版标题", "未命名文档"]);

    const restored = await store.restoreDocumentVersion(
      "owner-1",
      "workspace-test",
      documentId,
      versions[1].id,
    );

    expect(restored.title).toBe("未命名文档");
    await expect(store.loadWorkspace("owner-1", "workspace-test")).resolves.toMatchObject({
      content: {
        documents: [expect.objectContaining({ title: "未命名文档" })],
      },
    });
  });

  it("allows viewers to list versions but rejects restoring them", async () => {
    await seedUser(pool, "owner-1", "owner@example.com", "林夏");
    await seedUser(pool, "viewer-1", "viewer@example.com", "访客");
    await store.ensurePersonalWorkspace("owner-1", "林夏的工作区");
    const workspace = createDefaultWorkspace(1000);
    await store.saveWorkspace("owner-1", "workspace-test", workspace);
    await seedMembership(pool, "workspace-test", "viewer-1", "viewer", 3000);
    const versions = await store.listDocumentVersions(
      "viewer-1",
      "workspace-test",
      workspace.activeDocumentId,
    );

    expect(versions).toHaveLength(1);
    await expect(
      store.restoreDocumentVersion(
        "viewer-1",
        "workspace-test",
        workspace.activeDocumentId,
        versions[0].id,
      ),
    ).rejects.toBeInstanceOf(WorkspacePermissionError);
  });
});

async function seedUser(pool: Pool, id: string, email: string, displayName: string) {
  await pool.query(
    "INSERT INTO app_users (id, email, display_name, created_at) VALUES ($1, $2, $3, $4)",
    [id, email, displayName, 1000],
  );
}

async function seedMembership(
  pool: Pool,
  workspaceId: string,
  userId: string,
  role: "owner" | "editor" | "viewer",
  createdAt: number,
) {
  await pool.query(
    `INSERT INTO workspace_members (workspace_id, user_id, role, created_at)
     VALUES ($1, $2, $3, $4)`,
    [workspaceId, userId, role, createdAt],
  );
}

async function countRows(pool: Pool, table: string) {
  const result = await pool.query(`SELECT COUNT(*)::int AS count FROM ${table}`);
  return Number(result.rows[0].count);
}
