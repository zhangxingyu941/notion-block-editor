import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import { prosemirrorJSONToYXmlFragment } from "y-prosemirror";
import { createWorkspaceDocument, createDefaultWorkspace } from "../model/workspaceOperations";
import {
  createBlockContentRecords,
  createDocumentStructureRecord,
  getBlockCollaborationField,
} from "./yjsWorkspaceMapping";
import { richTextSchema } from "../../../shared/richTextSchema";
import { createRichTextFromPlainText } from "../../../shared/richText";
import {
  BLOCK_CONTENT_MAP,
  DOCUMENT_STRUCTURE_MAP,
  materializeDocumentFromYDoc,
} from "./materializeYjsDocument";
import type { DocumentStructureRecord } from "./collaborationTypes";

function seedDocument(ydoc: Y.Doc): string {
  const workspace = createWorkspaceDocument(createDefaultWorkspace(1000), 2000, "协同文档");
  const document = workspace.documents[1];
  const structureMap = ydoc.getMap(DOCUMENT_STRUCTURE_MAP);
  const contentMap = ydoc.getMap(BLOCK_CONTENT_MAP);
  structureMap.set(document.id, createDocumentStructureRecord(document));
  for (const record of createBlockContentRecords(document)) {
    contentMap.set(record.blockId, record);
  }
  return document.id;
}

describe("materializeDocumentFromYDoc", () => {
  it("materializes a synced document back into an EditorDocument", () => {
    const ydoc = new Y.Doc();
    const documentId = seedDocument(ydoc);
    const source = ydoc.getMap<DocumentStructureRecord>(DOCUMENT_STRUCTURE_MAP).get(documentId);
    expect(source).toBeTruthy();

    const materialized = materializeDocumentFromYDoc(ydoc, documentId);

    expect(materialized).not.toBeNull();
    expect(materialized?.id).toBe(documentId);
    expect(materialized?.title).toBe(source?.title);
    expect(materialized?.blocks).toHaveLength(source?.blocks.length ?? 0);
    expect(materialized?.blocks[0].content).toBe(source?.blocks[0].content);
    expect(materialized?.blocks[0].checked).toBe(source?.blocks[0].checked);
  });

  it("returns null when the document was never synced to the structure map", () => {
    const ydoc = new Y.Doc();
    expect(materializeDocumentFromYDoc(ydoc, "document-missing")).toBeNull();
  });

  it("returns null when the content map is empty", () => {
    const ydoc = new Y.Doc();
    const workspace = createWorkspaceDocument(createDefaultWorkspace(1000), 2000, "协同文档");
    const document = workspace.documents[1];
    ydoc.getMap(DOCUMENT_STRUCTURE_MAP).set(document.id, createDocumentStructureRecord(document));
    expect(materializeDocumentFromYDoc(ydoc, document.id)).toBeNull();
  });

  it("overrides block content from the content map when present", () => {
    const ydoc = new Y.Doc();
    const documentId = seedDocument(ydoc);
    const source = ydoc.getMap<DocumentStructureRecord>(DOCUMENT_STRUCTURE_MAP).get(documentId);
    const block = source?.blocks[0];
    expect(block).toBeTruthy();
    ydoc.getMap(BLOCK_CONTENT_MAP).set(block!.id, {
      blockId: block!.id,
      checked: !block!.checked,
      content: "merged content",
      documentId,
      richText: block!.richText,
      updatedAt: block!.updatedAt + 1,
    });

    const materialized = materializeDocumentFromYDoc(ydoc, documentId);
    expect(materialized?.blocks[0].content).toBe("merged content");
    expect(materialized?.blocks[0].checked).toBe(!block!.checked);
  });

  it("restores rich text from the XmlFragment even when the content map holds a stale snapshot", () => {
    const ydoc = new Y.Doc();
    const documentId = seedDocument(ydoc);
    const source = ydoc.getMap<DocumentStructureRecord>(DOCUMENT_STRUCTURE_MAP).get(documentId);
    const block = source?.blocks[0];
    expect(block?.type).toBe("paragraph");
    ydoc.getMap(BLOCK_CONTENT_MAP).set(block!.id, {
      blockId: block!.id,
      checked: block!.checked,
      content: "stale snapshot",
      documentId,
      richText: createRichTextFromPlainText("stale snapshot"),
      updatedAt: block!.updatedAt + 1000,
    });

    const mergedRichText = {
      content: [
        {
          content: [
            { marks: [{ type: "bold" }], text: "字符级合并", type: "text" },
            { attrs: { kind: "person", label: "张三", targetId: "user-1" }, type: "mention" },
          ],
          type: "paragraph",
        },
      ],
      type: "doc",
    };
    prosemirrorJSONToYXmlFragment(
      richTextSchema,
      mergedRichText,
      ydoc.getXmlFragment(getBlockCollaborationField(block!.id)),
    );

    const materialized = materializeDocumentFromYDoc(ydoc, documentId);
    const target = materialized?.blocks[0];
    expect(target?.richText).toEqual(mergedRichText);
    expect(target?.content).toBe("字符级合并@张三");
  });

  it("falls back to the content map record when the XmlFragment is empty", () => {
    const ydoc = new Y.Doc();
    const documentId = seedDocument(ydoc);
    const source = ydoc.getMap<DocumentStructureRecord>(DOCUMENT_STRUCTURE_MAP).get(documentId);
    const block = source?.blocks[0];
    ydoc.getMap(BLOCK_CONTENT_MAP).set(block!.id, {
      blockId: block!.id,
      checked: block!.checked,
      content: "record content",
      documentId,
      richText: createRichTextFromPlainText("record content"),
      updatedAt: block!.updatedAt + 1,
    });

    const materialized = materializeDocumentFromYDoc(ydoc, documentId);
    const target = materialized?.blocks[0];
    expect(target?.content).toBe("record content");
    expect(target?.richText).toEqual(createRichTextFromPlainText("record content"));
  });
});
