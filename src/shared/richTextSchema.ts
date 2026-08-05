import { Schema } from "prosemirror-model";

export const richTextSchema = new Schema({
  nodes: {
    doc: { content: "block+" },
    paragraph: { content: "inline*", group: "block" },
    text: { group: "inline" },
    hardBreak: { atom: true, group: "inline", inline: true },
    mention: {
      atom: true,
      attrs: { kind: { default: "person" }, label: { default: "" }, targetId: { default: "" } },
      group: "inline",
      inline: true,
    },
  },
  marks: {
    bold: {},
    code: {},
    italic: {},
    link: { attrs: { href: {} }, excludes: "", inclusive: false },
    strike: {},
  },
});
