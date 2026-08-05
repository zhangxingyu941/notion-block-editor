import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import { yXmlFragmentToProseMirrorRootNode } from "y-prosemirror";
import { createWorkspaceDocument, createDefaultWorkspace } from "../model/workspaceOperations";
import { materializeDocumentFromYDoc } from "./materializeYjsDocument";
import { applyDocumentToYDoc } from "./yjsDocumentWriter";
import { getBlockCollaborationField } from "./yjsWorkspaceMapping";
import { richTextSchema } from "../../../shared/richTextSchema";
import { createRichTextFromPlainText } from "../../../shared/richText";
import type { EditorDocument } from "../model/block";

describe("applyDocumentToYDoc", () => {
  it("writes a document that materializeDocumentFromYDoc can read back", () => {
    const workspace = createWorkspaceDocument(createDefaultWorkspace(1000), 2000, "AI 提交文档");
    const document = workspace.documents[1];
    const ydoc = new Y.Doc();

    applyDocumentToYDoc(ydoc, document);

    const materialized = materializeDocumentFromYDoc(ydoc, document.id);
    expect(materialized).not.toBeNull();
    expect(materialized?.id).toBe(document.id);
    expect(materialized?.title).toBe(document.title);
    expect(materialized?.blocks).toHaveLength(document.blocks.length);
    expect(materialized?.blocks[0].content).toBe(document.blocks[0].content);
    expect(materialized?.blocks[0].checked).toBe(document.blocks[0].checked);
  });

  it("is idempotent: re-applying the same document does not change the materialized state", () => {
    const workspace = createWorkspaceDocument(createDefaultWorkspace(1000), 2000, "版本恢复");
    const document = workspace.documents[1];
    const ydoc = new Y.Doc();

    applyDocumentToYDoc(ydoc, document);
    const before = Y.encodeStateAsUpdate(ydoc);
    applyDocumentToYDoc(ydoc, document);
    const after = Y.encodeStateAsUpdate(ydoc);

    // 两次 apply 同一文档，Y.Doc 状态等价（无新 update 事件触发）
    expect(after).toEqual(before);
  });

  it("overrides a stale block when a newer updatedAt is applied", () => {
    const workspace = createWorkspaceDocument(createDefaultWorkspace(1000), 2000, "新版本");
    const document = workspace.documents[1];
    const ydoc = new Y.Doc();

    // 先写入一个旧版本（content 不同，updatedAt 更早）
    const staleDocument = {
      ...document,
      title: `${document.title} - 旧`,
      updatedAt: 100,
      blocks: document.blocks.map((block) => ({
        ...block,
        content: "stale content",
        updatedAt: 100,
      })),
    };
    applyDocumentToYDoc(ydoc, staleDocument);

    // 再写入新版本（title 不同 → 结构记录会被覆盖；block content 的 updatedAt 更新）
    applyDocumentToYDoc(ydoc, document);

    const materialized = materializeDocumentFromYDoc(ydoc, document.id);
    expect(materialized?.title).toBe(document.title);
    expect(materialized?.updatedAt).toBe(document.updatedAt);
    expect(materialized?.blocks[0].content).toBe(document.blocks[0].content);
    expect(materialized?.blocks[0].updatedAt).toBeGreaterThanOrEqual(document.blocks[0].updatedAt);
  });

  it("writes the XmlFragment only when overwriteRichText is enabled (server apply path)", () => {
    const workspace = createWorkspaceDocument(createDefaultWorkspace(1000), 2000, "AI 提交文档");
    const document = withMarkedParagraph(workspace.documents[1]);
    const paragraph = document.blocks[0];

    const clientDoc = new Y.Doc();
    applyDocumentToYDoc(clientDoc, document);
    expect(clientDoc.getXmlFragment(getBlockCollaborationField(paragraph.id)).length).toBe(0);

    const serverDoc = new Y.Doc();
    applyDocumentToYDoc(serverDoc, document, { overwriteRichText: true });
    const fragment = serverDoc.getXmlFragment(getBlockCollaborationField(paragraph.id));
    expect(fragment.length).toBeGreaterThan(0);

    const materialized = materializeDocumentFromYDoc(serverDoc, document.id);
    const target = materialized?.blocks[0];
    expect(target?.content).toBe("加粗内容");
    expect(target?.richText?.content[0].content?.[0]).toEqual({
      marks: [{ type: "bold" }],
      text: "加粗内容",
      type: "text",
    });
  });

  it("overwriteRichText is idempotent when the fragment already matches", () => {
    const workspace = createWorkspaceDocument(createDefaultWorkspace(1000), 2000, "版本恢复");
    const document = withMarkedParagraph(workspace.documents[1]);
    const ydoc = new Y.Doc();

    applyDocumentToYDoc(ydoc, document, { overwriteRichText: true });
    const before = Y.encodeStateAsUpdate(ydoc);
    applyDocumentToYDoc(ydoc, document, { overwriteRichText: true });
    const after = Y.encodeStateAsUpdate(ydoc);

    expect(after).toEqual(before);
  });

  it("overwrites an existing fragment when the applied rich text differs", () => {
    const workspace = createWorkspaceDocument(createDefaultWorkspace(1000), 2000, "版本恢复");
    const document = withMarkedParagraph(workspace.documents[1]);
    const paragraph = document.blocks[0];
    const ydoc = new Y.Doc();

    applyDocumentToYDoc(ydoc, document, { overwriteRichText: true });
    const restored = {
      ...document,
      blocks: document.blocks.map((block) => ({
        ...block,
        content: "历史版本",
        richText: createRichTextFromPlainText("历史版本"),
        updatedAt: block.updatedAt + 1,
      })),
    };
    applyDocumentToYDoc(ydoc, restored, { overwriteRichText: true });

    const fragment = ydoc.getXmlFragment(getBlockCollaborationField(paragraph.id));
    expect(yXmlFragmentToProseMirrorRootNode(fragment, richTextSchema).toJSON()).toEqual(
      createRichTextFromPlainText("历史版本"),
    );
  });
});

function withMarkedParagraph(document: EditorDocument): EditorDocument {
  return {
    ...document,
    blocks: document.blocks.map((block) => ({
      ...block,
      content: "加粗内容",
      richText: {
        content: [
          {
            content: [{ marks: [{ type: "bold" }], text: "加粗内容", type: "text" }],
            type: "paragraph",
          },
        ],
        type: "doc",
      },
    })),
  };
}
