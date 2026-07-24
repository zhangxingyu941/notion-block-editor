import { describe, expect, it } from "vitest";
import { RichTextValidationError, createRichTextFromPlainText } from "../shared/richText";
import {
  WorkspacePayloadValidationError,
  isDocumentPayload,
  parseDocumentPayload,
} from "./workspacePayload";

describe("document payload validation", () => {
  it("accepts a complete document snapshot", () => {
    expect(isDocumentPayload(documentPayload())).toBe(true);
  });

  it("rejects malformed blocks and invalid timestamps", () => {
    expect(isDocumentPayload({ ...documentPayload(), blocks: [{ id: "block-1" }] })).toBe(false);
    expect(isDocumentPayload({ ...documentPayload(), updatedAt: Number.NaN })).toBe(false);
  });

  it("normalizes rich text and replaces an untrusted plain text projection", () => {
    const payload = documentPayload();
    payload.blocks[0].content = "forged projection";
    payload.blocks[0].richText = {
      content: [{
        content: [{ marks: [{ type: "bold" }], text: "Trusted text", type: "text" }],
        type: "paragraph",
      }],
      type: "doc",
    };

    const parsed = parseDocumentPayload(payload);

    expect(parsed.blocks[0].content).toBe("Trusted text");
    expect(parsed.blocks[0].richText).toEqual(payload.blocks[0].richText);
  });

  it("upgrades a legacy text block without rich text", () => {
    const parsed = parseDocumentPayload(documentPayload());

    expect(parsed.blocks[0].richText).toEqual(createRichTextFromPlainText("Document body"));
  });

  it("rejects unsafe rich text and rich text on non-text blocks", () => {
    const unsafe = documentPayload();
    unsafe.blocks[0].richText = {
      content: [{
        content: [{
          marks: [{ attrs: { href: "javascript:alert(1)" }, type: "link" }],
          text: "unsafe",
          type: "text",
        }],
        type: "paragraph",
      }],
      type: "doc",
    };
    const code = documentPayload();
    code.blocks[0].type = "code";
    code.blocks[0].richText = createRichTextFromPlainText("code");

    expect(() => parseDocumentPayload(unsafe)).toThrow(RichTextValidationError);
    expect(() => parseDocumentPayload(code)).toThrow(RichTextValidationError);
  });

  it("accepts complete markdown block data and rejects malformed variants", () => {
    const markdown = documentPayload();
    markdown.blocks[0] = {
      ...markdown.blocks[0],
      content: "---\ntitle: Demo\n---",
      data: { flavor: "frontmatter", kind: "markdown", language: "" },
      richText: null,
      type: "markdown",
    };

    expect(parseDocumentPayload(markdown).blocks[0]).toMatchObject({
      content: "---\ntitle: Demo\n---",
      data: { flavor: "frontmatter", kind: "markdown", language: "" },
      richText: null,
      type: "markdown",
    });

    const missingFlavor = structuredClone(markdown);
    delete (missingFlavor.blocks[0].data as Record<string, unknown>).flavor;
    const invalidLanguage = structuredClone(markdown);
    (invalidLanguage.blocks[0].data as Record<string, unknown>).language = 1;
    const missingData = structuredClone(markdown);
    missingData.blocks[0].data = null;
    const mismatchedType = structuredClone(markdown);
    mismatchedType.blocks[0].type = "paragraph";

    expect(() => parseDocumentPayload(missingFlavor)).toThrow(WorkspacePayloadValidationError);
    expect(() => parseDocumentPayload(invalidLanguage)).toThrow(WorkspacePayloadValidationError);
    expect(() => parseDocumentPayload(missingData)).toThrow(WorkspacePayloadValidationError);
    expect(() => parseDocumentPayload(mismatchedType)).toThrow(WorkspacePayloadValidationError);
  });
});

function documentPayload(): {
  blocks: Array<Record<string, unknown>>;
  id: string;
  title: string;
  updatedAt: number;
} {
  return {
    blocks: [
      {
        assignee: "editor-1",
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
      },
    ],
    id: "document-1",
    title: "Private document",
    updatedAt: 1000,
  };
}
