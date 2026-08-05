import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import {
  prosemirrorJSONToYXmlFragment,
  yXmlFragmentToProseMirrorRootNode,
} from "y-prosemirror";
import { richTextSchema } from "./richTextSchema";

describe("richTextSchema round trip", () => {
  it("writes and reads a marked paragraph", () => {
    const ydoc = new Y.Doc();
    const fragment = ydoc.getXmlFragment("block-content:block-1");
    const input = {
      content: [
        {
          content: [
            { marks: [{ type: "bold" }], text: "hello", type: "text" },
            { text: " world", type: "text" },
            { type: "hardBreak" },
            { attrs: { kind: "person", label: "张三", targetId: "user-1" }, type: "mention" },
          ],
          type: "paragraph",
        },
      ],
      type: "doc",
    };

    prosemirrorJSONToYXmlFragment(richTextSchema, input, fragment);
    const output = yXmlFragmentToProseMirrorRootNode(fragment, richTextSchema).toJSON();

    expect(output).toEqual(input);
  });

  it("writes and reads a link mark", () => {
    const ydoc = new Y.Doc();
    const fragment = ydoc.getXmlFragment("block-content:block-1");
    const input = {
      content: [
        {
          content: [
            { marks: [{ attrs: { href: "https://example.com" }, type: "link" }], text: "site", type: "text" },
          ],
          type: "paragraph",
        },
      ],
      type: "doc",
    };

    prosemirrorJSONToYXmlFragment(richTextSchema, input, fragment);
    const output = yXmlFragmentToProseMirrorRootNode(fragment, richTextSchema).toJSON();

    expect(output).toEqual(input);
  });
});

