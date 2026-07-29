import { describe, expect, it } from "vitest";
import {
  createAiTextSelectionSnapshot,
  selectionMatchesSource,
} from "./aiTextSelection";

describe("AI text selections", () => {
  it("creates code-point offsets for selections containing astral Unicode", () => {
    expect(createAiTextSelectionSnapshot("block-1", "Alpha😀中Omega", "Alpha", "😀中"))
      .toEqual({
        blockId: "block-1",
        endCodePoint: 7,
        startCodePoint: 5,
        text: "😀中",
      });
  });

  it("matches only the exact current source range", () => {
    const selection = createAiTextSelectionSnapshot("block-1", "hello world", "hello ", "world");

    expect(selectionMatchesSource("hello world", selection)).toBe(true);
    expect(selectionMatchesSource("hello team", selection)).toBe(false);
    expect(selectionMatchesSource("hello world!", selection)).toBe(true);
  });
});
