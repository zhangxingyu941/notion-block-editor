export interface AiTextSelectionSnapshot {
  blockId: string;
  endCodePoint: number;
  startCodePoint: number;
  text: string;
}

export interface AiTextEditorController {
  replaceIfCurrent(selection: AiTextSelectionSnapshot, result: string): boolean;
}

export interface AiGenerationBaseline {
  documentRevision: number;
  documentUpdatedAt: number;
}

export function createAiTextSelectionSnapshot(
  blockId: string,
  source: string,
  beforeSelection: string,
  selectedText: string,
): AiTextSelectionSnapshot | null {
  if (!blockId || !selectedText || !source.startsWith(beforeSelection + selectedText)) {
    return null;
  }
  const startCodePoint = Array.from(beforeSelection).length;
  return {
    blockId,
    endCodePoint: startCodePoint + Array.from(selectedText).length,
    startCodePoint,
    text: selectedText,
  };
}

export function selectionMatchesSource(source: string, selection: AiTextSelectionSnapshot) {
  const characters = Array.from(source);
  if (selection.startCodePoint < 0
    || selection.endCodePoint <= selection.startCodePoint
    || selection.endCodePoint > characters.length) {
    return false;
  }
  return characters.slice(selection.startCodePoint, selection.endCodePoint).join("") === selection.text;
}

export async function hashAiText(value: string) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}
