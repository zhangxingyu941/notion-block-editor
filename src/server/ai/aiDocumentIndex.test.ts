import { describe, expect, it } from "vitest";
import type { EditorDocument } from "../../features/editor/model/block";
import {
  cosineSimilarity,
  hashAiDocumentChunk,
  normalizeEmbedding,
  projectAiDocumentChunks,
  splitCodePointText,
} from "./aiDocumentIndex";

describe("AI document indexing helpers", () => {
  it("projects text-bearing blocks with document title prefixes and block ranges", () => {
    const chunks = projectAiDocumentChunks(documentFixture());

    expect(chunks).toEqual([
      expect.objectContaining({
        blockId: "block-1",
        chunkOrder: 0,
        endCodePoint: 4,
        startCodePoint: 0,
        text: "项目计划\n第一项😀",
      }),
      expect.objectContaining({
        blockId: "block-2",
        text: "项目计划\n列 A\n完成发布",
      }),
      expect.objectContaining({
        blockId: "block-3",
        text: "项目计划\ngraph TD\nA-->B",
      }),
    ]);
  });

  it("does not split Unicode code points and keeps configured overlap", () => {
    expect(splitCodePointText("a😀bc", 3, 1)).toEqual([
      { endCodePoint: 3, startCodePoint: 0, text: "a😀b" },
      { endCodePoint: 4, startCodePoint: 2, text: "bc" },
    ]);
  });

  it("normalizes finite embeddings and rejects invalid vectors", () => {
    expect(normalizeEmbedding([3, 4])).toEqual([0.6, 0.8]);
    expect(cosineSimilarity([3, 4], [6, 8])).toBe(1);
    expect(cosineSimilarity([1], [1, 0])).toBeNull();
    expect(() => normalizeEmbedding([0, 0])).toThrow("invalid_embedding");
    expect(() => normalizeEmbedding([Number.NaN])).toThrow("invalid_embedding");
  });

  it("creates stable content hashes", () => {
    expect(hashAiDocumentChunk("项目计划")).toBe(hashAiDocumentChunk("项目计划"));
    expect(hashAiDocumentChunk("项目计划")).not.toBe(hashAiDocumentChunk("其他计划"));
  });
});

function documentFixture(): EditorDocument {
  return {
    blocks: [
      {
        assignee: "",
        checked: false,
        children: [],
        comments: [],
        content: "第一项😀",
        createdAt: 1,
        data: null,
        dueDate: "",
        headingLevel: 1,
        id: "block-1",
        parentId: null,
        richText: null,
        status: "unset",
        type: "paragraph",
        updatedAt: 1,
      },
      {
        assignee: "",
        checked: false,
        children: [],
        comments: [],
        content: "",
        createdAt: 1,
        data: {
          columns: [{ id: "column-a", name: "列 A" }],
          kind: "table",
          rows: [{ cells: { "column-a": "完成发布" }, id: "row-1" }],
        },
        dueDate: "",
        headingLevel: 1,
        id: "block-2",
        parentId: null,
        richText: null,
        status: "unset",
        type: "table",
        updatedAt: 1,
      },
      {
        assignee: "",
        checked: false,
        children: [],
        comments: [],
        content: "graph TD\nA-->B",
        createdAt: 1,
        data: { flavor: "mermaid", kind: "markdown", language: "mermaid" },
        dueDate: "",
        headingLevel: 1,
        id: "block-3",
        parentId: null,
        richText: null,
        status: "unset",
        type: "markdown",
        updatedAt: 1,
      },
      {
        assignee: "",
        checked: false,
        children: [],
        comments: [],
        content: "ignore me",
        createdAt: 1,
        data: null,
        dueDate: "",
        headingLevel: 1,
        id: "block-4",
        parentId: null,
        richText: null,
        status: "unset",
        type: "image",
        updatedAt: 1,
      },
    ],
    id: "document-1",
    title: "项目计划",
    updatedAt: 1,
  };
}
